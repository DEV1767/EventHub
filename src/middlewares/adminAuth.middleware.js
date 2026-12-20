import cors from "cors"
import adminRedisClient, { ConnectAdminRedis } from "../config/adminRedis.js"
import Admin from "../models/admin.model.js"
import { ApiError } from "../utils/apiHandler.js"
import { extractClientIp } from "../utils/logSanitizer.js"
import { getActionDefinition } from "../admin/actions.js"
import {
    getAndTouchAdminSession,
    verifyAdminSessionToken,
    verifyCsrfToken
} from "../services/adminSession.service.js"
import { consumeStepUpToken } from "../services/stepUp.service.js"

export const ADMIN_SESSION_COOKIE = "admin_session"

const getAdminAllowedOrigins = () => {
    const rawList = [
        process.env.CLIENT_ORIGIN || "",
        process.env.ADMIN_DASHBOARD_URL || ""
    ]
        .join(",")
        .split(",")
        .map((o) => o.trim().replace(/\/$/, ""))
        .filter((o) => o && o !== "*")

    const defaults = [
        "https://eventhubadmin.vercel.app",
        ...(process.env.NODE_ENV !== "production"
            ? [
                  "http://localhost:5173",
                  "http://127.0.0.1:5173",
                  "http://localhost:5174",
                  "http://127.0.0.1:5174",
                  (process.env.FRONTEND_URL || "").trim().replace(/\/$/, "")
              ]
            : [])
    ].filter(Boolean)

    return Array.from(new Set([...rawList, ...defaults]))
}

export const adminCors = cors({
    origin: (origin, callback) => {
        if (!origin) return callback(null, true)
        const cleanOrigin = origin.replace(/\/$/, "")
        const allowed = getAdminAllowedOrigins()
        const isLocalDev = process.env.NODE_ENV !== "production" && /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(cleanOrigin)
        if (allowed.includes(cleanOrigin) || isLocalDev) {
            return callback(null, true)
        }
        return callback(null, false)
    },
    credentials: true,
    methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization", "X-CSRF-Token", "X-StepUp-Token"],
    optionsSuccessStatus: 204
})

export const adminNoStore = (req, res, next) => {
    res.setHeader("Cache-Control", "no-store")
    res.setHeader("Pragma", "no-cache")
    next()
}

export const adminIpAllowlist = (req, res, next) => {
    const raw = (process.env.ADMIN_IP_ALLOWLIST || "").trim()
    if (!raw) return next()

    const allowlist = raw
        .split(",")
        .map((ip) => ip.trim().replace(/^::ffff:/, ""))
        .filter(Boolean)

    if (allowlist.length === 0) return next()

    const clientIp = extractClientIp(req)
    if (!allowlist.includes(clientIp)) {
        res.locals.errorMessage = "Admin access denied from this IP"
        return next(new ApiError(403, "Access denied"))
    }
    return next()
}

const createRedisFixedWindowLimiter = ({ prefix, maxRequests, windowSeconds, getKey, message }) => {
    return async (req, res, next) => {
        try {
            await ConnectAdminRedis()
            const identifier = getKey(req)
            const bucket = Math.floor(Date.now() / (windowSeconds * 1000))
            const key = `${prefix}:${identifier}:${bucket}`

            const count = await adminRedisClient.incr(key)
            if (count === 1) {
                await adminRedisClient.expire(key, windowSeconds + 5)
            }

            res.setHeader("RateLimit-Limit", String(maxRequests))
            res.setHeader("RateLimit-Remaining", String(Math.max(0, maxRequests - count)))

            if (count > maxRequests) {
                res.locals.errorMessage = message
                return next(new ApiError(429, message))
            }
            return next()
        } catch (err) {
            return next(new ApiError(503, "Admin rate-limit store unavailable"))
        }
    }
}

export const adminLoginRateLimiter = createRedisFixedWindowLimiter({
    prefix: "admin:rl:login",
    maxRequests: 20,
    windowSeconds: 60,
    getKey: (req) => extractClientIp(req) || "unknown",
    message: "Too many admin login attempts from this IP. Please try again in a minute."
})

