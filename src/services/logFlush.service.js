import crypto from "crypto"
import redisClient, { ConnectRedis } from "../config/redis.js"
import { connectLogDb } from "../config/logDb.js"
import { getRequestLogModel } from "../models/log/requestLog.model.js"
import { getErrorGroupModel } from "../models/log/errorGroup.model.js"
import { getMetrics1MinModel } from "../models/log/metrics1Min.model.js"
import { LOG_BUFFER_KEY, resetBufferSheddingState } from "./logBuffer.service.js"
import { markStalePendingAuditsUnknown } from "./audit.service.js"
import { evaluateAlertsInFlush } from "./alerting.service.js"

const LOG_FLUSH_LOCK_KEY = "log:flush:lock"
const LOCK_TTL_SECONDS = 55
const DEFAULT_BATCH_SIZE = 500

const getRetentionMs = (envName, defaultDays) => {
    const parsed = Number(process.env[envName])
    const days = Number.isFinite(parsed) && parsed > 0 ? parsed : defaultDays
    return {
        days,
        ms: days * 24 * 60 * 60 * 1000,
        sec: Math.floor(days * 24 * 60 * 60)
    }
}

const getLatencyBucketKey = (durationMs) => {
    if (durationMs <= 10) return "le_10"
    if (durationMs <= 25) return "le_25"
    if (durationMs <= 50) return "le_50"
    if (durationMs <= 100) return "le_100"
    if (durationMs <= 250) return "le_250"
    if (durationMs <= 500) return "le_500"
    if (durationMs <= 1000) return "le_1000"
    if (durationMs <= 2500) return "le_2500"
    if (durationMs <= 5000) return "le_5000"
    return "le_inf"
}

const pad2 = (n) => String(n).padStart(2, "0")

const formatUtcKeys = (date) => {
    const y = date.getUTCFullYear()
    const m = pad2(date.getUTCMonth() + 1)
    const d = pad2(date.getUTCDate())
    const h = pad2(date.getUTCHours())
    const min = pad2(date.getUTCMinutes())
    return {
        dayKey: `${y}-${m}-${d}`,
        hourKey: `${y}${m}${d}${h}`,
        minuteKey: `${y}${m}${d}${h}${min}`
    }
}

const isRegistrationSuccess = (entry) => {
    return (
        entry.method === "POST" &&
        entry.status >= 200 &&
        entry.status < 300 &&
        typeof entry.route === "string" &&
        entry.route.includes("/teams") &&
        entry.route.endsWith("/register")
    )
}

const updateTrafficCountersInRedis = async (entries, retentionSec) => {
    if (entries.length === 0) return

    const multi = redisClient.multi()
    const touchedExpireKeys = new Set()

    const expireOnce = (key) => {
        if (!touchedExpireKeys.has(key)) {
            touchedExpireKeys.add(key)
            multi.expire(key, retentionSec)
        }
    }

    for (const entry of entries) {
        const ts = entry.timestamp instanceof Date ? entry.timestamp : new Date(entry.timestamp || Date.now())
        const { dayKey, hourKey, minuteKey } = formatUtcKeys(ts)

        const rpmKey = `metrics:rpm:${minuteKey}`
        multi.hIncrBy(rpmKey, "total", 1)
        if (entry.status >= 200 && entry.status < 300) multi.hIncrBy(rpmKey, "2xx", 1)
        else if (entry.status >= 300 && entry.status < 400) multi.hIncrBy(rpmKey, "3xx", 1)
        else if (entry.status >= 400 && entry.status < 500) multi.hIncrBy(rpmKey, "4xx", 1)
        else if (entry.status >= 500) multi.hIncrBy(rpmKey, "5xx", 1)
        if (entry.status >= 400) multi.hIncrBy(rpmKey, "errors", 1)
        expireOnce(rpmKey)

        if (entry.userId) {
            const uid = String(entry.userId)
            multi.zAdd("metrics:active_users", { score: ts.getTime(), value: uid })
            const hllUsersKey = `metrics:hll:users:${dayKey}`
            multi.pfAdd(hllUsersKey, uid)
            expireOnce(hllUsersKey)

            const topUsersKey = `metrics:top:users:${dayKey}`
            multi.zIncrBy(topUsersKey, 1, uid)
            expireOnce(topUsersKey)
        }

        if (entry.ip) {
            const hllIpsKey = `metrics:hll:ips:${dayKey}`
            multi.pfAdd(hllIpsKey, entry.ip)
            expireOnce(hllIpsKey)

            const topIpsKey = `metrics:top:ips:${dayKey}`
            multi.zIncrBy(topIpsKey, 1, entry.ip)
            expireOnce(topIpsKey)
        }

        const topEndpointsKey = `metrics:top:endpoints:${dayKey}`
        multi.zIncrBy(topEndpointsKey, 1, `${entry.method} ${entry.route}`)
        expireOnce(topEndpointsKey)

        if (isRegistrationSuccess(entry)) {
            const regHourKey = `metrics:reg:hour:${hourKey}`
            multi.incrBy(regHourKey, 1)
            expireOnce(regHourKey)
        }
    }

    const fiveMinAgo = Date.now() - 5 * 60 * 1000
    multi.zRemRangeByScore("metrics:active_users", 0, fiveMinAgo)
    multi.expire("metrics:active_users", retentionSec)

    await multi.exec()
}

