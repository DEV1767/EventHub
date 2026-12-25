import Joi from "joi"
import mongoose from "mongoose"
import redisClient, { ConnectRedis } from "../config/redis.js"
import { connectLogDb } from "../config/logDb.js"
import { getMetrics1MinModel } from "../models/log/metrics1Min.model.js"
import { getAlertLogModel } from "../models/log/alertLog.model.js"
import User from "../models/user.models.js"
import { ApiError, ApiResponse } from "../utils/apiHandler.js"
import asyncHandler from "../utils/asyncHandler.js"
import { withAudit } from "../services/audit.service.js"
import { computePercentiles, createEmptyBuckets, mergeBuckets } from "../utils/histogram.js"
import {
    BANS_IPS_KEY,
    CONFIG_ALERTS_KEY,
    CONFIG_BILLING_KEY,
    CONFIG_RATELIMITS_KEY,
    CONFIG_SWITCHES_KEY,
    DEFAULT_ALERT_CONFIG,
    DEFAULT_BILLING_CONFIG,
    DEFAULT_RATE_LIMITS,
    WHITELIST_IPS_KEY,
    WHITELIST_USERS_KEY,
    getOpsSnapshot,
    invalidateOpsSnapshot
} from "../services/opsConfig.service.js"
import { clearUserCache, generateStatusRef, setUserBlockInRedis } from "../services/adminManagement.service.js"
import { getAdminCache, setAdminCache, invalidateAdminCacheByPrefix } from "../services/adminCache.service.js"
import { clearServerLoadMetrics, getPublicOverloadSignal, getServerLoadOverview } from "../services/serverLoad.service.js"

const getUtcDayKey = (d = new Date()) =>
    `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`

const getUtcHourKey = (d = new Date()) =>
    `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, "0")}${String(d.getUTCDate()).padStart(2, "0")}${String(d.getUTCHours()).padStart(2, "0")}`

export const getPublicSystemStatus = asyncHandler(async (req, res) => {
    const snapshot = await getOpsSnapshot()
    res.setHeader("Cache-Control", "public, max-age=10")

    return res.status(200).json(
        new ApiResponse(
            200,
            {
                maintenance: snapshot.switches.maintenance,
                razorpayEnabled: snapshot.switches.razorpayEnabled,
                aiEnabled: snapshot.switches.aiEnabled,
                uploadsEnabled: snapshot.switches.uploadsEnabled,
                pausedEventIds: snapshot.switches.pausedEventIds,
                message: snapshot.switches.maintenanceMessage || "",
                maintenanceUntil: snapshot.switches.maintenanceUntil || null,
                highTraffic: getPublicOverloadSignal().highTraffic
            },
            "System status fetched"
        )
    )
})

