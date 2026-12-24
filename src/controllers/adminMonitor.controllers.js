import crypto from "crypto"
import mongoose from "mongoose"
import redisClient, { ConnectRedis } from "../config/redis.js"
import { connectLogDb } from "../config/logDb.js"
import { getRequestLogModel } from "../models/log/requestLog.model.js"
import { getErrorGroupModel } from "../models/log/errorGroup.model.js"
import { getMetrics1MinModel } from "../models/log/metrics1Min.model.js"
import { getEmailLogModel } from "../models/log/emailLog.model.js"
import { getAdminAuditModel } from "../models/log/adminAudit.model.js"
import { getAiQueryLogModel } from "../models/log/aiQueryLog.model.js"
import Team from "../models/team.models.js"
import Expense from "../models/expense.models.js"
import Event from "../models/event.models.js"
import User from "../models/user.models.js"
import { qstashClient } from "../config/qstash.js"
import { ApiError, ApiResponse } from "../utils/apiHandler.js"
import asyncHandler from "../utils/asyncHandler.js"
import { debouncedFlushBeforeRead, flushLogBuffer } from "../services/logFlush.service.js"
import { LOG_BUFFER_KEY, NOISY_AUTH_ERROR_MESSAGES } from "../services/logBuffer.service.js"
import { batchLookupUsers } from "../services/adminUserLookup.service.js"
import {
    getAdminCache,
    invalidateAdminCacheByPrefix,
    invalidateAllAdminCaches,
    setAdminCache
} from "../services/adminCache.service.js"
import { computePercentiles, createEmptyBuckets, mergeBuckets } from "../utils/histogram.js"
import { hashTarget, withAudit } from "../services/audit.service.js"
import { getDailyEmailSummary, recordEmailQueued } from "../services/emailLog.service.js"
import { getEmailDailyLimit } from "../utils/email.js"
import { getDailyAiSummary } from "../services/aiTelemetry.service.js"
import { getEffectiveLoggingState, getOpsSnapshot } from "../services/opsConfig.service.js"
import {
    checkRagInfrastructureHealth,
    generateNodeRagAnswer,
    getCachedRagAnswer,
    getRagCacheStats,
    setCachedRagAnswer
} from "../services/nodeRagService.js"
import {
    buildExpenseApprovedEmailHtml,
    buildTeamRegistrationSuccessEmailHtml
} from "../utils/emailTemplates.js"

const RANGE_MS = {
    "15m": 15 * 60 * 1000,
    "1h": 60 * 60 * 1000,
    "6h": 6 * 60 * 60 * 1000,
    "24h": 24 * 60 * 60 * 1000,
    "3d": 3 * 24 * 60 * 60 * 1000
}

const LOG_JOB_PREFIX = "admin:logjob:"
const LOG_JOB_TTL_SEC = 30 * 60
const LOG_DELETE_TIME_BUDGET_MS = 8000
const LOG_DELETE_BATCH_SIZE = 1000

const parseRange = (rawRange, fallback = "1h") => {
    const key = RANGE_MS[rawRange] ? rawRange : fallback
    const ms = RANGE_MS[key]
    return {
        key,
        ms,
        since: new Date(Date.now() - ms)
    }
}

const getUtcDayKey = (d = new Date()) => {
    const y = d.getUTCFullYear()
    const m = String(d.getUTCMonth() + 1).padStart(2, "0")
    const day = String(d.getUTCDate()).padStart(2, "0")
    return `${y}-${m}-${day}`
}

const getHourKeysForRange = (since, now = new Date()) => {
    const keys = []
    const startMs = Math.floor(since.getTime() / 3600000) * 3600000
    const endMs = Math.floor(now.getTime() / 3600000) * 3600000
    for (let t = startMs; t <= endMs; t += 3600000) {
        const d = new Date(t)
        const key = `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, "0")}${String(d.getUTCDate()).padStart(2, "0")}${String(d.getUTCHours()).padStart(2, "0")}`
        keys.push({ isoHour: d.toISOString(), redisKey: `metrics:reg:hour:${key}` })
    }
    return keys
}

export const normalizeLogDeleteFilter = (raw = {}) => {
    const clean = {}
    if (raw.route) clean.route = String(raw.route).trim()
    if (raw.fingerprint) clean.fingerprint = String(raw.fingerprint).trim()
    if (raw.category) clean.category = String(raw.category).trim()
    if (raw.status !== undefined && raw.status !== "" && raw.status !== null) {
        clean.status = String(raw.status).trim()
    }
    if (raw.from) clean.from = new Date(raw.from).toISOString()
    if (raw.to) clean.to = new Date(raw.to).toISOString()
    clean.includePinned = Boolean(raw.includePinned)
    return clean
}

const buildMongoFilterFromNormalized = (norm) => {
    const query = {}
    if (norm.route) query.route = norm.route
    if (norm.fingerprint) query.errorFingerprint = norm.fingerprint
    if (norm.category) query.errorCategory = norm.category

    if (norm.status) {
        if (norm.status === "2xx") query.status = { $gte: 200, $lt: 300 }
        else if (norm.status === "3xx") query.status = { $gte: 300, $lt: 400 }
        else if (norm.status === "4xx") query.status = { $gte: 400, $lt: 500 }
        else if (norm.status === "5xx") query.status = { $gte: 500 }
        else if (norm.status === "errors") query.status = { $gte: 400 }
        else {
            const num = parseInt(norm.status, 10)
            if (Number.isFinite(num)) query.status = num
        }
    }

    if (norm.from || norm.to) {
        query.timestamp = {}
        if (norm.from) query.timestamp.$gte = new Date(norm.from)
        if (norm.to) query.timestamp.$lte = new Date(norm.to)
    }

    if (!norm.includePinned) {
        query.expireAt = { $exists: true }
    }

    return query
}

