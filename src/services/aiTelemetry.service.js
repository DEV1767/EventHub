import redisClient, { ConnectRedis } from "../config/redis.js"
import { connectLogDb } from "../config/logDb.js"
import { getAiQueryLogModel } from "../models/log/aiQueryLog.model.js"
import { maskSensitiveText } from "../utils/logSanitizer.js"
import { invalidateAdminCacheByPrefix } from "./adminCache.service.js"

const GROQ_LIMITS_KEY = "metrics:ai:groq_limits"

const getRetentionConfig = () => {
    const parsed = Number(process.env.AI_LOG_RETENTION_DAYS)
    const days = Number.isFinite(parsed) && parsed > 0 ? parsed : 30
    return {
        ms: days * 24 * 60 * 60 * 1000,
        sec: Math.floor(days * 24 * 60 * 60)
    }
}

const getUtcDayKey = (date = new Date()) => {
    const y = date.getUTCFullYear()
    const m = String(date.getUTCMonth() + 1).padStart(2, "0")
    const d = String(date.getUTCDate()).padStart(2, "0")
    return `${y}-${m}-${d}`
}

const getUtcMinuteKey = (date = new Date()) => {
    const d = getUtcDayKey(date).replace(/-/g, "")
    const h = String(date.getUTCHours()).padStart(2, "0")
    const min = String(date.getUTCMinutes()).padStart(2, "0")
    return `${d}${h}${min}`
}

export const checkAndConsumeLlmRpmSlot = async () => {
    const { rpmLimit } = getAiLimitsConfig()
    const now = new Date()
    const retryAfterSec = Math.max(1, 60 - now.getUTCSeconds())

    try {
        await ConnectRedis().catch(() => {})
        if (!redisClient.isOpen) {
            return { allowed: true, used: 0, limit: rpmLimit, nearLimit: false, retryAfterSec }
        }

        const minuteKey = getUtcMinuteKey(now)
        const guardKey = `metrics:ai:rpm:guard:${minuteKey}`
        const count = await redisClient.incr(guardKey)
        if (count === 1) {
            await redisClient.expire(guardKey, 70)
        }

        const allowed = count <= rpmLimit
        const used = Math.min(count, rpmLimit)
        const nearLimit = allowed && count >= Math.ceil(rpmLimit * 0.8)
        return { allowed, used, limit: rpmLimit, nearLimit, retryAfterSec }
    } catch {
        return { allowed: true, used: 0, limit: rpmLimit, nearLimit: false, retryAfterSec }
    }
}

export const getAiRpmStats = async (minutes = 15) => {
    const { rpmLimit } = getAiLimitsConfig()
    const now = new Date()
    const currentStartMs = Math.floor(now.getTime() / 60000) * 60000
    const windowCount = Math.max(1, Math.min(60, Number(minutes) || 15))
    const buckets = []

    for (let i = windowCount - 1; i >= 0; i--) {
        const d = new Date(currentStartMs - i * 60000)
        buckets.push({
            minuteKey: getUtcMinuteKey(d),
            isoMinute: d.toISOString(),
            label: `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`
        })
    }

    await Promise.all([
        ConnectRedis().catch(() => {}),
        connectLogDb().catch(() => {})
    ])

    const AiQueryLog = getAiQueryLogModel()
    const sinceDate = new Date(currentStartMs - (windowCount - 1) * 60000)

    const [llmVals, allVals, mongoRows] = await Promise.all([
        redisClient.isOpen ? redisClient.mGet(buckets.map((b) => `metrics:ai:rpm:llm:${b.minuteKey}`)).catch(() => []) : Promise.resolve([]),
        redisClient.isOpen ? redisClient.mGet(buckets.map((b) => `metrics:ai:rpm:all:${b.minuteKey}`)).catch(() => []) : Promise.resolve([]),
        AiQueryLog.aggregate([
            { $match: { timestamp: { $gte: sinceDate } } },
            {
                $group: {
                    _id: {
                        $dateToString: { format: "%Y%m%d%H%M", date: "$timestamp", timezone: "UTC" }
                    },
                    totalQueries: { $sum: 1 },
                    llmCalls: { $sum: { $cond: ["$llmCalled", 1, 0] } }
                }
            }
        ]).catch(() => [])
    ])

    const mongoMap = new Map()
    for (const row of mongoRows || []) {
        mongoMap.set(String(row._id), {
            llmCalls: Number(row.llmCalls || 0),
            totalQueries: Number(row.totalQueries || 0)
        })
    }

    const series = buckets.map((b, idx) => {
        const mongoEntry = mongoMap.get(b.minuteKey) || { llmCalls: 0, totalQueries: 0 }
        const llmCalls = Math.max(Number(llmVals?.[idx] || 0), mongoEntry.llmCalls)
        const totalQueries = Math.max(Number(allVals?.[idx] || 0), mongoEntry.totalQueries)
        return {
            minute: b.isoMinute,
            label: b.label,
            llmCalls,
            totalQueries
        }
    })

    const current = series[series.length - 1] || { llmCalls: 0, totalQueries: 0 }
    const peakRpm15m = series.reduce((mx, s) => Math.max(mx, s.llmCalls), 0)
    const totalLast15m = series.reduce((sum, s) => sum + s.llmCalls, 0)

    return {
        currentMinuteRpm: current.llmCalls,
        currentMinuteQueries: current.totalQueries,
        rpmLimit,
        peakRpm15m,
        totalLast15m,
        series
    }
}