export const getLiveOpsDashboard = asyncHandler(async (req, res) => {
    const forceRefresh = req.query.refresh === "true"
    const cacheKey = "admin:cache:ops:live"
    if (!forceRefresh) {
        const cached = await getAdminCache(cacheKey)
        if (cached) {
            return res.status(200).json(new ApiResponse(200, cached, "Live ops data fetched"))
        }
    }

    await ConnectRedis()
    await connectLogDb()

    const snapshot = await getOpsSnapshot(true)
    const now = new Date()
    const dayKey = getUtcDayKey(now)
    const hourKey = getUtcHourKey(now)
    const fifteenMinAgo = new Date(Date.now() - 15 * 60 * 1000)

    const Metrics1Min = getMetrics1MinModel()
    const AlertLog = getAlertLogModel()

    const [
        regThisHour,
        activeUsers5m,
        metricRows,
        topRateLimitUsers,
        topRateLimitIps,
        needsReviewUsers,
        recentAlerts
    ] = await Promise.all([
        redisClient.get(`metrics:reg:hour:${hourKey}`).catch(() => "0"),
        redisClient.zCount("metrics:active_users", Date.now() - 5 * 60 * 1000, "+inf").catch(() => 0),
        Metrics1Min.find({
            minute: { $gte: fifteenMinAgo },
            $or: [{ route: /register/i }, { route: /payment|razorpay|settle/i }]
        }).lean(),
        redisClient.zRangeWithScores(`rl:hits:users:${dayKey}`, 0, 19, { REV: true }).catch(() => []),
        redisClient.zRangeWithScores(`rl:hits:ips:${dayKey}`, 0, 19, { REV: true }).catch(() => []),
        User.find({ needsReview: true })
            .select("name email role status statusReason statusUntil statusRef statusChangedAt")
            .sort({ statusChangedAt: -1 })
            .limit(50)
            .lean(),
        AlertLog.find().sort({ timestamp: -1 }).limit(20).lean()
    ])

    const regBuckets = createEmptyBuckets()
    const payBuckets = createEmptyBuckets()
    let regTotal = 0
    let regErr = 0
    let payTotal = 0
    let payErr = 0

    for (const r of metricRows) {
        if (/register/i.test(r.route)) {
            regTotal += r.count || 0
            regErr += r.errorCount || 0
            mergeBuckets(regBuckets, r.latencyBuckets)
        } else {
            payTotal += r.count || 0
            payErr += r.errorCount || 0
            mergeBuckets(payBuckets, r.latencyBuckets)
        }
    }

    const payload = {
        dataAsOf: now.toISOString(),
        registrationsThisHour: Number(regThisHour || 0),
        activeUsers5m: Number(activeUsers5m || 0),
        endpointHealth: {
            register: {
                count: regTotal,
                errorRate: regTotal > 0 ? Number(((regErr / regTotal) * 100).toFixed(2)) : 0,
                ...computePercentiles(regBuckets)
            },
            payment: {
                count: payTotal,
                errorRate: payTotal > 0 ? Number(((payErr / payTotal) * 100).toFixed(2)) : 0,
                ...computePercentiles(payBuckets)
            }
        },
        rateLimitHits: {
            topUsers: topRateLimitUsers,
            topIps: topRateLimitIps
        },
        needsReview: needsReviewUsers,
        switches: snapshot.switches,
        billing: snapshot.billing,
        bans: Array.from(snapshot.bans.entries()).map(([ip, info]) => ({ ip, ...info })),
        whitelist: {
            ips: Array.from(snapshot.whitelistIps),
            users: Array.from(snapshot.whitelistUsers)
        },
        recentAlerts
    }

    await setAdminCache(cacheKey, payload, 15)

    return res.status(200).json(
        new ApiResponse(200, payload, "Live ops data fetched")
    )
})

export const getRateLimitConfig = asyncHandler(async (req, res) => {
    const snapshot = await getOpsSnapshot(true)
    return res.status(200).json(new ApiResponse(200, snapshot.rateLimits, "Rate limit config fetched"))
})

const rateLimitUpdateSchema = Joi.object({
    limiter: Joi.string().valid(...Object.keys(DEFAULT_RATE_LIMITS)).required(),
    limit: Joi.number().integer().min(1).max(100000).required(),
    windowSec: Joi.number().integer().min(10).max(86400).required(),
    keyMode: Joi.string().valid("user_or_ip", "email_ip").optional(),
    ipCeiling: Joi.number().integer().min(10).max(100000).optional(),
    reason: Joi.string().trim().allow("")
})

export const updateRateLimitConfig = asyncHandler(async (req, res) => {
    const { error, value } = rateLimitUpdateSchema.validate(req.body)
    if (error) throw new ApiError(400, error.details[0].message)

    await ConnectRedis()
    const { limiter, reason = "", ...cfg } = value

    const { result, auditId } = await withAudit({
        req,
        action: "rateLimit.update",
        target: { type: "rateLimit", id: limiter },
        reason,
        stepUp: false,
        getBefore: async () => (await getOpsSnapshot(true)).rateLimits[limiter],
        perform: async () => {
            const current = (await getOpsSnapshot(true)).rateLimits[limiter] || {}
            const nextCfg = { ...current, ...cfg }
            await redisClient.hSet(CONFIG_RATELIMITS_KEY, limiter, JSON.stringify(nextCfg))
            invalidateOpsSnapshot()
            return nextCfg
        },
        getAfter: async (r) => r
    })

    await invalidateAdminCacheByPrefix("admin:cache:ops:")
    return res.status(200).json(new ApiResponse(200, { limiter, config: result, auditId }, "Rate limit config updated"))
})