export const getAdminOverview = asyncHandler(async (req, res) => {
    const range = parseRange(req.query.range, "1h")
    const forceRefresh = req.query.refresh === "true"
    const cacheKey = `admin:cache:monitor:overview:${range.key}`

    if (!forceRefresh) {
        const cached = await getAdminCache(cacheKey)
        if (cached) {
            return res.status(200).json(new ApiResponse(200, cached, "Admin overview fetched from cache"))
        }
    }

    await ConnectRedis()
    if (forceRefresh) {
        await flushLogBuffer({ maxBatches: 10, batchSize: 500 })
    } else {
        await debouncedFlushBeforeRead()
    }
    await connectLogDb()
    await getOpsSnapshot().catch(() => null)
    const Metrics1Min = getMetrics1MinModel()

    const now = new Date()
    const todayKey = getUtcDayKey(now)
    const hourKeys = getHourKeysForRange(range.since, now)

    const [metricRows, activeUsersCount, uniqueUsersToday, uniqueIpsToday, emailDailySummary, bufferLength, lastFlushAt, sheddingFlag, regCounts] =
        await Promise.all([
            Metrics1Min.find({
                minute: { $gte: range.since },
                route: { $not: /^\/api\/v1\/admin/ }
            })
                .sort({ minute: 1 })
                .lean(),
            redisClient.zCount("metrics:active_users", Date.now() - 5 * 60 * 1000, "+inf").catch(() => 0),
            redisClient.pfCount(`metrics:hll:users:${todayKey}`).catch(() => 0),
            redisClient.pfCount(`metrics:hll:ips:${todayKey}`).catch(() => 0),
            getDailyEmailSummary(now).catch(() => ({ sent: 0, failed: 0, retried: 0, queued: 0, byType: {} })),
            redisClient.lLen(LOG_BUFFER_KEY).catch(() => 0),
            redisClient.get("log:flush:lastAt").catch(() => null),
            redisClient.get("log:buffer:shedding").catch(() => null),
            hourKeys.length > 0
                ? redisClient.mGet(hourKeys.map((h) => h.redisKey)).catch(() => [])
                : Promise.resolve([])
        ])

    const seriesMap = new Map()
    const totalBuckets = createEmptyBuckets()
    let totalRequests = 0
    let total2xx = 0
    let total4xx = 0
    let total5xx = 0
    let totalErrors = 0

    for (const row of metricRows) {
        const minIso = new Date(row.minute).toISOString()
        let point = seriesMap.get(minIso)
        if (!point) {
            point = { minute: minIso, total: 0, count2xx: 0, count4xx: 0, count5xx: 0, errorCount: 0 }
            seriesMap.set(minIso, point)
        }
        point.total += row.count || 0
        point.count2xx += row.count2xx || 0
        point.count4xx += row.count4xx || 0
        point.count5xx += row.count5xx || 0
        point.errorCount += row.errorCount || 0

        totalRequests += row.count || 0
        total2xx += row.count2xx || 0
        total4xx += row.count4xx || 0
        total5xx += row.count5xx || 0
        totalErrors += row.errorCount || 0
        mergeBuckets(totalBuckets, row.latencyBuckets)
    }

    const dailyLimit = getEmailDailyLimit()
    const sentToday = Number(emailDailySummary?.sent || 0)

    const payload = {
        range: range.key,
        dataAsOf: now.toISOString(),
        traffic: {
            totalRequests,
            count2xx: total2xx,
            count4xx: total4xx,
            count5xx: total5xx,
            errorCount: totalErrors,
            errorRate: totalRequests > 0 ? Number(((totalErrors / totalRequests) * 100).toFixed(2)) : 0,
            series: Array.from(seriesMap.values())
        },
        latency: computePercentiles(totalBuckets),
        users: {
            active5m: Number(activeUsersCount) || 0,
            uniqueToday: Number(uniqueUsersToday) || 0,
            uniqueIpsToday: Number(uniqueIpsToday) || 0
        },
        registrationsPerHour: hourKeys.map((h, i) => ({
            hour: h.isoHour,
            count: Number(regCounts?.[i] || 0)
        })),
        emails: {
            sentToday,
            failedToday: Number(emailDailySummary?.failed || 0),
            retriedToday: Number(emailDailySummary?.retried || 0),
            queuedToday: Number(emailDailySummary?.queued || 0),
            dailyLimit,
            byType: emailDailySummary?.byType || {}
        },
        bufferHealth: {
            listLength: Number(bufferLength) || 0,
            lastFlushAt: lastFlushAt || null,
            sheddingActive: Boolean(sheddingFlag)
        },
        loggingStatus: getEffectiveLoggingState()
    }

    await setAdminCache(cacheKey, payload)

    return res.status(200).json(new ApiResponse(200, payload, "Admin overview fetched successfully"))
})

export const getAdminEndpoints = asyncHandler(async (req, res) => {
    const range = parseRange(req.query.range, "1h")
    const sortBy = String(req.query.sort || "errorRate")
    const forceRefresh = req.query.refresh === "true"
    const cacheKey = `admin:cache:monitor:endpoints:${range.key}:${sortBy}`

    if (!forceRefresh) {
        const cached = await getAdminCache(cacheKey)
        if (cached) {
            return res.status(200).json(new ApiResponse(200, cached, "Endpoints fetched from cache"))
        }
    }

    if (forceRefresh) {
        await flushLogBuffer({ maxBatches: 10, batchSize: 500 })
    } else {
        await debouncedFlushBeforeRead()
    }
    await connectLogDb()
    await getOpsSnapshot().catch(() => null)
    const Metrics1Min = getMetrics1MinModel()
    const ErrorGroup = getErrorGroupModel()

    const rows = await Metrics1Min.find({
        minute: { $gte: range.since },
        route: { $not: /^\/api\/v1\/admin/ }
    }).lean()

    const byEndpoint = new Map()
    for (const row of rows) {
        const key = `${row.method} ${row.route}`
        let item = byEndpoint.get(key)
        if (!item) {
            item = {
                method: row.method,
                route: row.route,
                count: 0,
                count4xx: 0,
                count5xx: 0,
                errorCount: 0,
                sumDurationMs: 0,
                maxDurationMs: 0,
                buckets: createEmptyBuckets(),
                lastErrorMessage: "",
                lastSeen: row.lastSeen || row.minute
            }
            byEndpoint.set(key, item)
        }
        item.count += row.count || 0
        item.count4xx += row.count4xx || 0
        item.count5xx += row.count5xx || 0
        item.errorCount += row.errorCount || 0
        item.sumDurationMs += row.sumDurationMs || 0
        item.maxDurationMs = Math.max(item.maxDurationMs, row.maxDurationMs || 0)
        mergeBuckets(item.buckets, row.latencyBuckets)
        if (row.lastErrorMessage) item.lastErrorMessage = row.lastErrorMessage
        if (row.lastSeen && new Date(row.lastSeen) > new Date(item.lastSeen)) {
            item.lastSeen = row.lastSeen
        }
    }

    const recentGroups = await ErrorGroup.find({
        lastSeen: { $gte: range.since },
        message: { $nin: NOISY_AUTH_ERROR_MESSAGES }
    })
        .sort({ count: -1 })
        .limit(100)
        .lean()

    const topGroupByRoute = new Map()
    for (const g of recentGroups) {
        const routes = g.routesAffected?.length ? g.routesAffected : [g.route]
        for (const r of routes) {
            if (r && !topGroupByRoute.has(r)) {
                topGroupByRoute.set(r, {
                    fingerprint: g.fingerprint,
                    category: g.category,
                    message: g.message,
                    count: g.count
                })
            }
        }
    }

    const endpoints = Array.from(byEndpoint.values()).map((ep) => {
        const percentiles = computePercentiles(ep.buckets)
        const errorRate = ep.count > 0 ? Number(((ep.errorCount / ep.count) * 100).toFixed(2)) : 0
        return {
            method: ep.method,
            route: ep.route,
            count: ep.count,
            count4xx: ep.count4xx,
            count5xx: ep.count5xx,
            errorCount: ep.errorCount,
            errorRate,
            avgDurationMs: ep.count > 0 ? Number((ep.sumDurationMs / ep.count).toFixed(2)) : 0,
            maxDurationMs: ep.maxDurationMs,
            ...percentiles,
            topErrorGroup: topGroupByRoute.get(ep.route) || null,
            lastErrorMessage: ep.lastErrorMessage,
            lastSeen: ep.lastSeen
        }
    })

    const sorters = {
        errorRate: (a, b) => b.errorRate - a.errorRate || b.errorCount - a.errorCount,
        count: (a, b) => b.count - a.count,
        errors: (a, b) => b.errorCount - a.errorCount,
        p95: (a, b) => b.p95 - a.p95,
        lastSeen: (a, b) => new Date(b.lastSeen) - new Date(a.lastSeen)
    }
    endpoints.sort(sorters[sortBy] || sorters.errorRate)

    const payload = {
        range: range.key,
        dataAsOf: new Date().toISOString(),
        percentilesApproximate: true,
        endpoints
    }

    await setAdminCache(cacheKey, payload)

    return res.status(200).json(new ApiResponse(200, payload, "Admin endpoints fetched successfully"))
})