export const adminSessionRateLimiter = createRedisFixedWindowLimiter({
    prefix: "admin:rl:sess",
    maxRequests: 60,
    windowSeconds: 60,
    getKey: (req) => req.adminSessionId || extractClientIp(req) || "unknown",
    message: "Admin session rate limit exceeded (60 requests/min). Please slow down."
})

export const adminAuth = async (req, res, next) => {
    try {
        const authHeader = req.header("Authorization")
        const bearerToken = authHeader?.startsWith("Bearer ") ? authHeader.slice(7).trim() : ""
        const cookieToken = req.cookies?.[ADMIN_SESSION_COOKIE]
        const token =
            (cookieToken && cookieToken !== "undefined" && cookieToken !== "null" ? cookieToken : "") ||
            bearerToken
        if (!token) {
            throw new ApiError(401, "Admin authentication required")
        }

        let decoded
        try {
            decoded = verifyAdminSessionToken(token)
        } catch {
            throw new ApiError(401, "Invalid or expired admin session")
        }

        const session = await getAndTouchAdminSession(decoded.sid)
        if (!session || session.adminId !== decoded.sub) {
            throw new ApiError(401, "Admin session expired or terminated")
        }

        const admin = await Admin.findById(session.adminId).select("-passwordHash").lean()
        if (!admin || !admin.isActive) {
            throw new ApiError(401, "Admin account is inactive or unavailable")
        }

        // Enforce X-CSRF-Token on all non-GET/HEAD/OPTIONS requests
        const method = (req.method || "GET").toUpperCase()
        if (!["GET", "HEAD", "OPTIONS"].includes(method)) {
            const csrfHeader = req.header("x-csrf-token")
            if (!verifyCsrfToken(session.csrfToken, csrfHeader)) {
                throw new ApiError(403, "Invalid or missing CSRF token")
            }
        }

        req.admin = admin
        req.adminSessionId = session.sessionId
        req.adminSession = session
        return next()
    } catch (err) {
        if (err instanceof ApiError) return next(err)
        return next(new ApiError(401, "Admin authentication failed"))
    }
}

export const requireStepUp = (actionKey, getTarget) => {
    return async (req, res, next) => {
        try {
            const actionDef = getActionDefinition(actionKey)
            if (!actionDef) {
                res.locals.errorMessage = `Unknown admin action: ${actionKey}`
                return res.status(403).json({
                    success: false,
                    statusCode: 403,
                    code: "UNKNOWN_ACTION",
                    requestId: req.requestId || res.locals.requestId || null,
                    message: "Unknown admin action rejected"
                })
            }

            if (!actionDef.requiresOtp) {
                return next()
            }

            const target = typeof getTarget === "function" ? await getTarget(req) : getTarget || {}
            const summary = actionDef.describe(target)
            const token = req.header("x-stepup-token")

            const check = await consumeStepUpToken({
                token,
                adminId: req.admin?._id,
                sessionId: req.adminSessionId || "",
                action: actionDef.key,
                target
            })

            if (!check.ok) {
                res.locals.errorMessage = `STEPUP_REQUIRED: ${check.reason}`
                return res.status(403).json({
                    success: false,
                    statusCode: 403,
                    code: "STEPUP_REQUIRED",
                    action: actionDef.key,
                    target,
                    summary,
                    requestId: req.requestId || res.locals.requestId || null,
                    message: check.reason || "Step-up OTP verification required"
                })
            }

            req.stepUpVerified = true
            req.stepUpAction = actionDef.key
            req.stepUpTarget = target
            return next()
        } catch (err) {
            return next(new ApiError(403, err?.message || "Step-up verification failed"))
        }
    }
}

export default {
    ADMIN_SESSION_COOKIE,
    adminCors,
    adminNoStore,
    adminIpAllowlist,
    adminLoginRateLimiter,
    adminSessionRateLimiter,
    adminAuth,
    requireStepUp
}
