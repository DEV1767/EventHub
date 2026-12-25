import redisClient, { ConnectRedis } from "../config/redis.js"

export const CONFIG_RATELIMITS_KEY = "config:ratelimits"
export const CONFIG_SWITCHES_KEY = "config:switches"
export const CONFIG_ALERTS_KEY = "config:alerts"
export const CONFIG_BILLING_KEY = "config:billing"
export const WHITELIST_IPS_KEY = "whitelist:ips"
export const WHITELIST_USERS_KEY = "whitelist:users"
export const BANS_IPS_KEY = "bans:ips"

export const DEFAULT_RATE_LIMITS = {
    "auth.login": { limit: 15, windowSec: 900, keyMode: "email_ip", ipCeiling: 1000 },
    "auth.other": { limit: 15, windowSec: 900, keyMode: "user_or_ip" },
    "public.inquiry": { limit: 8, windowSec: 900, keyMode: "user_or_ip" },
    "email.bulk": { limit: 10, windowSec: 900, keyMode: "user_or_ip" },
    scanner: { limit: 600, windowSec: 300, keyMode: "user_or_ip" },
    payment: { limit: 30, windowSec: 900, keyMode: "user_or_ip" },
    register: { limit: 30, windowSec: 900, keyMode: "user_or_ip" },
    upload: { limit: 30, windowSec: 900, keyMode: "user_or_ip" },
    ai: { limit: 30, windowSec: 900, keyMode: "user_or_ip" },
    "ai.rag": { limit: 7, windowSec: 60, keyMode: "session_or_user_or_ip", ipCeiling: 600 },
    analytics: { limit: 60, windowSec: 900, keyMode: "user_or_ip" },
    otp: { limit: 3, windowSec: 900, keyMode: "email_ip", ipCeiling: 120 },
    default: { limit: 5000, windowSec: 900, keyMode: "user_or_ip" }
}

export const DEFAULT_SWITCHES = {
    maintenance: false,
    maintenanceMessage: "",
    maintenanceUntil: null,
    razorpayEnabled: true,
    aiEnabled: true,
    uploadsEnabled: true,
    pausedEventIds: [],
    loggingMode: "errors_only",
    loggingUntil: null,
    serverLoadEnabled: false,
    serverLoadUntil: null
}

export const DEFAULT_ALERT_CONFIG = {
    errorRatePercent: Number(process.env.ALERT_ERROR_RATE || 10),
    minRequests: 20,
    cooldownMinutes: 30
}

export const DEFAULT_BILLING_CONFIG = {
    defaultFreeTeamLimit: 15,
    lowFeeCommissionPercent: 4,
    highFeeCommissionPercent: 2,
    commissionThreshold: 1500,
    hallPassResendLimit: 3
}

let cachedSnapshot = null
let snapshotFetchedAt = 0
let inFlightRefresh = null

const getRefreshIntervalMs = () => {
    const sec = Number(process.env.CONFIG_REFRESH_SECONDS)
    return (Number.isFinite(sec) && sec > 0 ? sec : 300) * 1000
}

export const getReliableClientIp = (req) => {
    // On Vercel, x-vercel-forwarded-for is set at the edge and cannot be spoofed by clients.
    const vercelIp = req.headers?.["x-vercel-forwarded-for"]
    if (typeof vercelIp === "string" && vercelIp.trim()) {
        return vercelIp.split(",")[0].trim().replace(/^::ffff:/, "")
    }
    if (process.env.TRUST_EDGE_IP === "true") {
        const edgeIp = req.headers?.["cf-connecting-ip"] || req.headers?.["true-client-ip"]
        if (typeof edgeIp === "string" && edgeIp.trim()) {
            return edgeIp.split(",")[0].trim().replace(/^::ffff:/, "")
        }
    }
    const raw =
        req.ip ||
        req.headers?.["x-forwarded-for"]?.split(",")[0]?.trim() ||
        req.socket?.remoteAddress ||
        ""
    return String(raw).replace(/^::ffff:/, "").trim()
}

export const invalidateOpsSnapshot = () => {
    snapshotFetchedAt = 0
}