export const addWhitelistEntry = asyncHandler(async (req, res) => {
    const { type, value: entryVal, reason = "" } = req.body || {}
    if (!["ip", "user"].includes(type) || !String(entryVal || "").trim()) {
        throw new ApiError(400, "Provide type ('ip' or 'user') and value")
    }
    const cleanVal = String(entryVal).trim()
    await ConnectRedis()

    const { result, auditId } = await withAudit({
        req,
        action: "whitelist.add",
        target: { type: `whitelist_${type}`, id: cleanVal },
        reason,
        stepUp: false,
        perform: async () => {
            const key = type === "ip" ? WHITELIST_IPS_KEY : WHITELIST_USERS_KEY
            await redisClient.sAdd(key, cleanVal)
            invalidateOpsSnapshot()
            return { type, value: cleanVal, whitelisted: true }
        },
        getAfter: async (r) => r
    })

    await invalidateAdminCacheByPrefix("admin:cache:ops:")
    return res.status(200).json(new ApiResponse(200, { ...result, auditId }, "Added to whitelist"))
})

export const removeWhitelistEntry = asyncHandler(async (req, res) => {
    const { type, value: entryVal, reason = "" } = req.body || {}
    if (!["ip", "user"].includes(type) || !String(entryVal || "").trim()) {
        throw new ApiError(400, "Provide type ('ip' or 'user') and value")
    }
    const cleanVal = String(entryVal).trim()
    await ConnectRedis()

    const { result, auditId } = await withAudit({
        req,
        action: "whitelist.remove",
        target: { type: `whitelist_${type}`, id: cleanVal },
        reason,
        stepUp: false,
        perform: async () => {
            const key = type === "ip" ? WHITELIST_IPS_KEY : WHITELIST_USERS_KEY
            await redisClient.sRem(key, cleanVal)
            invalidateOpsSnapshot()
            return { type, value: cleanVal, whitelisted: false }
        },
        getAfter: async (r) => r
    })

    await invalidateAdminCacheByPrefix("admin:cache:ops:")
    return res.status(200).json(new ApiResponse(200, { ...result, auditId }, "Removed from whitelist"))
})

export const banIpAddress = asyncHandler(async (req, res) => {
    const { ip, reason = "", durationMinutes = null } = req.body || {}
    const cleanIp = String(ip || "").trim().replace(/^::ffff:/, "")
    if (!cleanIp || !String(reason).trim()) {
        throw new ApiError(400, "Both ip and reason are required")
    }

    await ConnectRedis()
    const ref = generateStatusRef("BAN")
    const expiresAt = durationMinutes
        ? new Date(Date.now() + Number(durationMinutes) * 60 * 1000).toISOString()
        : null

    const { result, auditId } = await withAudit({
        req,
        action: "ip.ban",
        target: { type: "ip", id: cleanIp },
        reason: String(reason).trim(),
        stepUp: false,
        getBefore: async () => (await getOpsSnapshot(true)).bans.get(cleanIp) || null,
        perform: async () => {
            const payload = { reason: String(reason).trim(), ref, expiresAt, bannedAt: new Date().toISOString() }
            await redisClient.hSet(BANS_IPS_KEY, cleanIp, JSON.stringify(payload))
            invalidateOpsSnapshot()
            return { ip: cleanIp, ...payload }
        },
        getAfter: async (r) => r
    })

    await invalidateAdminCacheByPrefix("admin:cache:ops:")
    return res.status(200).json(new ApiResponse(200, { ...result, auditId }, "IP banned"))
})

