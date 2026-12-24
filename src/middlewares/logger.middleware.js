import crypto from "crypto"
import { isNoisyAuthLog, pushRequestLogToBuffer, shouldIgnoreRoute } from "../services/logBuffer.service.js"
import { computeErrorFingerprint, classifyError } from "../utils/errorClassifier.js"
import {
    extractClientIp,
    extractEventId,
    extractRoutePattern,
    maskSensitiveText
} from "../utils/logSanitizer.js"
import { createInitialTimings } from "../utils/requestContext.js"
import { getEffectiveLoggingState } from "../services/opsConfig.service.js"
import INSTANCE_NAME from "../utils/serverIdentity.js"
import {
    incrementActiveRequests,
    decrementActiveRequests,
    recordServerRequestMetric
} from "../services/serverLoad.service.js"

export const requestLogger = (req, res, next) => {
    const method = (req.method || "").toUpperCase()
    const rawPath = (req.originalUrl || req.url || req.path || "/").split("?")[0]
    if (method === "OPTIONS" || method === "HEAD" || rawPath === "/favicon.ico") {
        return next()
    }

    const startTime = performance.now()
    let activeCounted = false
    let closedHandled = false
    if (rawPath !== "/health" && rawPath !== "/healthz") {
        incrementActiveRequests()
        activeCounted = true
    }

    const releaseActive = () => {
        if (activeCounted && !closedHandled) {
            closedHandled = true
            decrementActiveRequests()
        }
    }

    res.on("close", releaseActive)

    res.on("finish", () => {
        try {
            releaseActive()
            const routePattern = extractRoutePattern(req)
            const status = res.statusCode || 200
            const durationMs = Math.max(0, Number((performance.now() - startTime).toFixed(2)))

            if (rawPath !== "/health" && rawPath !== "/healthz") {
                recordServerRequestMetric({ status, durationMs })
            }

            if (shouldIgnoreRoute(rawPath, routePattern)) {
                return
            }

            const isError = status >= 400
            const rawMessage = isError ? res.locals.errorMessage || `HTTP ${status}` : ""
            if (isNoisyAuthLog({ status, route: routePattern, errorMessage: rawMessage })) {
                return
            }

            const { mode: loggingMode } = getEffectiveLoggingState()
            if (loggingMode !== "full" && !isError) {
                return
            }

            const requestId = req.requestId || res.locals.requestId || crypto.randomUUID()
            const timings = req._timings || createInitialTimings()

            let errorMessage = ""
            let stack = ""
            let errorFingerprint = ""
            let errorCategory = null

            if (isError) {
                const rawStack = res.locals.errorStack || ""
                errorMessage = maskSensitiveText(rawMessage, 500)
                stack = rawStack ? maskSensitiveText(rawStack, 4000) : ""
                errorFingerprint = computeErrorFingerprint({
                    message: rawMessage,
                    stack: rawStack
                }).fingerprint
                errorCategory = classifyError({
                    statusCode: status,
                    errorName: res.locals.errorName || "",
                    errorMessage: rawMessage,
                    route: routePattern,
                    stack: rawStack
                })
            }

            const isAdminActor = Boolean(req.admin?._id)
            const actorType = isAdminActor ? "admin" : req.user?._id ? "user" : "anonymous"
            const actorId = isAdminActor
                ? String(req.admin._id)
                : req.user?._id
                    ? String(req.user._id)
                    : null
            const actorRole = isAdminActor ? "Admin" : req.user?.role || "anonymous"

            const extractedEventId = extractEventId(req, res, req._requestContext)
            const logRefs = {
                registrationId: String(res.locals?.logRefs?.registrationId || req.params?.teamId || req.params?.registrationId || ""),
                expenseId: String(res.locals?.logRefs?.expenseId || req.params?.expenseId || ""),
                eventId: String(res.locals?.logRefs?.eventId || extractedEventId || ""),
                userId: String(res.locals?.logRefs?.userId || req.params?.userId || actorId || "")
            }

            const compactEntry = {
                requestId,
                method: (req.method || "GET").toUpperCase(),
                route: routePattern,
                status,
                durationMs,
                actorType,
                userId: actorId,
                role: actorRole,
                ip: extractClientIp(req),
                serverName: INSTANCE_NAME,
                eventId: extractedEventId,
                refs: logRefs,
                errorMessage,
                stack,
                errorFingerprint,
                errorCategory,
                timings: {
                    db: Number((timings.db || 0).toFixed(2)),
                    razorpay: Number((timings.razorpay || 0).toFixed(2)),
                    cloudinary: Number((timings.cloudinary || 0).toFixed(2)),
                    gemini: Number((timings.gemini || 0).toFixed(2)),
                    qstash: Number((timings.qstash || 0).toFixed(2))
                },
                timestamp: new Date().toISOString()
            }

            pushRequestLogToBuffer(compactEntry)
        } catch {
            // Logging must never break or slow a request
        }
    })

    next()
}

export default requestLogger