const buildFallbackSnapshot = () => ({
    rateLimits: { ...DEFAULT_RATE_LIMITS },
    switches: { ...DEFAULT_SWITCHES },
    alerts: { ...DEFAULT_ALERT_CONFIG },
    billing: { ...DEFAULT_BILLING_CONFIG },
    whitelistIps: new Set(),
    whitelistUsers: new Set(),
    bans: new Map(),
    fetchedAt: Date.now()
})

export const getOpsSnapshot = async (forceRefresh = false) => {
    const now = Date.now()
    const isFresh = cachedSnapshot && now - snapshotFetchedAt < getRefreshIntervalMs()

    if (!forceRefresh && isFresh) {
        return cachedSnapshot
    }

    // Stale-while-revalidate: serve cached snapshot immediately and refresh in background
    if (!forceRefresh && cachedSnapshot) {
        if (!inFlightRefresh) {
            inFlightRefresh = refreshOpsSnapshotFromRedis().finally(() => {
                inFlightRefresh = null
            })
        }
        return cachedSnapshot
    }

    if (!inFlightRefresh) {
        inFlightRefresh = refreshOpsSnapshotFromRedis().finally(() => {
            inFlightRefresh = null
        })
    }
    return inFlightRefresh
}

const refreshOpsSnapshotFromRedis = async () => {
    const now = Date.now()
    try {
        await ConnectRedis()
        if (!redisClient.isOpen) {
            return cachedSnapshot || buildFallbackSnapshot()
        }

        const results = await redisClient
            .multi()
            .hGetAll(CONFIG_RATELIMITS_KEY)
            .hGetAll(CONFIG_SWITCHES_KEY)
            .sMembers(WHITELIST_IPS_KEY)
            .sMembers(WHITELIST_USERS_KEY)
            .hGetAll(BANS_IPS_KEY)
            .hGetAll(CONFIG_ALERTS_KEY)
            .hGetAll(CONFIG_BILLING_KEY)
            .exec()

        const rawRateLimits = results?.[0] || {}
        const rawSwitches = results?.[1] || {}
        const rawWhitelistIps = Array.isArray(results?.[2]) ? results[2] : []
        const rawWhitelistUsers = Array.isArray(results?.[3]) ? results[3] : []
        const rawBans = results?.[4] || {}
        const rawAlerts = results?.[5] || {}
        const rawBilling = results?.[6] || {}

        const rateLimits = { ...DEFAULT_RATE_LIMITS }
        for (const [k, v] of Object.entries(rawRateLimits)) {
            try {
                rateLimits[k] = { ...(rateLimits[k] || {}), ...JSON.parse(v) }
            } catch {
                // ignore malformed entry
            }
        }

        let pausedEventIds = []
        if (rawSwitches.pausedEventIds) {
            try {
                const parsed = JSON.parse(rawSwitches.pausedEventIds)
                if (Array.isArray(parsed)) pausedEventIds = parsed.map(String)
            } catch {
                pausedEventIds = []
            }
        }

        const rawUntil = rawSwitches.loggingUntil ? Number(rawSwitches.loggingUntil) : null
        const validUntil = Number.isFinite(rawUntil) && rawUntil > 0 ? rawUntil : null
        const activeFullLogging =
            rawSwitches.loggingMode === "full" && (!validUntil || validUntil > now)

        const rawLoadUntil = rawSwitches.serverLoadUntil ? Number(rawSwitches.serverLoadUntil) : null
        const validLoadUntil = Number.isFinite(rawLoadUntil) && rawLoadUntil > 0 ? rawLoadUntil : null
        const activeServerLoad =
            rawSwitches.serverLoadEnabled === "true" && (!validLoadUntil || validLoadUntil > now)

        const rawMaintUntil = rawSwitches.maintenanceUntil ? Number(rawSwitches.maintenanceUntil) : null
        const validMaintUntil = Number.isFinite(rawMaintUntil) && rawMaintUntil > 0 ? rawMaintUntil : null

        const switches = {
            maintenance: rawSwitches.maintenance === "true",
            maintenanceMessage: rawSwitches.maintenanceMessage || "",
            maintenanceUntil: validMaintUntil,
            razorpayEnabled: rawSwitches.razorpayEnabled !== "false",
            aiEnabled: rawSwitches.aiEnabled !== "false",
            uploadsEnabled: rawSwitches.uploadsEnabled !== "false",
            pausedEventIds,
            loggingMode: activeFullLogging ? "full" : "errors_only",
            loggingUntil: activeFullLogging ? validUntil : null,
            serverLoadEnabled: activeServerLoad,
            serverLoadUntil: activeServerLoad ? validLoadUntil : null
        }

        const bans = new Map()
        for (const [ip, rawBan] of Object.entries(rawBans)) {
            try {
                const parsed = JSON.parse(rawBan)
                if (!parsed.expiresAt || new Date(parsed.expiresAt).getTime() > now) {
                    bans.set(ip, parsed)
                }
            } catch {
                // ignore
            }
        }

        const alerts = {
            errorRatePercent: Number(rawAlerts.errorRatePercent) || DEFAULT_ALERT_CONFIG.errorRatePercent,
            minRequests: Number(rawAlerts.minRequests) || DEFAULT_ALERT_CONFIG.minRequests,
            cooldownMinutes: Number(rawAlerts.cooldownMinutes) || DEFAULT_ALERT_CONFIG.cooldownMinutes
        }

        const parseNum = (val, fallback, minVal = 0) => {
            const n = Number(val)
            return Number.isFinite(n) && n >= minVal ? n : fallback
        }

        const billing = {
            defaultFreeTeamLimit: Math.floor(
                parseNum(rawBilling.defaultFreeTeamLimit, DEFAULT_BILLING_CONFIG.defaultFreeTeamLimit, 0)
            ),
            lowFeeCommissionPercent: parseNum(
                rawBilling.lowFeeCommissionPercent,
                DEFAULT_BILLING_CONFIG.lowFeeCommissionPercent,
                0
            ),
            highFeeCommissionPercent: parseNum(
                rawBilling.highFeeCommissionPercent,
                DEFAULT_BILLING_CONFIG.highFeeCommissionPercent,
                0
            ),
            commissionThreshold: parseNum(
                rawBilling.commissionThreshold,
                DEFAULT_BILLING_CONFIG.commissionThreshold,
                1
            ),
            hallPassResendLimit: Math.floor(
                parseNum(
                    rawBilling.hallPassResendLimit,
                    DEFAULT_BILLING_CONFIG.hallPassResendLimit,
                    1
                )
            )
        }

        cachedSnapshot = {
            rateLimits,
            switches,
            alerts,
            billing,
            whitelistIps: new Set(rawWhitelistIps.map((s) => String(s).trim())),
            whitelistUsers: new Set(rawWhitelistUsers.map((s) => String(s).trim())),
            bans,
            fetchedAt: now
        }
        snapshotFetchedAt = now
        return cachedSnapshot
    } catch (err) {
        console.error("[opsConfig] Failed to refresh Redis snapshot:", err?.message)
        return cachedSnapshot || buildFallbackSnapshot()
    }
}