export const unblockIpAddress = asyncHandler(async (req, res) => {
    const { ip, reason = "Unblocked by admin" } = req.body || {}
    const cleanIp = String(ip || "").trim().replace(/^::ffff:/, "")
    if (!cleanIp) throw new ApiError(400, "ip is required")

    await ConnectRedis()

    const { result, auditId } = await withAudit({
        req,
        action: "ip.unblock",
        target: { type: "ip", id: cleanIp },
        reason,
        stepUp: false,
        getBefore: async () => (await getOpsSnapshot(true)).bans.get(cleanIp) || null,
        perform: async () => {
            await redisClient.hDel(BANS_IPS_KEY, cleanIp)
            invalidateOpsSnapshot()
            return { ip: cleanIp, banned: false }
        },
        getAfter: async (r) => r
    })

    await invalidateAdminCacheByPrefix("admin:cache:ops:")
    return res.status(200).json(new ApiResponse(200, { ...result, auditId }, "IP unblocked"))
})

export const getNeedsReviewUsers = asyncHandler(async (req, res) => {
    const users = await User.find({ needsReview: true })
        .select("name email role status statusReason statusUntil statusRef statusSource statusChangedAt")
        .sort({ statusChangedAt: -1 })
        .limit(100)
        .lean()

    return res.status(200).json(new ApiResponse(200, { users }, "Needs review list fetched"))
})

export const resolveNeedsReviewUser = asyncHandler(async (req, res) => {
    const { userId } = req.params
    const { decision, extendMinutes = 60, ip = "", reason = "" } = req.body || {}

    if (!mongoose.isValidObjectId(userId)) throw new ApiError(400, "Invalid userId")
    if (!["keep", "extend", "lift", "banIp"].includes(decision)) {
        throw new ApiError(400, "decision must be one of: keep, extend, lift, banIp")
    }

    await ConnectRedis()

    const { result, auditId } = await withAudit({
        req,
        action: "review.resolve",
        target: { type: "user", id: userId },
        reason: reason || `Review decision: ${decision}`,
        stepUp: false,
        getBefore: async () => await User.findById(userId).lean(),
        perform: async () => {
            const user = await User.findById(userId)
            if (!user) throw new ApiError(404, "User not found")

            if (decision === "extend") {
                const until = new Date(Date.now() + Number(extendMinutes) * 60 * 1000)
                user.status = "restricted"
                user.statusUntil = until
                user.statusChangedBy = req.admin._id
                user.statusChangedAt = new Date()
                await setUserBlockInRedis({ userId, status: "restricted", until, ref: user.statusRef || generateStatusRef("RST") })
            } else if (decision === "lift") {
                user.status = "active"
                user.accountStatus = "active"
                user.statusReason = ""
                user.statusUntil = null
                user.statusRef = ""
                await setUserBlockInRedis({ userId, status: "active" })
            } else if (decision === "banIp" && ip) {
                const cleanIp = String(ip).trim().replace(/^::ffff:/, "")
                const ref = generateStatusRef("BAN")
                await redisClient.hSet(
                    BANS_IPS_KEY,
                    cleanIp,
                    JSON.stringify({ reason: reason || "Banned from review queue", ref, expiresAt: null, bannedAt: new Date().toISOString() })
                )
                invalidateOpsSnapshot()
            }

            user.needsReview = false
            user.reviewedAt = new Date()
            user.reviewedBy = req.admin._id
            await user.save({ validateBeforeSave: false })
            await clearUserCache(userId)
            return user.toObject()
        },
        getAfter: async (u) => u
    })

    await invalidateAdminCacheByPrefix("admin:cache:ops:")
    return res.status(200).json(new ApiResponse(200, { user: result, auditId }, "Review resolved"))
})