export const getAiLimitsConfig = () => {
    const parseLimit = (val, fallback) => {
        const n = Number(val)
        return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback
    }
    return {
        model: (process.env.GROQ_RAG_MODEL || "openai/gpt-oss-20b").trim(),
        fallbackModel: (process.env.GROQ_FALLBACK_MODEL || "openai/gpt-oss-120b").trim(),
        dailyTokenLimit: parseLimit(process.env.LLM_DAILY_TOKEN_LIMIT, 200000),
        dailyCallLimit: parseLimit(process.env.LLM_DAILY_CALL_LIMIT, 1000),
        tpmLimit: parseLimit(process.env.LLM_TPM_LIMIT, 8000),
        rpmLimit: parseLimit(process.env.LLM_RPM_LIMIT, 30)
    }
}

export const estimateTokenCount = (text = "") => {
    const str = String(text || "").trim()
    if (!str) return 0
    return Math.max(1, Math.ceil(str.length / 4))
}

export const recordGroqRateLimitHeaders = async (headers, modelName = "") => {
    try {
        if (!headers || typeof headers.get !== "function") return
        const limitTokens = headers.get("x-ratelimit-limit-tokens")
        const remainingTokens = headers.get("x-ratelimit-remaining-tokens")
        const limitRequests = headers.get("x-ratelimit-limit-requests")
        const remainingRequests = headers.get("x-ratelimit-remaining-requests")
        const resetTokens = headers.get("x-ratelimit-reset-tokens")
        const resetRequests = headers.get("x-ratelimit-reset-requests")

        if (!limitTokens && !limitRequests && !remainingTokens && !remainingRequests) {
            return
        }

        await ConnectRedis().catch(() => {})
        if (!redisClient.isOpen) return

        const snapshot = {
            model: modelName || getAiLimitsConfig().model,
            limitTokens: limitTokens ? Number(limitTokens) : null,
            remainingTokens: remainingTokens ? Number(remainingTokens) : null,
            limitRequests: limitRequests ? Number(limitRequests) : null,
            remainingRequests: remainingRequests ? Number(remainingRequests) : null,
            resetTokens: resetTokens || "",
            resetRequests: resetRequests || "",
            updatedAt: new Date().toISOString()
        }
        await redisClient.set(GROQ_LIMITS_KEY, JSON.stringify(snapshot), { EX: 86400 })
    } catch {
        // Non-fatal
    }
}