export const getEffectiveLoggingState = () => {
    const switches = cachedSnapshot?.switches || DEFAULT_SWITCHES
    const now = Date.now()
    const until = switches.loggingUntil ? Number(switches.loggingUntil) : null
    const isFull = switches.loggingMode === "full" && (!until || until > now)
    return {
        mode: isFull ? "full" : "errors_only",
        loggingUntil: isFull ? until : null
    }
}

export const getEffectiveServerLoadState = () => {
    const switches = cachedSnapshot?.switches || DEFAULT_SWITCHES
    const now = Date.now()
    const until = switches.serverLoadUntil ? Number(switches.serverLoadUntil) : null
    const enabled = Boolean(switches.serverLoadEnabled) && (!until || until > now)
    return {
        enabled,
        until: enabled ? until : null
    }
}

export default {
    CONFIG_RATELIMITS_KEY,
    CONFIG_SWITCHES_KEY,
    CONFIG_ALERTS_KEY,
    CONFIG_BILLING_KEY,
    WHITELIST_IPS_KEY,
    WHITELIST_USERS_KEY,
    BANS_IPS_KEY,
    DEFAULT_RATE_LIMITS,
    DEFAULT_SWITCHES,
    DEFAULT_ALERT_CONFIG,
    DEFAULT_BILLING_CONFIG,
    getReliableClientIp,
    invalidateOpsSnapshot,
    getOpsSnapshot,
    getEffectiveLoggingState,
    getEffectiveServerLoadState
}
