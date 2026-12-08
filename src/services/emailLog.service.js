import redisClient, { ConnectRedis } from "../config/redis.js"
import { connectLogDb } from "../config/logDb.js"
import { getEmailLogModel } from "../models/log/emailLog.model.js"
import { maskEmail, maskSensitiveText } from "../utils/logSanitizer.js"

const getRetentionConfig = () => {
    const parsed = Number(process.env.LOG_RETENTION_DAYS)
    const days = Number.isFinite(parsed) && parsed > 0 ? parsed : 3
    return {
        ms: days * 24 * 60 * 60 * 1000,
        sec: Math.floor(days * 24 * 60 * 60)
    }
}

const getUtcDayKey = (date = new Date()) => {
    const y = date.getUTCFullYear()
    const m = String(date.getUTCMonth() + 1).padStart(2, "0")
    const d = String(date.getUTCDate()).padStart(2, "0")
    return `${y}-${m}-${d}`
}

export const resolveNotificationRecipient = (payload) => {
    const { type, data, to } = payload || {}
    if (to) return Array.isArray(to) ? to[0] : to
    if (type === "REGISTRATION_CONFIRMED" || type === "SUBMISSION_SHORTLISTED") {
        return data?.userEmail || ""
    }
    if (type === "EXPENSE_APPROVED") {
        return data?.coordinatorEmail || ""
    }
    if (type === "OTP_SENT") {
        return data?.email || ""
    }
    return data?.email || data?.userEmail || ""
}

const incrementEmailRedisCounters = async ({ type, status, retryCount = 0, timestamp }) => {
    try {
        await ConnectRedis()
        if (!redisClient.isOpen) return

        const { sec } = getRetentionConfig()
        const dayKey = getUtcDayKey(timestamp)
        const redisKey = `metrics:email:daily:${dayKey}`
        const safeType = String(type || "GENERIC").trim() || "GENERIC"

        const multi = redisClient.multi()
        multi.hIncrBy(redisKey, `total:${status}`, 1)
        multi.hIncrBy(redisKey, `${safeType}:${status}`, 1)

        if (status === "sent" && retryCount > 0) {
            multi.hIncrBy(redisKey, "total:retried", 1)
            multi.hIncrBy(redisKey, `${safeType}:retried`, 1)
        }

        multi.expire(redisKey, sec)
        await multi.exec()
    } catch {
        // Email telemetry must never break email delivery
    }
}

const persistEmailLog = async ({
    type,
    recipient,
    status,
    error = "",
    messageId = "",
    provider = "",
    retryCount = 0,
    requestId = "",
    refType = "",
    refId = ""
}) => {
    try {
        const now = new Date()
        const { ms } = getRetentionConfig()
        const maskedRecipient = maskEmail(recipient) || "unknown"
        const safeType = String(type || "GENERIC").trim() || "GENERIC"

        await connectLogDb()
        const EmailLog = getEmailLogModel()

        await Promise.all([
            EmailLog.create({
                type: safeType,
                maskedRecipient,
                status,
                error: error ? maskSensitiveText(error, 1000) : "",
                messageId: String(messageId || ""),
                provider: String(provider || ""),
                retryCount: Number(retryCount) || 0,
                requestId: String(requestId || ""),
                refType: String(refType || ""),
                refId: String(refId || ""),
                timestamp: now,
                expireAt: new Date(now.getTime() + ms)
            }),
            incrementEmailRedisCounters({
                type: safeType,
                status,
                retryCount,
                timestamp: now
            })
        ])
    } catch (err) {
        console.error("[emailLog] Failed to record email log:", err?.message)
    }
}

export const recordEmailQueued = ({ type, to, messageId = "", requestId = "", refType = "", refId = "" }) => {
    return persistEmailLog({
        type: type || "GENERIC",
        recipient: Array.isArray(to) ? to[0] : to,
        status: "queued",
        messageId,
        provider: "qstash",
        retryCount: 0,
        requestId,
        refType,
        refId
    })
}

export const recordEmailDelivery = async ({
    type,
    to,
    mailResult,
    retryCount = 0,
    qstashMessageId = "",
    requestId = "",
    refType = "",
    refId = ""
}) => {
    const succeeded = Boolean(mailResult && mailResult.success !== false)
    const status = succeeded ? "sent" : retryCount > 0 ? "retried" : "failed"

    await persistEmailLog({
        type: type || "GENERIC",
        recipient: Array.isArray(to) ? to[0] : to,
        status,
        error: succeeded ? "" : mailResult?.error || "Email delivery failed",
        messageId: mailResult?.messageId || qstashMessageId || "",
        provider: mailResult?.provider || "",
        retryCount,
        requestId,
        refType,
        refId
    })
}

export default {
    resolveNotificationRecipient,
    recordEmailQueued,
    recordEmailDelivery
}
