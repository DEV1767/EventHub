import { ApiError } from "../utils/apiHandler.js"
import { getOpsSnapshot, getReliableClientIp } from "../services/opsConfig.service.js"

const BYPASS_BAN_PREFIXES = ["/api/v1/admin", "/api/v1/webhooks", "/api/v1/public/status"]

const PAYMENT_VERIFY_PATHS = [
    "/verify-payment",
    "/verify-final-payment",
    "/verify-razorpay"
]

const isBypassPath = (pathStr) => {
    if (pathStr === "/" || pathStr === "/favicon.ico" || pathStr === "/health" || pathStr === "/healthz") return true
    return BYPASS_BAN_PREFIXES.some((prefix) => pathStr.startsWith(prefix))
}

const isPaymentVerifyPath = (pathStr) => {
    return PAYMENT_VERIFY_PATHS.some((suffix) => pathStr.includes(suffix))
}

export const banCheckMiddleware = async (req, res, next) => {
    const pathStr = req.path || req.originalUrl || "/"
    if (isBypassPath(pathStr)) {
        return next()
    }

    try {
        const snapshot = await getOpsSnapshot()
        const ip = getReliableClientIp(req)
        const ban = snapshot.bans.get(ip)
        if (ban) {
            return next(
                new ApiError(
                    403,
                    `Access from this network has been blocked. Reference: ${ban.ref || "BAN"}`,
                    [],
                    "",
                    { code: "IP_BLOCKED", ref: ban.ref || "" }
                )
            )
        }
    } catch {
        // Fail open if snapshot unavailable
    }

    return next()
}

export const maintenanceGuard = async (req, res, next) => {
    const pathStr = req.path || req.originalUrl || "/"
    if (isBypassPath(pathStr) || isPaymentVerifyPath(pathStr)) {
        return next()
    }

    try {
        const snapshot = await getOpsSnapshot()
        if (snapshot.switches.maintenance) {
            return res.status(503).json({
                success: false,
                statusCode: 503,
                code: "MAINTENANCE",
                requestId: req.requestId || res.locals.requestId || null,
                message: snapshot.switches.maintenanceMessage || "Platform is temporarily in maintenance mode. Please try again shortly."
            })
        }
    } catch {
        // Fail open
    }

    return next()
}

export const checkEventRegistrationSwitch = async (req, res, next) => {
    try {
        const snapshot = await getOpsSnapshot()
        const eventId = String(req.params?.eventId || req.body?.eventId || "")
        if (eventId && snapshot.switches.pausedEventIds.includes(eventId)) {
            return res.status(503).json({
                success: false,
                statusCode: 503,
                code: "REGISTRATION_PAUSED",
                requestId: req.requestId || res.locals.requestId || null,
                message: "Registration for this event is temporarily paused by administrators."
            })
        }
    } catch {
        // Fail open
    }
    return next()
}

export const checkUploadSwitch = async (req, res, next) => {
    try {
        const snapshot = await getOpsSnapshot()
        if (snapshot.switches.uploadsEnabled === false) {
            return res.status(503).json({
                success: false,
                statusCode: 503,
                code: "UPLOADS_DISABLED",
                requestId: req.requestId || res.locals.requestId || null,
                message: "File uploads are temporarily disabled by administrators."
            })
        }
    } catch {
        // Fail open
    }
    return next()
}

export const checkAiSwitch = async (req, res, next) => {
    try {
        const snapshot = await getOpsSnapshot()
        if (snapshot.switches.aiEnabled === false) {
            return res.status(503).json({
                success: false,
                statusCode: 503,
                code: "AI_DISABLED",
                requestId: req.requestId || res.locals.requestId || null,
                message: "AI assistant is temporarily disabled by administrators."
            })
        }
    } catch {
        // Fail open
    }
    return next()
}

export default {
    banCheckMiddleware,
    maintenanceGuard,
    checkEventRegistrationSwitch,
    checkUploadSwitch,
    checkAiSwitch
}