export const recordAiQuery = async ({
    kind = "rag",
    source = "node-rag",
    eventId = "",
    eventTitle = "",
    userId = "",
    userRole = "anonymous",
    query = "",
    answer = "",
    toolUsed = "",
    llmCalled = false,
    provider = "",
    model = "",
    promptTokens = 0,
    completionTokens = 0,
    totalTokens = 0,
    estimatedTokens = false,
    latencyMs = 0,
    status = "success",
    errorMessage = "",
    requestId = ""
}) => {
    try {
        const now = new Date()
        const { ms, sec } = getRetentionConfig()
        const dayKey = getUtcDayKey(now)
        const redisKey = `metrics:ai:daily:${dayKey}`

        const pTok = Math.max(0, Number(promptTokens) || 0)
        const cTok = Math.max(0, Number(completionTokens) || 0)
        const tTok = Math.max(pTok + cTok, Number(totalTokens) || 0)

        await Promise.all([
            connectLogDb(),
            ConnectRedis().catch(() => {})
        ])

        const AiQueryLog = getAiQueryLogModel()
        const tasks = [
            AiQueryLog.create({
                kind: kind === "agent" ? "agent" : "rag",
                source: String(source || ""),
                eventId: String(eventId || ""),
                eventTitle: String(eventTitle || "").slice(0, 200),
                userId: String(userId || ""),
                userRole: String(userRole || "anonymous"),
                query: maskSensitiveText(query, 2000),
                answer: maskSensitiveText(answer, 4000),
                toolUsed: String(toolUsed || ""),
                llmCalled: Boolean(llmCalled),
                provider: String(provider || ""),
                model: String(model || ""),
                promptTokens: pTok,
                completionTokens: cTok,
                totalTokens: tTok,
                estimatedTokens: Boolean(estimatedTokens),
                latencyMs: Math.max(0, Math.round(Number(latencyMs) || 0)),
                status: ["success", "blocked", "fallback", "error"].includes(status) ? status : "success",
                errorMessage: errorMessage ? maskSensitiveText(errorMessage, 1000) : "",
                requestId: String(requestId || ""),
                timestamp: now,
                expireAt: new Date(now.getTime() + ms)
            })
        ]

        if (redisClient.isOpen) {
            const minuteKey = getUtcMinuteKey(now)
            const rpmAllKey = `metrics:ai:rpm:all:${minuteKey}`
            const rpmLlmKey = `metrics:ai:rpm:llm:${minuteKey}`
const CACHE_SOURCES = new Set(["l1-cache", "redis-cache", "semantic-cache", "single-flight-cache"])

            const multi = redisClient.multi()
            multi.hIncrBy(redisKey, "totalQueries", 1)
            multi.hIncrBy(redisKey, kind === "agent" ? "agentQueries" : "ragQueries", 1)
            if (llmCalled) multi.hIncrBy(redisKey, "llmCalls", 1)
            if (!llmCalled && CACHE_SOURCES.has(String(source || ""))) {
                multi.hIncrBy(redisKey, "cacheHits", 1)
            }
            if (status === "blocked") multi.hIncrBy(redisKey, "blockedQueries", 1)
            if (status === "fallback") multi.hIncrBy(redisKey, "fallbackQueries", 1)
            if (status === "error") multi.hIncrBy(redisKey, "errorQueries", 1)
            if (pTok > 0) multi.hIncrBy(redisKey, "promptTokens", pTok)
            if (cTok > 0) multi.hIncrBy(redisKey, "completionTokens", cTok)
            if (tTok > 0) multi.hIncrBy(redisKey, "totalTokens", tTok)
            multi.expire(redisKey, sec)
            multi.incr(rpmAllKey)
            multi.expire(rpmAllKey, 3600)
            if (llmCalled) {
                multi.incr(rpmLlmKey)
                multi.expire(rpmLlmKey, 3600)
            }
            tasks.push(multi.exec())
        }

        tasks.push(invalidateAdminCacheByPrefix("admin:cache:monitor:ai:"))
        await Promise.all(tasks)
    } catch (err) {
        console.error("[aiTelemetry] Failed to record AI query log:", err?.message)
    }
}