export const getAdminErrorGroups = asyncHandler(async (req, res) => {
    const { range = "24h", category = "", resolved = "all", includeNoise = "false", refresh } = req.query
    const parsedRange = parseRange(range, "24h")
    const forceRefresh = refresh === "true"
    const showNoise = includeNoise === "true"
    const cacheKey = `admin:cache:monitor:errgroups:${parsedRange.key}:${category}:${resolved}:${showNoise}`

    if (!forceRefresh) {
        const cached = await getAdminCache(cacheKey)
        if (cached) {
            return res.status(200).json(new ApiResponse(200, cached, "Error groups fetched from cache"))
        }
    }

    if (forceRefresh) {
        await flushLogBuffer({ maxBatches: 10, batchSize: 500 })
    } else {
        await debouncedFlushBeforeRead()
    }
    await connectLogDb()
    const ErrorGroup = getErrorGroupModel()

    const filter = { lastSeen: { $gte: parsedRange.since } }

    if (category) filter.category = String(category).trim()
    if (resolved === "true") filter.resolved = true
    else if (resolved === "false") filter.resolved = false
    if (!showNoise) {
        filter.message = { $nin: NOISY_AUTH_ERROR_MESSAGES }
    }

    const groups = await ErrorGroup.find(filter)
        .sort({ count: -1, lastSeen: -1 })
        .limit(100)
        .lean()

    const payload = {
        range: parsedRange.key,
        dataAsOf: new Date().toISOString(),
        groups
    }
    await setAdminCache(cacheKey, payload)

    return res.status(200).json(
        new ApiResponse(200, payload, "Error groups fetched successfully")
    )
})

export const getAdminLogs = asyncHandler(async (req, res) => {
    const {
        requestId,
        route,
        status,
        category,
        userId,
        eventId,
        ip,
        serverName,
        from,
        to,
        cursor,
        limit = 25,
        scope = "app",
        includeNoise = "false",
        refresh
    } = req.query

    const showNoise = includeNoise === "true"
    const forceRefresh = refresh === "true"
    const cacheKey = `admin:cache:monitor:logs:${JSON.stringify({ requestId, route, status, category, userId, eventId, ip, serverName, from, to, cursor, limit, scope, includeNoise: showNoise })}`
    if (!forceRefresh) {
        const cached = await getAdminCache(cacheKey)
        if (cached) {
            return res.status(200).json(new ApiResponse(200, cached, "Logs fetched from cache"))
        }
    }

    if (forceRefresh) {
        await flushLogBuffer({ maxBatches: 10, batchSize: 500 })
    } else {
        await debouncedFlushBeforeRead()
    }
    await connectLogDb()
    const RequestLog = getRequestLogModel()

    const limitNum = Math.max(1, Math.min(50, parseInt(limit, 10) || 25))
    const filter = {}

    if (requestId) filter.requestId = String(requestId).trim()
    if (route) filter.route = String(route).trim()
    if (category) filter.errorCategory = String(category).trim()
    if (ip) filter.ip = String(ip).trim()
    if (serverName) filter.serverName = String(serverName).trim()
    if (userId && mongoose.isValidObjectId(userId)) filter.userId = new mongoose.Types.ObjectId(userId)
    if (eventId && mongoose.isValidObjectId(eventId)) filter.eventId = new mongoose.Types.ObjectId(eventId)

    if (!requestId) {
        if (scope === "admin") {
            filter.$or = [
                { actorType: "admin" },
                { route: /^\/api\/v1\/admin/ }
            ]
        } else if (scope === "app") {
            filter.actorType = { $ne: "admin" }
            if (!route) {
                filter.route = { $not: /^\/api\/v1\/admin/ }
            }
            if (!showNoise) {
                filter.$nor = [
                    {
                        status: 401,
                        errorMessage: { $in: NOISY_AUTH_ERROR_MESSAGES }
                    }
                ]
            }
        }
    }

    if (status) {
        if (status === "2xx") filter.status = { $gte: 200, $lt: 300 }
        else if (status === "4xx") filter.status = { $gte: 400, $lt: 500 }
        else if (status === "5xx") filter.status = { $gte: 500 }
        else if (status === "errors") filter.status = { $gte: 400 }
        else {
            const num = parseInt(status, 10)
            if (Number.isFinite(num)) filter.status = num
        }
    }

    if (from || to) {
        filter.timestamp = {}
        if (from) filter.timestamp.$gte = new Date(from)
        if (to) filter.timestamp.$lte = new Date(to)
    }

    if (cursor && mongoose.isValidObjectId(cursor)) {
        filter._id = { $lt: new mongoose.Types.ObjectId(cursor) }
    }

    const docs = await RequestLog.find(filter)
        .sort({ _id: -1 })
        .limit(limitNum + 1)
        .lean()

    const hasMore = docs.length > limitNum
    const items = hasMore ? docs.slice(0, limitNum) : docs
    const nextCursor = hasMore ? String(items[items.length - 1]._id) : null

    const userIds = items
        .filter((item) => item.actorType !== "admin" && item.userId)
        .map((item) => item.userId)
    const userMap = await batchLookupUsers(userIds)

    const enriched = items.map((item) => ({
        ...item,
        pinned: !item.expireAt,
        user:
            item.actorType === "admin"
                ? { _id: item.userId, name: "Admin", role: "Admin" }
                : item.userId
                    ? userMap.get(String(item.userId)) || { name: `deleted user (id ${item.userId})`, deletedFallback: true }
                    : null
    }))

    await getOpsSnapshot().catch(() => null)

    const payload = {
        dataAsOf: new Date().toISOString(),
        loggingStatus: getEffectiveLoggingState(),
        items: enriched,
        nextCursor,
        hasMore
    }
    await setAdminCache(cacheKey, payload)

    return res.status(200).json(
        new ApiResponse(200, payload, "Logs fetched successfully")
    )
})

