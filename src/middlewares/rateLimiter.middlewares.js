import jwt from "jsonwebtoken"
import redisClient, { ConnectRedis } from "../config/redis.js"
import { ApiError } from "../utils/apiHandler.js"
import { getOpsSnapshot, getReliableClientIp } from "../services/opsConfig.service.js"
import User from "../models/user.models.js"
import Coordinator from "../models/coordinator.models.js"
import { generateStatusRef, setUserBlockInRedis, clearUserCache } from "../services/adminManagement.service.js"
import { recordAuthOrSystemAudit } from "../services/audit.service.js"
import { extractRoutePattern } from "../utils/logSanitizer.js"

const getRetentionSeconds = () => (Number(process.env.LOG_RETENTION_DAYS) || 3) * 86400

const getUtcDayKey = () => {
    const d = new Date()
    return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`
}

const recordRateLimitHit = async ({ userId, ip, route }) => {
    try {
        if (!redisClient.isOpen) return
        const day = getUtcDayKey()
        const ttl = getRetentionSeconds()
        const multi = redisClient.multi()
        if (userId) {
            const uKey = `rl:hits:users:${day}`
            multi.zIncrBy(uKey, 1, String(userId))
            multi.expire(uKey, ttl)
        }
        if (ip) {
            const ipKey = `rl:hits:ips:${day}`
            multi.zIncrBy(ipKey, 1, ip)
            multi.expire(ipKey, ttl)
        }
        if (route) {
            const rKey = `rl:hits:routes:${day}`
            multi.zIncrBy(rKey, 1, route)
            multi.expire(rKey, ttl)
        }
        await multi.exec()
    } catch {
        // ignore telemetry errors
    }
}

const handleAutoFlagOn429 = async ({ req, userId, snapshot }) => {
    if (!userId || !redisClient.isOpen) return

    const hitLimit = Number(process.env.AUTO_FLAG_HITS || 20)
    const windowSec = (Number(process.env.AUTO_FLAG_WINDOW_MIN || 10)) * 60
    const restrictMin = Number(process.env.AUTO_RESTRICT_MINUTES || 30)

    const counterKey = `rl:autoflag:user:${userId}`
    const hits = await redisClient.incr(counterKey)
    if (hits === 1) {
        await redisClient.expire(counterKey, windowSec)
    }

    if (hits <= hitLimit) return

    const user = await User.findById(userId)
    if (!user) return

    // Never auto-restrict Organiser or Admin
    if (["organiser", "admin"].includes(user.role)) {
        return
    }

    const isCoordinator = await Coordinator.exists({ userId: user._id, invitationStatus: "accepted" })
    const isWhitelisted = snapshot.whitelistUsers.has(String(user._id))

    if (isCoordinator || isWhitelisted) {
        if (!user.needsReview) {
            user.needsReview = true
            await user.save({ validateBeforeSave: false })
            await clearUserCache(user._id)
            await recordAuthOrSystemAudit({
                req,
                actorType: "system",
                action: "review.resolve",
                target: { type: "user", id: String(user._id) },
                reason: `Auto-flagged for review after ${hits} rate-limit hits (exempt from auto-restrict)`,
                status: "done"
            })
        }
        return
    }

    if (user.status === "restricted" && user.needsReview) {
        return
    }

    const until = new Date(Date.now() + restrictMin * 60 * 1000)
    const ref = generateStatusRef("AUTO")
    const reason = `Auto-restricted for ${restrictMin}m after exceeding ${hitLimit} rate-limit hits in ${Math.round(windowSec / 60)}m`

    await setUserBlockInRedis({
        userId: String(user._id),
        status: "restricted",
        until,
        ref
    })

    user.status = "restricted"
    user.statusReason = reason
    user.statusUntil = until
    user.statusSource = "auto"
    user.statusChangedAt = new Date()
    user.statusRef = ref
    user.needsReview = true
    await user.save({ validateBeforeSave: false })
    await clearUserCache(user._id)

    await recordAuthOrSystemAudit({
        req,
        actorType: "system",
        action: "user.restrict",
        target: { type: "user", id: String(user._id) },
        reason,
        status: "done"
    })
}

const incrWindow = async (key, windowSec) => {
    try {
        const res = await redisClient.multi().incr(key).expire(key, windowSec, "NX").exec()
        return Number(res?.[0] ?? 1)
    } catch {
        const count = await redisClient.incr(key)
        if (count === 1) {
            await redisClient.expire(key, windowSec)
        }
        return count
    }
}

const checkInMemoryRateLimit = ({ limiterName, subjectKey, bucket, limit, windowSec, res }) => {
    const store = (globalThis.__ehMemoryRateLimitStore ||= new Map())
    if (store.size > 10000) {
        const firstKey = store.keys().next().value
        if (firstKey) store.delete(firstKey)
    }
    const memKey = `rl:${limiterName}:${subjectKey}:${bucket}`
    const now = Date.now()
    const entry = store.get(memKey) || { count: 0, expiresAt: now + windowSec * 1000 }
    if (now > entry.expiresAt) {
        entry.count = 0
        entry.expiresAt = now + windowSec * 1000
    }
    entry.count += 1
    store.set(memKey, entry)
    res.setHeader("RateLimit-Limit", String(limit))
    res.setHeader("RateLimit-Remaining", String(Math.max(0, limit - entry.count)))
    return entry.count
}

/**
 * Cryptographically verifies the access token (cookie or Bearer) for rate-limit
 * identity bucketing without querying MongoDB or bypassing verifyJWT.
 * Returns "" for missing, malformed, expired, invalid, or non-access tokens.
 */
export const extractVerifiedUserIdForRateLimit = (req) => {
    if (req.user?._id) {
        return String(req.user._id)
    }
    const secret = process.env.ACCESS_TOKEN_SECRET
    if (!secret) return ""

    const authHeader = typeof req.header === "function"
        ? req.header("Authorization")
        : (req.headers?.authorization || req.headers?.Authorization)
    const bearerToken = typeof authHeader === "string" && authHeader.startsWith("Bearer ")
        ? authHeader.slice(7).trim()
        : ""
    const token = req.cookies?.accessToken || req.cookies?.token || bearerToken

    if (!token || token === "undefined" || token === "null") {
        return ""
    }

    try {
        const decoded = jwt.verify(token, secret, { algorithms: ["HS256"] })
        if (!decoded?._id || !decoded?.role) {
            return ""
        }
        return String(decoded._id)
    } catch {
        return ""
    }
}

export const createDynamicRateLimiter = (limiterName, { message = "Too many requests. Please slow down.", skip } = {}) => {
    return async (req, res, next) => {
        if (req.method === "OPTIONS") return next()
        if (typeof skip === "function" && skip(req)) return next()

        try {
            const snapshot = await getOpsSnapshot()
            const cfg = snapshot.rateLimits[limiterName] || snapshot.rateLimits.default
            const limit = Number(cfg.limit) || 100
            const windowSec = Number(cfg.windowSec) || 900

            const ip = getReliableClientIp(req) || "unknown"
            const userId = extractVerifiedUserIdForRateLimit(req)

            if (snapshot.whitelistIps.has(ip) || (userId && snapshot.whitelistUsers.has(userId))) {
                return next()
            }

            const bucket = Math.floor(Date.now() / (windowSec * 1000))

            // Keep the high-ceiling default API limiter in RAM to save Upstash commands.
            // All sensitive routes (auth, otp, register, payment, upload, ai, analytics, scanner) still use Redis.
            if (limiterName === "default") {
                const memSubject = userId ? `user:${userId}` : `ip:${ip}`
                const count = checkInMemoryRateLimit({
                    limiterName,
                    subjectKey: memSubject,
                    bucket,
                    limit,
                    windowSec,
                    res
                })
                if (count > limit) {
                    return next(new ApiError(429, message))
                }
                return next()
            }

            await ConnectRedis()

            if (!redisClient.isOpen) {
                const rawEmail =
                    cfg.keyMode === "email_ip" && typeof req.body?.email === "string"
                        ? req.body.email.trim().toLowerCase()
                        : ""
                const fallbackSubject =
                    cfg.keyMode === "email_ip"
                        ? rawEmail ? `email:${rawEmail}:${ip}` : `noemail:${ip}`
                        : userId ? `user:${userId}` : `ip:${ip}`
                const count = checkInMemoryRateLimit({
                    limiterName,
                    subjectKey: fallbackSubject,
                    bucket,
                    limit,
                    windowSec,
                    res
                })
                if (count > limit) {
                    return next(new ApiError(429, message))
                }
                return next()
            }

            if (cfg.keyMode === "email_ip") {
                const rawEmail = typeof req.body?.email === "string" ? req.body.email.trim().toLowerCase() : ""
                const ipCeiling = Number(cfg.ipCeiling) || 1000

                const ipKey = `rl:${limiterName}:ip:${ip}:${bucket}`
                const ipCount = await incrWindow(ipKey, windowSec)
                if (ipCount > ipCeiling) {
                    await recordRateLimitHit({ userId, ip, route: extractRoutePattern(req) })
                    return next(new ApiError(429, message))
                }

                const emailKey = rawEmail
                    ? `rl:${limiterName}:email:${rawEmail}:${ip}:${bucket}`
                    : `rl:${limiterName}:noemail:${ip}:${bucket}`
                const emailCount = await incrWindow(emailKey, windowSec)
                res.setHeader("RateLimit-Limit", String(limit))
                res.setHeader("RateLimit-Remaining", String(Math.max(0, limit - emailCount)))
                if (emailCount > limit) {
                    await recordRateLimitHit({ userId, ip, route: extractRoutePattern(req) })
                    return next(new ApiError(429, message))
                }
                return next()
            }

            if (cfg.keyMode === "session_or_user_or_ip") {
                const rawSession = String(req.body?.threadId || req.header?.("x-rag-session") || "").trim()
                const cleanSession = /^[a-zA-Z0-9_-]{6,64}$/.test(rawSession) ? rawSession : ""
                const ipCeiling = Number(cfg.ipCeiling) || 600

                const ipKey = `rl:${limiterName}:ip_pool:${ip}:${bucket}`
                const ipCount = await incrWindow(ipKey, windowSec)
                if (ipCount > ipCeiling) {
                    await recordRateLimitHit({ userId, ip, route: extractRoutePattern(req) })
                    return next(new ApiError(429, message))
                }

                const actorKey = userId
                    ? `user:${userId}`
                    : cleanSession
                      ? `sess:${cleanSession}`
                      : `ip:${ip}`
                const actorRlKey = `rl:${limiterName}:${actorKey}:${bucket}`
                const actorCount = await incrWindow(actorRlKey, windowSec)
                res.setHeader("RateLimit-Limit", String(limit))
                res.setHeader("RateLimit-Remaining", String(Math.max(0, limit - actorCount)))
                if (actorCount > limit) {
                    await recordRateLimitHit({ userId, ip, route: extractRoutePattern(req) })
                    if (userId) {
                        await handleAutoFlagOn429({ req, userId, snapshot })
                    }
                    return next(new ApiError(429, message))
                }
                return next()
            }

            const keyPrefix = limiterName === "default" ? "api" : limiterName
            const subjectKey = userId ? `user:${userId}` : `ip:${ip}`
            const rlKey = `rl:${keyPrefix}:${subjectKey}:${bucket}`
            const count = await incrWindow(rlKey, windowSec)

            res.setHeader("RateLimit-Limit", String(limit))
            res.setHeader("RateLimit-Remaining", String(Math.max(0, limit - count)))

            if (count > limit) {
                await recordRateLimitHit({ userId, ip, route: extractRoutePattern(req) })
                if (userId) {
                    await handleAutoFlagOn429({ req, userId, snapshot })
                }
                return next(new ApiError(429, message))
            }

            return next()
        } catch (err) {
            console.error(`[rateLimiter:${limiterName}] Redis error (failing open):`, err?.message)
            return next()
        }
    }
}

export const apiRateLimiter = createDynamicRateLimiter("default", {
    skip: (req) => req.method === "OPTIONS" || (req.originalUrl || "").startsWith("/api/v1/admin"),
    message: "Too many API requests from this network. Please slow down and try again shortly."
})

export const loginRateLimiter = createDynamicRateLimiter("auth.login", {
    message: "Too many login attempts. Please try again after 15 minutes."
})

export const authRateLimiter = createDynamicRateLimiter("auth.other", {
    message: "Too many authentication requests. Please try again after 15 minutes."
})

export const otpSendRateLimiter = createDynamicRateLimiter("otp", {
    message: "Too many OTP requests. Maximum 3 OTP emails allowed every 15 minutes."
})

export const uploadRateLimiter = createDynamicRateLimiter("upload", {
    message: "Upload limit reached. Please try again later."
})

export const ragChatRateLimiter = createDynamicRateLimiter("ai.rag", {
    message: "Too many questions right now. Please wait a minute before asking again."
})

export const aiOpsRateLimiter = createDynamicRateLimiter("ai", {
    message: "AI operations rate limit reached. Please wait 15 minutes before sending more queries."
})

export const analyticsRateLimiter = createDynamicRateLimiter("analytics", {
    message: "Analytics rate limit reached. Please try again after 15 minutes."
})

export const registerRateLimiter = createDynamicRateLimiter("register", {
    message: "Too many registration attempts. Please slow down and try again shortly."
})

export const paymentRateLimiter = createDynamicRateLimiter("payment", {
    message: "Too many payment attempts. Please try again shortly."
})

export const inquiryRateLimiter = createDynamicRateLimiter("public.inquiry", {
    message: "Too many inquiry or call booking submissions. Please wait 15 minutes before trying again."
})

export const bulkEmailRateLimiter = createDynamicRateLimiter("email.bulk", {
    message: "Too many bulk email requests. Please wait 15 minutes before sending again."
})

export const scannerRateLimiter = createDynamicRateLimiter("scanner", {
    message: "Too many check-in or meal scan requests in a short window. Please slow down slightly."
})

export default {
    createDynamicRateLimiter,
    apiRateLimiter,
    loginRateLimiter,
    authRateLimiter,
    otpSendRateLimiter,
    uploadRateLimiter,
    ragChatRateLimiter,
    aiOpsRateLimiter,
    analyticsRateLimiter,
    registerRateLimiter,
    paymentRateLimiter,
    inquiryRateLimiter,
    bulkEmailRateLimiter,
    scannerRateLimiter
}