export const getDailyAiSummary = async (date = new Date()) => {
    const dayKey = getUtcDayKey(date)
    const redisKey = `metrics:ai:daily:${dayKey}`
    const startOfDay = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate(), 0, 0, 0, 0))
    const endOfDay = new Date(startOfDay.getTime() + 86400000)

    await Promise.all([
        ConnectRedis().catch(() => {}),
        connectLogDb().catch(() => {})
    ])

    const AiQueryLog = getAiQueryLogModel()
    const [redisHash, groqRaw, mongoAgg] = await Promise.all([
        redisClient.isOpen ? redisClient.hGetAll(redisKey).catch(() => ({})) : Promise.resolve({}),
        redisClient.isOpen ? redisClient.get(GROQ_LIMITS_KEY).catch(() => null) : Promise.resolve(null),
        AiQueryLog.aggregate([
            { $match: { timestamp: { $gte: startOfDay, $lt: endOfDay } } },
            {
                $group: {
                    _id: null,
                    totalQueries: { $sum: 1 },
                    ragQueries: { $sum: { $cond: [{ $eq: ["$kind", "rag"] }, 1, 0] } },
                    agentQueries: { $sum: { $cond: [{ $eq: ["$kind", "agent"] }, 1, 0] } },
                    llmCalls: { $sum: { $cond: ["$llmCalled", 1, 0] } },
                    cacheHits: {
                        $sum: {
                            $cond: [{ $in: ["$source", ["l1-cache", "redis-cache", "semantic-cache", "single-flight-cache"]] }, 1, 0]
                        }
                    },
                    blockedQueries: { $sum: { $cond: [{ $eq: ["$status", "blocked"] }, 1, 0] } },
                    fallbackQueries: { $sum: { $cond: [{ $eq: ["$status", "fallback"] }, 1, 0] } },
                    errorQueries: { $sum: { $cond: [{ $eq: ["$status", "error"] }, 1, 0] } },
                    promptTokens: { $sum: "$promptTokens" },
                    completionTokens: { $sum: "$completionTokens" },
                    totalTokens: { $sum: "$totalTokens" }
                }
            }
        ]).catch(() => [])
    ])

    const m = mongoAgg?.[0] || {}
    const r = redisHash || {}
    const pick = (key) => Math.max(Number(r[key] || 0), Number(m[key] || 0))

    const today = {
        totalQueries: pick("totalQueries"),
        ragQueries: pick("ragQueries"),
        agentQueries: pick("agentQueries"),
        llmCalls: pick("llmCalls"),
        cacheHits: pick("cacheHits"),
        blockedQueries: pick("blockedQueries"),
        fallbackQueries: pick("fallbackQueries"),
        errorQueries: pick("errorQueries"),
        promptTokens: pick("promptTokens"),
        completionTokens: pick("completionTokens"),
        totalTokens: pick("totalTokens")
    }

    if (redisClient.isOpen && today.totalQueries > Number(r.totalQueries || 0)) {
        const { sec } = getRetentionConfig()
        const backfill = {}
        for (const [k, v] of Object.entries(today)) {
            backfill[k] = String(v)
        }
        redisClient.multi().hSet(redisKey, backfill).expire(redisKey, sec).exec().catch(() => {})
    }

    let groqSnapshot = null
    if (groqRaw) {
        try {
            groqSnapshot = JSON.parse(groqRaw)
        } catch {
            groqSnapshot = null
        }
    }

    const [baseLimits, rpmStats] = await Promise.all([
        Promise.resolve(getAiLimitsConfig()),
        getAiRpmStats(15).catch(() => ({
            currentMinuteRpm: 0,
            currentMinuteQueries: 0,
            rpmLimit: 30,
            peakRpm15m: 0,
            totalLast15m: 0,
            series: []
        }))
    ])

    return {
        today,
        rpm: rpmStats,
        limits: {
            ...baseLimits,
            groqLimitTokens: groqSnapshot?.limitTokens ?? null,
            groqRemainingTokens: groqSnapshot?.remainingTokens ?? null,
            groqLimitRequests: groqSnapshot?.limitRequests ?? null,
            groqRemainingRequests: groqSnapshot?.remainingRequests ?? null,
            groqResetTokens: groqSnapshot?.resetTokens || "",
            groqResetRequests: groqSnapshot?.resetRequests || "",
            groqUpdatedAt: groqSnapshot?.updatedAt || null
        }
    }
}

export default {
    getAiLimitsConfig,
    estimateTokenCount,
    recordGroqRateLimitHeaders,
    checkAndConsumeLlmRpmSlot,
    getAiRpmStats,
    recordAiQuery,
    getDailyAiSummary
}
