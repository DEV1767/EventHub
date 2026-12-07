import rateLimit, { ipKeyGenerator } from "express-rate-limit"
import { ApiError } from "../utils/apiHandler.js"

const getClientIpKey = (req) => ipKeyGenerator(req.ip || "127.0.0.1")

const createLimiter = ({ windowMs, limit, message, keyByUser = false, keyGenerator, skip }) =>
    rateLimit({
        windowMs,
        limit,
        standardHeaders: true,
        legacyHeaders: false,
        message,
        ...(skip && { skip }),
        ...(keyGenerator
            ? { keyGenerator }
            : keyByUser && {
                  keyGenerator: (req) =>
                      req.user?._id ? `user:${req.user._id}` : getClientIpKey(req)
              }),
        handler: (req, res, next, options) => {
            next(new ApiError(options.statusCode, options.message))
        }
    })

// Global API guard: high ceiling for shared campus Wi-Fi NAT IPs, skips CORS preflights
export const apiRateLimiter = createLimiter({
    windowMs: 15 * 60 * 1000,
    limit: 5000,
    skip: (req) => req.method === "OPTIONS",
    message: "Too many API requests from this network. Please slow down and try again shortly."
})

// Auth guard: key by authenticated user or email+IP so students on the same campus Wi-Fi don't block each other
export const authRateLimiter = createLimiter({
    windowMs: 15 * 60 * 1000,
    keyGenerator: (req) => {
        if (req.user?._id) {
            return `auth:user:${req.user._id}`
        }
        const rawEmail = typeof req.body?.email === "string" ? req.body.email.trim().toLowerCase() : ""
        const ipKey = getClientIpKey(req)
        return rawEmail ? `auth:email:${rawEmail}:${ipKey}` : `auth:ip:${ipKey}`
    },
    limit: (req) => {
        if (req.user?._id) return 15
        const hasEmail = typeof req.body?.email === "string" && req.body.email.trim().length > 0
        return hasEmail ? 15 : 250
    },
    message: "Too many authentication requests. Please try again after 15 minutes."
})

// Strict OTP send guard: 3 OTP sends per 15 minutes per email+IP (protects Brevo email quota)
export const otpSendRateLimiter = createLimiter({
    windowMs: 15 * 60 * 1000,
    keyGenerator: (req) => {
        const rawEmail = typeof req.body?.email === "string" ? req.body.email.trim().toLowerCase() : ""
        const ipKey = getClientIpKey(req)
        return rawEmail ? `otp:email:${rawEmail}:${ipKey}` : `otp:ip:${ipKey}`
    },
    limit: (req) => {
        const hasEmail = typeof req.body?.email === "string" && req.body.email.trim().length > 0
        return hasEmail ? 3 : 60
    },
    message: "Too many OTP requests. Maximum 3 OTP emails allowed every 15 minutes."
})

export const uploadRateLimiter = createLimiter({
    windowMs: 15 * 60 * 1000,
    limit: 30,
    keyByUser: true,
    message: "Upload limit reached: Maximum 30 file uploads per 15 minutes. Please try again later."
})

// Public RAG endpoint has no verifyJWT, so give shared campus IPs higher headroom than single-user keys
export const ragChatRateLimiter = createLimiter({
    windowMs: 5 * 60 * 1000,
    keyByUser: true,
    limit: (req) => (req.user?._id ? 20 : 180),
    message: "Too many RAG chatbot queries. Please wait a few minutes before asking again."
})

export const aiOpsRateLimiter = createLimiter({
    windowMs: 15 * 60 * 1000,
    limit: 30,
    keyByUser: true,
    message: "AI operations rate limit reached. Please wait 15 minutes before sending more queries."
})

export const analyticsRateLimiter = createLimiter({
    windowMs: 15 * 60 * 1000,
    limit: 60,
    keyByUser: true,
    message: "Analytics rate limit reached. Please try again after 15 minutes."
})

export default {
    apiRateLimiter,
    authRateLimiter,
    otpSendRateLimiter,
    uploadRateLimiter,
    ragChatRateLimiter,
    aiOpsRateLimiter,
    analyticsRateLimiter
}