const buildAndWriteAggregates = async (entries, logRetentionMs, metricsRetentionMs) => {
    if (entries.length === 0) return

    const ErrorGroup = getErrorGroupModel()
    const Metrics1Min = getMetrics1MinModel()

    const errorGroupsMap = new Map()
    const metricsMap = new Map()

    for (const entry of entries) {
        const ts = entry.timestamp
        const minuteMs = Math.floor(ts.getTime() / 60000) * 60000
        const metricKey = `${minuteMs}|${entry.method}|${entry.route}`

        let metric = metricsMap.get(metricKey)
        if (!metric) {
            metric = {
                minute: new Date(minuteMs),
                method: entry.method,
                route: entry.route,
                count: 0,
                count2xx: 0,
                count3xx: 0,
                count4xx: 0,
                count5xx: 0,
                errorCount: 0,
                sumDurationMs: 0,
                maxDurationMs: 0,
                buckets: {},
                lastErrorMessage: "",
                lastSeen: ts
            }
            metricsMap.set(metricKey, metric)
        }

        metric.count += 1
        if (entry.status >= 200 && entry.status < 300) metric.count2xx += 1
        else if (entry.status >= 300 && entry.status < 400) metric.count3xx += 1
        else if (entry.status >= 400 && entry.status < 500) metric.count4xx += 1
        else if (entry.status >= 500) metric.count5xx += 1

        if (entry.status >= 400) {
            metric.errorCount += 1
            if (entry.errorMessage) {
                metric.lastErrorMessage = entry.errorMessage
            }
        }

        metric.sumDurationMs += entry.durationMs
        if (entry.durationMs > metric.maxDurationMs) {
            metric.maxDurationMs = entry.durationMs
        }
        if (ts > metric.lastSeen) {
            metric.lastSeen = ts
        }

        const bucketKey = getLatencyBucketKey(entry.durationMs)
        metric.buckets[bucketKey] = (metric.buckets[bucketKey] || 0) + 1

        if (entry.status >= 400 && entry.errorFingerprint) {
            let group = errorGroupsMap.get(entry.errorFingerprint)
            if (!group) {
                group = {
                    fingerprint: entry.errorFingerprint,
                    category: entry.errorCategory || "Other",
                    message: entry.errorMessage || `HTTP ${entry.status}`,
                    route: entry.route,
                    routes: new Set([entry.route].filter(Boolean)),
                    status: entry.status,
                    count: 0,
                    firstSeen: ts,
                    lastSeen: ts,
                    sampleRequestIds: []
                }
                errorGroupsMap.set(entry.errorFingerprint, group)
            }
            group.count += 1
            if (entry.route) group.routes.add(entry.route)
            if (ts < group.firstSeen) group.firstSeen = ts
            if (ts > group.lastSeen) {
                group.lastSeen = ts
                group.message = entry.errorMessage || group.message
                group.route = entry.route
                group.status = entry.status
            }
            if (group.sampleRequestIds.length < 10) {
                group.sampleRequestIds.unshift(entry.requestId)
            }
        }
    }

    const metricsOps = []
    for (const metric of metricsMap.values()) {
        const incDoc = {
            count: metric.count,
            count2xx: metric.count2xx,
            count3xx: metric.count3xx,
            count4xx: metric.count4xx,
            count5xx: metric.count5xx,
            errorCount: metric.errorCount,
            sumDurationMs: Number(metric.sumDurationMs.toFixed(2))
        }
        for (const [bKey, bVal] of Object.entries(metric.buckets)) {
            incDoc[`latencyBuckets.${bKey}`] = bVal
        }

        const setDoc = {
            expireAt: new Date(metric.minute.getTime() + metricsRetentionMs)
        }
        if (metric.lastErrorMessage) {
            setDoc.lastErrorMessage = metric.lastErrorMessage
        }

        metricsOps.push({
            updateOne: {
                filter: {
                    minute: metric.minute,
                    method: metric.method,
                    route: metric.route
                },
                update: {
                    $inc: incDoc,
                    $max: {
                        maxDurationMs: metric.maxDurationMs,
                        lastSeen: metric.lastSeen
                    },
                    $set: setDoc,
                    $setOnInsert: {
                        minute: metric.minute,
                        method: metric.method,
                        route: metric.route
                    }
                },
                upsert: true
            }
        })
    }

    const errorGroupOps = []
    for (const group of errorGroupsMap.values()) {
        const refreshedExpireAt = new Date(group.lastSeen.getTime() + logRetentionMs)
        const batchRoutes = Array.from(group.routes || [])
        errorGroupOps.push({
            updateOne: {
                filter: { fingerprint: group.fingerprint },
                update: [
                    {
                        $set: {
                            fingerprint: group.fingerprint,
                            category: group.category,
                            message: group.message,
                            route: group.route,
                            routesAffected: {
                                $slice: [
                                    {
                                        $setUnion: [
                                            { $ifNull: ["$routesAffected", []] },
                                            batchRoutes
                                        ]
                                    },
                                    20
                                ]
                            },
                            status: group.status,
                            count: { $add: [{ $ifNull: ["$count", 0] }, group.count] },
                            firstSeen: { $min: [{ $ifNull: ["$firstSeen", group.firstSeen] }, group.firstSeen] },
                            lastSeen: { $max: [{ $ifNull: ["$lastSeen", group.lastSeen] }, group.lastSeen] },
                            resolved: false,
                            sampleRequestIds: {
                                $slice: [
                                    {
                                        $concatArrays: [
                                            group.sampleRequestIds,
                                            { $ifNull: ["$sampleRequestIds", []] }
                                        ]
                                    },
                                    10
                                ]
                            },
                            pinned: { $ifNull: ["$pinned", false] },
                            expireAt: {
                                $cond: [
                                    { $eq: ["$pinned", true] },
                                    "$$REMOVE",
                                    refreshedExpireAt
                                ]
                            }
                        }
                    }
                ],
                upsert: true
            }
        })
    }

    await Promise.all([
        metricsOps.length > 0 ? Metrics1Min.bulkWrite(metricsOps, { ordered: false }) : Promise.resolve(),
        errorGroupOps.length > 0 ? ErrorGroup.bulkWrite(errorGroupOps, { ordered: false }) : Promise.resolve()
    ])
}

