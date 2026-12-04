import rateLimit, { ipKeyGenerator } from "express-rate-limit"
import { ApiError } from "../utils/apiHandler.js"

const createLimiter = ({ windowMs, limit, message, keyByUser = false }) =>
    rateLimit({
        windowMs,
        limit,
        standardHeaders: true,
        legacyHeaders: false,
        message,
        ...(keyByUser && {
            keyGenerator: (req) =>
                req.user?._id ? `user:${req.user._id}` : ipKeyGenerator(req.ip || "127.0.0.1")
        }),
        handler: (req, res, next, options) => {
            next(new ApiError(options.statusCode, options.message))
        }
    })

export const apiRateLimiter = createLimiter({
    windowMs: 15 * 60 * 1000,
    limit: 600,
    message: "Too many API requests from this network. Please slow down and try again shortly."
})

export const authRateLimiter = createLimiter({
    windowMs: 15 * 60 * 1000,
    limit: 10,
    message: "Too many authentication requests. Please try again after 15 minutes."
})

export const uploadRateLimiter = createLimiter({
    windowMs: 15 * 60 * 1000,
    limit: 30,
    keyByUser: true,
    message: "Upload limit reached: Maximum 30 file uploads per 15 minutes. Please try again later."
})

export const ragChatRateLimiter = createLimiter({
    windowMs: 5 * 60 * 1000,
    limit: 15,
    keyByUser: true,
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
    uploadRateLimiter,
    ragChatRateLimiter,
    aiOpsRateLimiter,
    analyticsRateLimiter
}