export const getAdminLogDetail = asyncHandler(async (req, res) => {
    await debouncedFlushBeforeRead()
    await connectLogDb()
    const RequestLog = getRequestLogModel()

    const { requestId } = req.params
    const log = await RequestLog.findOne({ requestId }).lean()
    if (!log) {
        throw new ApiError(404, "Request log not found")
    }

    const windowStart = new Date(new Date(log.timestamp).getTime() - 5 * 60 * 1000)
    const windowEnd = new Date(new Date(log.timestamp).getTime() + 5 * 60 * 1000)

    const [sameFingerprint, sameUserNearby, userMap] = await Promise.all([
        log.errorFingerprint
            ? RequestLog.find({
                errorFingerprint: log.errorFingerprint,
                requestId: { $ne: log.requestId }
            })
                .select("requestId method route status durationMs timestamp userId errorMessage")
                .sort({ timestamp: -1 })
                .limit(10)
                .lean()
            : Promise.resolve([]),
        log.userId
            ? RequestLog.find({
                userId: log.userId,
                requestId: { $ne: log.requestId },
                timestamp: { $gte: windowStart, $lte: windowEnd }
            })
                .select("requestId method route status durationMs timestamp errorMessage")
                .sort({ timestamp: -1 })
                .limit(20)
                .lean()
            : Promise.resolve([]),
        log.actorType !== "admin" && log.userId
            ? batchLookupUsers([log.userId])
            : Promise.resolve(new Map())
    ])

    return res.status(200).json(
        new ApiResponse(
            200,
            {
                dataAsOf: new Date().toISOString(),
                log: {
                    ...log,
                    pinned: !log.expireAt,
                    user:
                        log.actorType === "admin"
                            ? { _id: log.userId, name: "Admin", role: "Admin" }
                            : log.userId
                                ? userMap.get(String(log.userId)) || { name: `deleted user (id ${log.userId})`, deletedFallback: true }
                                : null
                },
                relatedRequests: {
                    sameFingerprint,
                    sameUserNearby
                }
            },
            "Log trace detail fetched successfully"
        )
    )
})

export const getAdminEmails = asyncHandler(async (req, res) => {
    const { range = "24h", status = "", type = "", limit = 50, refresh } = req.query
    const parsedRange = parseRange(range, "24h")
    const forceRefresh = refresh === "true"
    const cacheKey = `admin:cache:monitor:emails:${parsedRange.key}:${status}:${type}:${limit}`

    if (!forceRefresh) {
        const cached = await getAdminCache(cacheKey)
        if (cached) {
            return res.status(200).json(new ApiResponse(200, cached, "Email stats and logs fetched from cache"))
        }
    }

    await connectLogDb()
    await ConnectRedis()
    const EmailLog = getEmailLogModel()

    const limitNum = Math.max(1, Math.min(100, parseInt(limit, 10) || 50))

    const filter = { timestamp: { $gte: parsedRange.since } }
    if (status) filter.status = String(status).trim()
    if (type) filter.type = String(type).trim()

    const [items, dailySummary] = await Promise.all([
        EmailLog.find(filter).sort({ timestamp: -1 }).limit(limitNum).lean(),
        getDailyEmailSummary().catch(() => ({ sent: 0, failed: 0, retried: 0, queued: 0 }))
    ])

    const dailyLimit = getEmailDailyLimit()
    const payload = {
        dataAsOf: new Date().toISOString(),
        range: parsedRange.key,
        today: {
            sent: Number(dailySummary?.sent || 0),
            failed: Number(dailySummary?.failed || 0),
            retried: Number(dailySummary?.retried || 0),
            queued: Number(dailySummary?.queued || 0),
            dailyLimit
        },
        items
    }
    await setAdminCache(cacheKey, payload)

    return res.status(200).json(
        new ApiResponse(200, payload, "Email stats and logs fetched successfully")
    )
})

export const resendAdminEmail = asyncHandler(async (req, res) => {
    const { emailLogId } = req.params
    if (!mongoose.isValidObjectId(emailLogId)) {
        throw new ApiError(400, "Invalid emailLogId")
    }

    await connectLogDb()
    const EmailLog = getEmailLogModel()
    const emailEntry = await EmailLog.findById(emailLogId).lean()
    if (!emailEntry) {
        throw new ApiError(404, "Email log entry not found")
    }

    if (["OTP_SENT", "ADMIN_OTP", "ADMIN_ALERT"].includes(emailEntry.type)) {
        throw new ApiError(403, "OTP and security alert emails can never be resent")
    }

    if (!["REGISTRATION_CONFIRMED", "EXPENSE_APPROVED"].includes(emailEntry.type)) {
        throw new ApiError(400, `Email type '${emailEntry.type}' is not eligible for resend`)
    }

    if (!emailEntry.refId) {
        throw new ApiError(400, "Email log entry has no refId to reconstruct recipient from mainDb")
    }

    const { result } = await withAudit({
        req,
        action: "email.resend",
        target: { type: "emailLog", id: emailLogId },
        reason: req.body?.reason || `Resend ${emailEntry.type}`,
        stepUp: false,
        getBefore: async () => ({ emailLogId, type: emailEntry.type, status: emailEntry.status }),
        perform: async () => {
            if (!process.env.QSTASH_TOKEN || !process.env.APP_URL) {
                throw new ApiError(500, "QStash is not configured for email resend")
            }

            let qstashPayload
            let toEmail
            const dedupeId = `resend-${emailLogId}-${Math.floor(Date.now() / 60000)}`

            if (emailEntry.type === "REGISTRATION_CONFIRMED") {
                const team = await Team.findById(emailEntry.refId)
                    .populate("leaderId", "name email")
                    .populate("eventId", "title venue startDate")
                    .lean()
                if (!team || !team.leaderId?.email) {
                    throw new ApiError(404, "Source registration or leader email not found")
                }
                toEmail = team.leaderId.email
                qstashPayload = {
                    type: "REGISTRATION_CONFIRMED",
                    refType: "registration",
                    refId: String(team._id),
                    data: {
                        userEmail: toEmail,
                        userName: team.leaderId.name,
                        eventTitle: team.eventId?.title || "Event",
                        registrationNumber: team.registrationNumber,
                        teamName: team.teamName,
                        paymentStatus: team.paymentStatus,
                        registrationStatus: team.registrationStatus,
                        venue: team.eventId?.venue || "",
                        startDate: team.eventId?.startDate,
                        members: team.members || []
                    }
                }
            } else {
                const expense = await Expense.findById(emailEntry.refId)
                    .populate("coordinatorId", "name email")
                    .lean()
                if (!expense || !expense.coordinatorId?.email) {
                    throw new ApiError(404, "Source expense or coordinator email not found")
                }
                toEmail = expense.coordinatorId.email
                qstashPayload = {
                    type: "EXPENSE_APPROVED",
                    refType: "expense",
                    refId: String(expense._id),
                    data: {
                        coordinatorEmail: toEmail,
                        coordinatorName: expense.coordinatorId.name,
                        claimTitle: expense.title,
                        approvedAmount: expense.approvedAmount ?? expense.requestedAmount
                    }
                }
            }

            const pubRes = await qstashClient.publishJSON({
                url: `${process.env.APP_URL.replace(/\/$/, "")}/api/v1/webhooks/notifications`,
                body: qstashPayload,
                deduplicationId: dedupeId
            })

            await recordEmailQueued({
                type: emailEntry.type,
                to: toEmail,
                messageId: pubRes?.messageId || "",
                requestId: req.requestId || "",
                refType: qstashPayload.refType,
                refId: qstashPayload.refId
            })

            return { queued: true, messageId: pubRes?.messageId || null, dedupeId }
        },
        getAfter: async (resData) => resData
    })

    await invalidateAdminCacheByPrefix("admin:cache:monitor:")
    return res.status(200).json(new ApiResponse(200, result, "Notification email re-queued successfully"))
})