const insertLogsIdempotent = async (RequestLog, docs) => {
    try {
        await RequestLog.insertMany(docs, { ordered: false })
        return docs
    } catch (err) {
        const writeErrors = err?.writeErrors || []
        const allDuplicates =
            writeErrors.length > 0 && writeErrors.every((we) => we?.code === 11000)
        if (!allDuplicates) {
            throw err
        }
        const dupIndices = new Set(writeErrors.map((we) => we.index))
        return docs.filter((_doc, idx) => !dupIndices.has(idx))
    }
}

export const flushLogBuffer = async ({ maxBatches = 10, batchSize = DEFAULT_BATCH_SIZE } = {}) => {
    await ConnectRedis()

    const lockToken = crypto.randomUUID()
    const acquired = await redisClient.set(LOG_FLUSH_LOCK_KEY, lockToken, {
        NX: true,
        EX: LOCK_TTL_SECONDS
    })

    if (acquired !== "OK") {
        return {
            flushed: 0,
            batches: 0,
            skipped: true,
            reason: "flush_lock_active"
        }
    }

    let totalFlushed = 0
    let batches = 0

    try {
        await connectLogDb()
        const RequestLog = getRequestLogModel()
        const logRetention = getRetentionMs("LOG_RETENTION_DAYS", 3)
        const metricsRetention = getRetentionMs("METRICS_RETENTION_DAYS", 30)

        for (let i = 0; i < maxBatches; i++) {
            const rawItems = await redisClient.lRange(LOG_BUFFER_KEY, 0, batchSize - 1)
            if (!rawItems || rawItems.length === 0) {
                break
            }

            const docs = []
            for (const raw of rawItems) {
                try {
                    const parsed = JSON.parse(raw)
                    const ts = parsed.timestamp ? new Date(parsed.timestamp) : new Date()
                    docs.push({
                        requestId: parsed.requestId,
                        method: parsed.method || "GET",
                        route: parsed.route || "/",
                        status: Number(parsed.status) || 200,
                        durationMs: Number(parsed.durationMs) || 0,
                        actorType: parsed.actorType || (parsed.userId ? "user" : "anonymous"),
                        userId: parsed.userId || null,
                        role: parsed.role || "anonymous",
                        ip: parsed.ip || "",
                        serverName: parsed.serverName || "",
                        eventId: parsed.eventId || null,
                        refs: parsed.refs || {
                            registrationId: "",
                            expenseId: "",
                            eventId: parsed.eventId ? String(parsed.eventId) : "",
                            userId: parsed.userId ? String(parsed.userId) : ""
                        },
                        errorMessage: parsed.errorMessage || "",
                        stack: parsed.stack || "",
                        errorFingerprint: parsed.errorFingerprint || "",
                        errorCategory: parsed.errorCategory || null,
                        timings: parsed.timings || { db: 0, razorpay: 0, cloudinary: 0, gemini: 0, qstash: 0 },
                        timestamp: ts,
                        expireAt: new Date(ts.getTime() + logRetention.ms)
                    })
                } catch {
                    // Skip malformed item so it doesn't poison the batch
                }
            }

            if (docs.length > 0) {
                const newlyInserted = await insertLogsIdempotent(RequestLog, docs)
                await buildAndWriteAggregates(newlyInserted, logRetention.ms, metricsRetention.ms)
                await updateTrafficCountersInRedis(newlyInserted, logRetention.sec)
                totalFlushed += newlyInserted.length
            }

            // Safe head trim: concurrent RPUSH appends to tail, leaving new entries untouched
            await redisClient.lTrim(LOG_BUFFER_KEY, rawItems.length, -1)
            batches += 1

            if (rawItems.length < batchSize) {
                break
            }
        }

        resetBufferSheddingState()
        const staleAuditsMarkedUnknown = await markStalePendingAuditsUnknown()

        await redisClient
            .multi()
            .set("log:flush:lastAt", new Date().toISOString())
            .del("log:buffer:shedding")
            .exec()
            .catch(() => {})

        await evaluateAlertsInFlush()

        return {
            flushed: totalFlushed,
            batches,
            staleAuditsMarkedUnknown,
            skipped: false
        }
    } finally {
        try {
            await redisClient.eval(
                "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end",
                {
                    keys: [LOG_FLUSH_LOCK_KEY],
                    arguments: [lockToken]
                }
            )
        } catch {
            // Lock expires automatically via TTL
        }
    }
}

export const debouncedFlushBeforeRead = async () => {
    try {
        await ConnectRedis()
        const ok = await redisClient.set("log:flush:debounce", "1", { NX: true, EX: 10 })
        if (ok === "OK") {
            return await flushLogBuffer({ maxBatches: 4, batchSize: 500 })
        }
        return { flushed: 0, skipped: true, reason: "debounced" }
    } catch {
        return { flushed: 0, skipped: true, reason: "error" }
    }
}

export default {
    flushLogBuffer,
    debouncedFlushBeforeRead
}