export const toggleSwitchesHandler = asyncHandler(async (req, res) => {
    const {
        maintenance,
        maintenanceMessage,
        maintenanceUntil,
        razorpayEnabled,
        aiEnabled,
        uploadsEnabled,
        pausedEventIds,
        loggingMode,
        loggingDurationMinutes,
        serverLoadEnabled,
        serverLoadDurationMinutes,
        reason = ""
    } = req.body || {}

    await ConnectRedis()

    const { result, auditId } = await withAudit({
        req,
        action: "switch.toggle",
        target: { type: "switches", id: "global" },
        reason,
        stepUp: false,
        getBefore: async () => (await getOpsSnapshot(true)).switches,
        perform: async () => {
            const updates = {}
            if (typeof maintenance === "boolean") updates.maintenance = String(maintenance)
            if (typeof maintenanceMessage === "string") updates.maintenanceMessage = maintenanceMessage
            if (maintenanceUntil === null || maintenanceUntil === "") {
                updates.maintenanceUntil = ""
            } else if (maintenanceUntil !== undefined) {
                const ts = typeof maintenanceUntil === "number"
                    ? maintenanceUntil
                    : Date.parse(String(maintenanceUntil))
                if (Number.isFinite(ts) && ts > 0) {
                    updates.maintenanceUntil = String(ts)
                }
            }
            if (typeof razorpayEnabled === "boolean") updates.razorpayEnabled = String(razorpayEnabled)
            if (typeof aiEnabled === "boolean") updates.aiEnabled = String(aiEnabled)
            if (typeof uploadsEnabled === "boolean") updates.uploadsEnabled = String(uploadsEnabled)
            if (Array.isArray(pausedEventIds)) {
                updates.pausedEventIds = JSON.stringify(pausedEventIds.map(String))
            }
            if (loggingMode === "full" || loggingMode === "errors_only") {
                updates.loggingMode = loggingMode
                if (loggingMode === "errors_only") {
                    updates.loggingUntil = ""
                } else {
                    const mins = Number(loggingDurationMinutes)
                    updates.loggingUntil = Number.isFinite(mins) && mins > 0
                        ? String(Date.now() + mins * 60 * 1000)
                        : ""
                }
            }
            if (typeof serverLoadEnabled === "boolean") {
                updates.serverLoadEnabled = String(serverLoadEnabled)
                if (!serverLoadEnabled) {
                    updates.serverLoadUntil = ""
                } else {
                    const mins = Number(serverLoadDurationMinutes)
                    updates.serverLoadUntil = Number.isFinite(mins) && mins > 0
                        ? String(Date.now() + mins * 60 * 1000)
                        : ""
                }
            }

            if (Object.keys(updates).length > 0) {
                await redisClient.hSet(CONFIG_SWITCHES_KEY, updates)
            }
            invalidateOpsSnapshot()
            return (await getOpsSnapshot(true)).switches
        },
        getAfter: async (s) => s
    })

    await Promise.all([
        invalidateAdminCacheByPrefix("admin:cache:ops:"),
        invalidateAdminCacheByPrefix("admin:cache:monitor:")
    ])
    return res.status(200).json(new ApiResponse(200, { switches: result, auditId }, "System switches updated"))
})

export const getAlertsAndThresholds = asyncHandler(async (req, res) => {
    await connectLogDb()
    const snapshot = await getOpsSnapshot(true)
    const AlertLog = getAlertLogModel()
    const alerts = await AlertLog.find().sort({ timestamp: -1 }).limit(50).lean()

    return res.status(200).json(
        new ApiResponse(200, { thresholds: snapshot.alerts, alerts }, "Alerts fetched")
    )
})

export const updateAlertThresholds = asyncHandler(async (req, res) => {
    const schema = Joi.object({
        errorRatePercent: Joi.number().min(1).max(100),
        minRequests: Joi.number().integer().min(1).max(10000),
        cooldownMinutes: Joi.number().integer().min(1).max(1440),
        reason: Joi.string().trim().allow("")
    })
    const { error, value } = schema.validate(req.body)
    if (error) throw new ApiError(400, error.details[0].message)

    await ConnectRedis()
    const { reason = "", ...cfg } = value

    const { result, auditId } = await withAudit({
        req,
        action: "alerts.update",
        target: { type: "alertThresholds", id: "global" },
        reason,
        stepUp: false,
        getBefore: async () => (await getOpsSnapshot(true)).alerts,
        perform: async () => {
            const entries = {}
            for (const [k, v] of Object.entries(cfg)) {
                entries[k] = String(v)
            }
            if (Object.keys(entries).length > 0) {
                await redisClient.hSet(CONFIG_ALERTS_KEY, entries)
            }
            invalidateOpsSnapshot()
            return (await getOpsSnapshot(true)).alerts || DEFAULT_ALERT_CONFIG
        },
        getAfter: async (a) => a
    })

    await invalidateAdminCacheByPrefix("admin:cache:ops:")
    return res.status(200).json(new ApiResponse(200, { thresholds: result, auditId }, "Alert thresholds updated"))
})