export const deleteSingleLog = asyncHandler(async (req, res) => {
    const { requestId } = req.params
    await connectLogDb()
    const RequestLog = getRequestLogModel()

    const { result } = await withAudit({
        req,
        action: "log.deleteOne",
        target: { type: "requestLog", id: requestId },
        reason: req.body?.reason || "",
        stepUp: false,
        getBefore: async () => await RequestLog.findOne({ requestId }).select("requestId method route status timestamp").lean(),
        perform: async () => {
            const delRes = await RequestLog.deleteOne({ requestId })
            if (delRes.deletedCount === 0) {
                throw new ApiError(404, "Request log not found")
            }
            return { deletedCount: delRes.deletedCount }
        },
        getAfter: async (r) => r
    })

    await invalidateAdminCacheByPrefix("admin:cache:monitor:")
    return res.status(200).json(new ApiResponse(200, result, "Request log deleted"))
})

export const pinLog = asyncHandler(async (req, res) => {
    const { requestId } = req.params
    await connectLogDb()
    const RequestLog = getRequestLogModel()

    const { result } = await withAudit({
        req,
        action: "log.pin",
        target: { type: "requestLog", id: requestId },
        stepUp: false,
        getBefore: async () => {
            const doc = await RequestLog.findOne({ requestId }).select("requestId expireAt").lean()
            return doc ? { pinned: !doc.expireAt } : null
        },
        perform: async () => {
            const updated = await RequestLog.findOneAndUpdate(
                { requestId },
                { $unset: { expireAt: 1 } },
                { new: true }
            ).lean()
            if (!updated) throw new ApiError(404, "Request log not found")
            return { requestId, pinned: true }
        },
        getAfter: async (r) => r
    })

    await invalidateAdminCacheByPrefix("admin:cache:monitor:")
    return res.status(200).json(new ApiResponse(200, result, "Request log pinned permanently"))
})

export const unpinLog = asyncHandler(async (req, res) => {
    const { requestId } = req.params
    await connectLogDb()
    const RequestLog = getRequestLogModel()
    const retentionDays = Number(process.env.LOG_RETENTION_DAYS) || 3
    const expireAt = new Date(Date.now() + retentionDays * 24 * 60 * 60 * 1000)

    const { result } = await withAudit({
        req,
        action: "log.unpin",
        target: { type: "requestLog", id: requestId },
        stepUp: false,
        getBefore: async () => {
            const doc = await RequestLog.findOne({ requestId }).select("requestId expireAt").lean()
            return doc ? { pinned: !doc.expireAt } : null
        },
        perform: async () => {
            const updated = await RequestLog.findOneAndUpdate(
                { requestId },
                { $set: { expireAt } },
                { new: true }
            ).lean()
            if (!updated) throw new ApiError(404, "Request log not found")
            return { requestId, pinned: false, expireAt }
        },
        getAfter: async (r) => r
    })

    await invalidateAdminCacheByPrefix("admin:cache:monitor:")
    return res.status(200).json(new ApiResponse(200, result, "Request log unpinned"))
})

const toggleErrorGroupResolve = async (req, res, resolved) => {
    const { id } = req.params
    await connectLogDb()
    const ErrorGroup = getErrorGroupModel()

    const query = mongoose.isValidObjectId(id) ? { _id: id } : { fingerprint: id }
    const action = resolved ? "errorGroup.resolve" : "errorGroup.unresolve"

    const { result } = await withAudit({
        req,
        action,
        target: { type: "errorGroup", id },
        stepUp: false,
        getBefore: async () => await ErrorGroup.findOne(query).select("fingerprint resolved").lean(),
        perform: async () => {
            const updated = await ErrorGroup.findOneAndUpdate(
                query,
                { $set: { resolved } },
                { new: true }
            ).lean()
            if (!updated) throw new ApiError(404, "Error group not found")
            return updated
        },
        getAfter: async (doc) => ({ fingerprint: doc.fingerprint, resolved: doc.resolved })
    })

    await invalidateAdminCacheByPrefix("admin:cache:monitor:")
    return res.status(200).json(
        new ApiResponse(200, result, `Error group ${resolved ? "resolved" : "reopened"}`)
    )
}

export const resolveErrorGroup = asyncHandler(async (req, res) => toggleErrorGroupResolve(req, res, true))
export const unresolveErrorGroup = asyncHandler(async (req, res) => toggleErrorGroupResolve(req, res, false))

const runDeleteSlice = async (mongoFilter, timeBudgetMs = LOG_DELETE_TIME_BUDGET_MS) => {
    const RequestLog = getRequestLogModel()
    const deadline = Date.now() + timeBudgetMs
    let deleted = 0

    while (Date.now() < deadline) {
        const batchDocs = await RequestLog.find(mongoFilter)
            .select("_id")
            .limit(LOG_DELETE_BATCH_SIZE)
            .lean()

        if (batchDocs.length === 0) {
            return { deleted, remaining: 0, done: true }
        }

        const ids = batchDocs.map((d) => d._id)
        const delRes = await RequestLog.deleteMany({ _id: { $in: ids } })
        deleted += delRes.deletedCount || 0

        if (batchDocs.length < LOG_DELETE_BATCH_SIZE) {
            return { deleted, remaining: 0, done: true }
        }
    }

    const remaining = await RequestLog.countDocuments(mongoFilter)
    return {
        deleted,
        remaining,
        done: remaining === 0
    }
}

export const deleteLogsByFilter = asyncHandler(async (req, res) => {
    await connectLogDb()
    await ConnectRedis()
    const RequestLog = getRequestLogModel()

    const normFilter = normalizeLogDeleteFilter(req.body?.filter || {})
    const filterHash = hashTarget({ type: "logsFilter", filter: normFilter })
    const mongoFilter = buildMongoFilterFromNormalized(normFilter)

    if (req.body?.dryRun === true) {
        const count = await RequestLog.countDocuments(mongoFilter)
        return res.status(200).json(
            new ApiResponse(200, { count, filterHash, filter: normFilter }, "Dry-run count calculated")
        )
    }

    const AdminAudit = getAdminAuditModel()
    const auditEntry = await AdminAudit.create({
        actorType: "admin",
        adminId: req.admin._id,
        adminEmail: req.admin.email,
        action: "logs.deleteByFilter",
        target: { type: "logsFilter", id: filterHash, filterHash },
        before: { filter: normFilter },
        after: null,
        diff: null,
        reason: String(req.body?.reason || "Filter-based log deletion"),
        status: "pending",
        ip: req.ip || "",
        userAgent: String(req.headers["user-agent"] || "").slice(0, 300),
        requestId: req.requestId || "",
        stepUp: true,
        createdAt: new Date()
    })

    const slice = await runDeleteSlice(mongoFilter)
    const jobId = crypto.randomBytes(12).toString("hex")

    if (slice.done) {
        await AdminAudit.updateOne(
            { _id: auditEntry._id, status: "pending" },
            {
                $set: {
                    status: "done",
                    after: { deletedCount: slice.deleted },
                    diff: { deletedCount: { from: 0, to: slice.deleted } },
                    completedAt: new Date()
                }
            }
        )
        await invalidateAdminCacheByPrefix("admin:cache:monitor:")
        return res.status(200).json(
            new ApiResponse(
                200,
                { deleted: slice.deleted, remaining: 0, jobId, done: true, auditId: auditEntry._id },
                "Matching logs deleted"
            )
        )
    }

    await redisClient.set(
        `${LOG_JOB_PREFIX}${jobId}`,
        JSON.stringify({
            jobId,
            adminId: String(req.admin._id),
            action: "logs.deleteByFilter",
            filterHash,
            normFilter,
            deleted: slice.deleted,
            auditId: String(auditEntry._id)
        }),
        { EX: LOG_JOB_TTL_SEC }
    )

    await invalidateAdminCacheByPrefix("admin:cache:monitor:")
    return res.status(200).json(
        new ApiResponse(
            200,
            { deleted: slice.deleted, remaining: slice.remaining, jobId, done: false, auditId: auditEntry._id },
            "Partial delete completed; call continue endpoint to finish"
        )
    )
})

export const clearAllLogs = asyncHandler(async (req, res) => {
    await connectLogDb()
    await ConnectRedis()
    const includePinned = Boolean(req.body?.includePinned)
    const filterHash = hashTarget({ type: "logsClearAll", includePinned })
    const mongoFilter = includePinned ? {} : { expireAt: { $exists: true } }

    const AdminAudit = getAdminAuditModel()
    const auditEntry = await AdminAudit.create({
        actorType: "admin",
        adminId: req.admin._id,
        adminEmail: req.admin.email,
        action: "logs.clearAll",
        target: { type: "logsClearAll", id: filterHash, includePinned },
        before: { includePinned },
        after: null,
        diff: null,
        reason: String(req.body?.reason || "Clear all request logs"),
        status: "pending",
        ip: req.ip || "",
        userAgent: String(req.headers["user-agent"] || "").slice(0, 300),
        requestId: req.requestId || "",
        stepUp: true,
        createdAt: new Date()
    })

    const slice = await runDeleteSlice(mongoFilter)
    const jobId = crypto.randomBytes(12).toString("hex")

    if (slice.done) {
        await AdminAudit.updateOne(
            { _id: auditEntry._id, status: "pending" },
            {
                $set: {
                    status: "done",
                    after: { deletedCount: slice.deleted },
                    diff: { deletedCount: { from: 0, to: slice.deleted } },
                    completedAt: new Date()
                }
            }
        )
        await invalidateAdminCacheByPrefix("admin:cache:monitor:")
        return res.status(200).json(
            new ApiResponse(
                200,
                { deleted: slice.deleted, remaining: 0, jobId, done: true, auditId: auditEntry._id },
                "Logs cleared"
            )
        )
    }

    await redisClient.set(
        `${LOG_JOB_PREFIX}${jobId}`,
        JSON.stringify({
            jobId,
            adminId: String(req.admin._id),
            action: "logs.clearAll",
            filterHash,
            includePinned,
            deleted: slice.deleted,
            auditId: String(auditEntry._id)
        }),
        { EX: LOG_JOB_TTL_SEC }
    )

    await invalidateAdminCacheByPrefix("admin:cache:monitor:")
    return res.status(200).json(
        new ApiResponse(
            200,
            { deleted: slice.deleted, remaining: slice.remaining, jobId, done: false, auditId: auditEntry._id },
            "Partial clear completed; call continue endpoint to finish"
        )
    )
})

export const continueLogDeleteJob = asyncHandler(async (req, res) => {
    const { jobId } = req.params
    await ConnectRedis()
    await connectLogDb()

    const key = `${LOG_JOB_PREFIX}${jobId}`
    const raw = await redisClient.get(key)
    if (!raw) {
        throw new ApiError(404, "Log delete job not found or expired")
    }

    const job = JSON.parse(raw)
    if (job.adminId !== String(req.admin._id)) {
        throw new ApiError(403, "Log delete job belongs to a different admin")
    }

    if (req.body?.filterHash && req.body.filterHash !== job.filterHash) {
        throw new ApiError(403, "Filter hash does not match authorized job")
    }

    const rebuiltFilter =
        job.action === "logs.clearAll"
            ? job.includePinned
                ? {}
                : { expireAt: { $exists: true } }
            : buildMongoFilterFromNormalized(job.normFilter || {})

    const slice = await runDeleteSlice(rebuiltFilter)
    const totalDeleted = (job.deleted || 0) + slice.deleted

    if (slice.done) {
        await redisClient.del(key)
        const AdminAudit = getAdminAuditModel()
        if (job.auditId) {
            await AdminAudit.updateOne(
                { _id: job.auditId, status: "pending" },
                {
                    $set: {
                        status: "done",
                        after: { deletedCount: totalDeleted },
                        diff: { deletedCount: { from: 0, to: totalDeleted } },
                        completedAt: new Date()
                    }
                }
            )
        }
        await invalidateAdminCacheByPrefix("admin:cache:monitor:")
        return res.status(200).json(
            new ApiResponse(
                200,
                { deleted: totalDeleted, remaining: 0, jobId, done: true },
                "Log delete job completed"
            )
        )
    }

    job.deleted = totalDeleted
    await redisClient.set(key, JSON.stringify(job), { EX: LOG_JOB_TTL_SEC })

    await invalidateAdminCacheByPrefix("admin:cache:monitor:")
    return res.status(200).json(
        new ApiResponse(
            200,
            { deleted: totalDeleted, remaining: slice.remaining, jobId, done: false },
            "Log delete job slice completed; continue again"
        )
    )
})