export const getBillingConfigHandler = asyncHandler(async (req, res) => {
    const snapshot = await getOpsSnapshot(true)
    return res.status(200).json(
        new ApiResponse(200, snapshot.billing || DEFAULT_BILLING_CONFIG, "Billing & free team config fetched")
    )
})

const billingUpdateSchema = Joi.object({
    defaultFreeTeamLimit: Joi.number().integer().min(0).max(100000).required(),
    lowFeeCommissionPercent: Joi.number().min(0).max(50).required(),
    highFeeCommissionPercent: Joi.number().min(0).max(50).required(),
    commissionThreshold: Joi.number().min(1).max(1000000).required(),
    hallPassResendLimit: Joi.number().integer().min(1).max(100).optional(),
    reason: Joi.string().trim().allow("").optional()
})

export const updateBillingConfigHandler = asyncHandler(async (req, res) => {
    const { error, value } = billingUpdateSchema.validate(req.body || {})
    if (error) throw new ApiError(400, error.details[0].message)

    await ConnectRedis()
    const { reason = "", ...cfg } = value

    const { result, auditId } = await withAudit({
        req,
        action: "billing.config.update",
        target: { type: "billing", id: "global" },
        reason,
        stepUp: false,
        getBefore: async () => (await getOpsSnapshot(true)).billing || DEFAULT_BILLING_CONFIG,
        perform: async () => {
            const entries = {}
            for (const [k, v] of Object.entries(cfg)) {
                entries[k] = String(v)
            }
            await redisClient.hSet(CONFIG_BILLING_KEY, entries)
            invalidateOpsSnapshot()
            return (await getOpsSnapshot(true)).billing || DEFAULT_BILLING_CONFIG
        },
        getAfter: async (b) => b
    })

    await invalidateAdminCacheByPrefix("admin:cache:ops:")
    return res.status(200).json(
        new ApiResponse(200, { billing: result, auditId }, "Free team size and commission config updated")
    )
})

export const getServerLoadMonitorHandler = asyncHandler(async (_req, res) => {
    const overview = await getServerLoadOverview()
    return res.status(200).json(new ApiResponse(200, overview, "Server load overview fetched"))
})

export const clearServerLoadMonitorHandler = asyncHandler(async (req, res) => {
    const { result, auditId } = await withAudit({
        req,
        action: "ops.server_load.clear",
        target: { type: "serverLoad", id: "global" },
        reason: req.body?.reason || "Admin cleared server load counters",
        stepUp: false,
        getBefore: async () => await getServerLoadOverview(),
        perform: async () => await clearServerLoadMetrics(),
        getAfter: async () => ({ cleared: true })
    })
    return res.status(200).json(new ApiResponse(200, { ...result, auditId }, "Server load counters cleared"))
})

export default {
    getPublicSystemStatus,
    getLiveOpsDashboard,
    getRateLimitConfig,
    updateRateLimitConfig,
    addWhitelistEntry,
    removeWhitelistEntry,
    banIpAddress,
    unblockIpAddress,
    getNeedsReviewUsers,
    resolveNeedsReviewUser,
    toggleSwitchesHandler,
    getAlertsAndThresholds,
    updateAlertThresholds,
    getBillingConfigHandler,
    updateBillingConfigHandler,
    getServerLoadMonitorHandler,
    clearServerLoadMonitorHandler
}