export const getAdminAiLogs = asyncHandler(async (req, res) => {
    const {
        range = "24h",
        kind = "all",
        llmOnly = "false",
        status = "",
        q = "",
        cursor,
        limit = 25,
        refresh
    } = req.query

    const parsedRange = parseRange(range, "24h")
    const forceRefresh = refresh === "true"
    const cleanQ = String(q || "").trim()
    const cacheKey = `admin:cache:monitor:ai:${JSON.stringify({ range: parsedRange.key, kind, llmOnly, status, q: cleanQ, cursor: cursor || "", limit })}`

    if (!forceRefresh) {
        const cached = await getAdminCache(cacheKey)
        if (cached) {
            return res.status(200).json(new ApiResponse(200, cached, "AI & RAG query logs fetched from cache"))
        }
    }

    await connectLogDb()
    const AiQueryLog = getAiQueryLogModel()
    const limitNum = Math.max(1, Math.min(50, parseInt(limit, 10) || 25))

    const rangeMatch = { timestamp: { $gte: parsedRange.since } }
    const filter = { ...rangeMatch }
    if (kind === "rag" || kind === "agent") filter.kind = kind
    if (llmOnly === "true") {
        filter.llmCalled = true
    } else if (llmOnly === "cache") {
        filter.source = { $in: ["l1-cache", "redis-cache", "semantic-cache", "single-flight-cache"] }
    }
    if (status) filter.status = String(status).trim()
    if (cleanQ) {
        const escaped = cleanQ.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
        const regex = new RegExp(escaped, "i")
        filter.$or = [
            { query: regex },
            { answer: regex },
            { eventTitle: regex },
            { toolUsed: regex }
        ]
    }
    if (cursor && mongoose.isValidObjectId(cursor)) {
        filter._id = { $lt: new mongoose.Types.ObjectId(cursor) }
    }

    const [docs, rangeAgg, dailySummary, cacheStats] = await Promise.all([
        AiQueryLog.find(filter).sort({ _id: -1 }).limit(limitNum + 1).lean(),
        AiQueryLog.aggregate([
            { $match: rangeMatch },
            {
                $group: {
                    _id: null,
                    totalQueries: { $sum: 1 },
                    ragQueries: { $sum: { $cond: [{ $eq: ["$kind", "rag"] }, 1, 0] } },
                    agentQueries: { $sum: { $cond: [{ $eq: ["$kind", "agent"] }, 1, 0] } },
                    llmCalls: { $sum: { $cond: ["$llmCalled", 1, 0] } },
                    ragLlmCalls: {
                        $sum: {
                            $cond: [
                                { $and: [{ $eq: ["$kind", "rag"] }, { $eq: ["$llmCalled", true] }] },
                                1,
                                0
                            ]
                        }
                    },
                    cacheHits: {
                        $sum: {
                            $cond: [{ $in: ["$source", ["l1-cache", "redis-cache", "semantic-cache", "single-flight-cache"]] }, 1, 0]
                        }
                    },
                    l1CacheHits: { $sum: { $cond: [{ $eq: ["$source", "l1-cache"] }, 1, 0] } },
                    redisCacheHits: { $sum: { $cond: [{ $eq: ["$source", "redis-cache"] }, 1, 0] } },
                    semanticCacheHits: { $sum: { $cond: [{ $eq: ["$source", "semantic-cache"] }, 1, 0] } },
                    singleFlightHits: { $sum: { $cond: [{ $eq: ["$source", "single-flight-cache"] }, 1, 0] } },
                    smallTalkHits: { $sum: { $cond: [{ $eq: ["$source", "smalltalk"] }, 1, 0] } },
                    blockedQueries: { $sum: { $cond: [{ $eq: ["$status", "blocked"] }, 1, 0] } },
                    fallbackQueries: { $sum: { $cond: [{ $eq: ["$status", "fallback"] }, 1, 0] } },
                    promptTokens: { $sum: "$promptTokens" },
                    completionTokens: { $sum: "$completionTokens" },
                    totalTokens: { $sum: "$totalTokens" },
                    avgLatencyMs: { $avg: "$latencyMs" }
                }
            }
        ]),
        getDailyAiSummary().catch(() => ({ today: {}, limits: {} })),
        getRagCacheStats().catch(() => null)
    ])

    const hasMore = docs.length > limitNum
    const items = hasMore ? docs.slice(0, limitNum) : docs
    const nextCursor = hasMore ? String(items[items.length - 1]._id) : null

    const userIds = items.map((item) => item.userId).filter((uid) => mongoose.isValidObjectId(uid))
    const userMap = await batchLookupUsers(userIds)

    const enriched = items.map((item) => ({
        ...item,
        user:
            item.userId && mongoose.isValidObjectId(item.userId)
                ? userMap.get(String(item.userId)) || { name: `User (${item.userId})`, role: item.userRole || "user" }
                : null
    }))

    const agg = rangeAgg?.[0] || {}
    const ragQueriesNum = Number(agg.ragQueries || 0)
    const cacheHitsNum = Number(agg.cacheHits || 0)
    const ragLlmCallsNum = Number(agg.ragLlmCalls || 0)
    const cacheDenom = cacheHitsNum + ragLlmCallsNum
    const cacheHitRate = cacheDenom > 0 ? Math.round((cacheHitsNum / cacheDenom) * 100) : 0

    const payload = {
        dataAsOf: new Date().toISOString(),
        range: parsedRange.key,
        summary: {
            today: dailySummary.today || {},
            rpm: dailySummary.rpm || {},
            limits: dailySummary.limits || {},
            cache: cacheStats,
            rangeTotals: {
                totalQueries: Number(agg.totalQueries || 0),
                ragQueries: ragQueriesNum,
                agentQueries: Number(agg.agentQueries || 0),
                llmCalls: Number(agg.llmCalls || 0),
                ragLlmCalls: ragLlmCallsNum,
                cacheHits: cacheHitsNum,
                l1CacheHits: Number(agg.l1CacheHits || 0),
                redisCacheHits: Number(agg.redisCacheHits || 0),
                semanticCacheHits: Number(agg.semanticCacheHits || 0),
                singleFlightHits: Number(agg.singleFlightHits || 0),
                cacheHitRate,
                smallTalkHits: Number(agg.smallTalkHits || 0),
                blockedQueries: Number(agg.blockedQueries || 0),
                fallbackQueries: Number(agg.fallbackQueries || 0),
                promptTokens: Number(agg.promptTokens || 0),
                completionTokens: Number(agg.completionTokens || 0),
                totalTokens: Number(agg.totalTokens || 0),
                avgLatencyMs: Math.round(Number(agg.avgLatencyMs || 0))
            }
        },
        items: enriched,
        nextCursor,
        hasMore
    }

    await setAdminCache(cacheKey, payload, 20)

    return res.status(200).json(
        new ApiResponse(200, payload, "AI & RAG query logs fetched successfully")
    )
})

export const purgeLogsDatabase = asyncHandler(async (req, res) => {
    const confirm = String(req.body?.confirm || "").trim()
    if (confirm !== "DELETE LOGS") {
        throw new ApiError(400, "Confirmation phrase 'DELETE LOGS' is required")
    }

    const includePinned = Boolean(req.body?.includePinned)
    const clearMetricsAndGroups = req.body?.clearMetricsAndGroups !== false

    await Promise.all([connectLogDb(), ConnectRedis().catch(() => {})])
    const RequestLog = getRequestLogModel()
    const ErrorGroup = getErrorGroupModel()
    const Metrics1Min = getMetrics1MinModel()
    const AdminAudit = getAdminAuditModel()

    const mongoFilter = includePinned ? {} : { expireAt: { $exists: true } }
    const [reqDel, errDel, metDel] = await Promise.all([
        RequestLog.deleteMany(mongoFilter),
        clearMetricsAndGroups ? ErrorGroup.deleteMany({}) : Promise.resolve({ deletedCount: 0 }),
        clearMetricsAndGroups ? Metrics1Min.deleteMany({}) : Promise.resolve({ deletedCount: 0 })
    ])

    let clearedRedisBuffer = 0
    if (redisClient.isOpen) {
        clearedRedisBuffer = Number(await redisClient.lLen(LOG_BUFFER_KEY).catch(() => 0))
        await Promise.all([
            redisClient.del(LOG_BUFFER_KEY).catch(() => {}),
            redisClient.del("log:buffer:shedding").catch(() => {}),
            redisClient.del("log:flush:lastAt").catch(() => {})
        ])
    }

    await AdminAudit.create({
        actorType: "admin",
        adminId: req.admin._id,
        adminEmail: req.admin.email,
        action: "logs.purgeDb",
        target: { type: "logsDatabase", id: "all", includePinned, clearMetricsAndGroups },
        before: null,
        after: {
            deletedRequestLogs: reqDel.deletedCount || 0,
            deletedErrorGroups: errDel.deletedCount || 0,
            deletedMetrics: metDel.deletedCount || 0,
            clearedRedisBuffer
        },
        reason: String(req.body?.reason || "Manual database log purge from Admin UI"),
        status: "done",
        ip: req.ip || "",
        userAgent: String(req.headers["user-agent"] || "").slice(0, 300),
        requestId: req.requestId || "",
        stepUp: false,
        createdAt: new Date(),
        completedAt: new Date()
    }).catch(() => {})

    await invalidateAllAdminCaches()

    return res.status(200).json(
        new ApiResponse(
            200,
            {
                deletedRequestLogs: reqDel.deletedCount || 0,
                deletedErrorGroups: errDel.deletedCount || 0,
                deletedMetrics: metDel.deletedCount || 0,
                clearedRedisBuffer
            },
            "Logs deleted from database successfully"
        )
    )
})

export const testAdminRagHealth = asyncHandler(async (req, res) => {
    const t0 = Date.now()
    const runSampleQuery = req.body?.runSampleQuery !== false
    const customQuery = String(req.body?.query || "What is the schedule and registration fee?").trim()
    const eventId = req.body?.eventId ? String(req.body.eventId).trim() : ""

    const health = await checkRagInfrastructureHealth()
    let sample = null

    if (runSampleQuery) {
        let targetEvent = null
        if (eventId && mongoose.isValidObjectId(eventId)) {
            targetEvent = await Event.findOne({ _id: eventId, status: { $ne: "Deleted" } }).lean()
        }
        if (!targetEvent) {
            targetEvent = await Event.findOne({ status: { $ne: "Deleted" } }).sort({ startDate: -1 }).lean()
        }

        if (targetEvent) {
            const scopeId = String(targetEvent._id)
            const cached = await getCachedRagAnswer({ eventId: scopeId, query: customQuery })
            if (cached?.answer) {
                sample = {
                    eventId: scopeId,
                    eventTitle: targetEvent.title,
                    query: customQuery,
                    answer: cached.answer,
                    source: cached.source || "EventHub AI Cache",
                    model: cached.model || "",
                    cached: true,
                    totalTokens: 0,
                    latencyMs: Date.now() - t0
                }
            } else {
                const ragRes = await generateNodeRagAnswer({
                    event: targetEvent,
                    query: customQuery,
                    db: mongoose.connection?.db
                }).catch((err) => ({ error: err?.message || "RAG test failed" }))

                if (ragRes?.answer) {
                    setCachedRagAnswer({
                        eventId: scopeId,
                        query: customQuery,
                        payload: {
                            answer: ragRes.answer,
                            source: ragRes.source,
                            event: ragRes.event,
                            model: ragRes._telemetry?.model || ""
                        },
                        ttlSec: 1800
                    }).catch(() => {})
                }

                sample = {
                    eventId: scopeId,
                    eventTitle: targetEvent.title,
                    query: customQuery,
                    answer: ragRes?.answer || "",
                    error: ragRes?.error || "",
                    source: ragRes?.source || ragRes?._telemetry?.source || "",
                    model: ragRes?._telemetry?.model || "",
                    cached: false,
                    totalTokens: Number(ragRes?._telemetry?.totalTokens || 0),
                    latencyMs: Date.now() - t0
                }
            }
        }
    }

    return res.status(200).json(
        new ApiResponse(200, { health, sample, checkedAt: new Date().toISOString() }, "RAG health & diagnostic check completed")
    )
})

export const refreshAdminCacheHandler = asyncHandler(async (req, res) => {
    const [flushResult, clearedKeys] = await Promise.all([
        flushLogBuffer({ maxBatches: 10, batchSize: 500 }),
        invalidateAllAdminCaches()
    ])
    return res.status(200).json(
        new ApiResponse(
            200,
            {
                flushed: flushResult?.flushed || 0,
                clearedKeys,
                refreshedAt: new Date().toISOString()
            },
            "Admin cache cleared and logs flushed"
        )
    )
})

export default {
    normalizeLogDeleteFilter,
    getAdminOverview,
    getAdminEndpoints,
    getAdminErrorGroups,
    getAdminLogs,
    getAdminLogDetail,
    getAdminEmails,
    resendAdminEmail,
    deleteSingleLog,
    pinLog,
    unpinLog,
    resolveErrorGroup,
    unresolveErrorGroup,
    deleteLogsByFilter,
    clearAllLogs,
    purgeLogsDatabase,
    continueLogDeleteJob,
    getAdminAiLogs,
    testAdminRagHealth,
    refreshAdminCacheHandler
}
