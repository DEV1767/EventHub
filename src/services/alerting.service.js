import redisClient, { ConnectRedis } from "../config/redis.js"
import { connectLogDb } from "../config/logDb.js"
import { getMetrics1MinModel } from "../models/log/metrics1Min.model.js"
import { getErrorGroupModel } from "../models/log/errorGroup.model.js"
import { getEmailLogModel } from "../models/log/emailLog.model.js"
import { getAlertLogModel } from "../models/log/alertLog.model.js"
import { getOpsSnapshot } from "./opsConfig.service.js"
import { sendDirectEmail, transporter } from "../utils/email.js"
import { maskEmail, maskSensitiveText } from "../utils/logSanitizer.js"

const ALERT_COOLDOWN_PREFIX = "alert:cooldown:"
const ALERT_RETENTION_DAYS = 30

const getUtcDayKey = (d = new Date()) =>
    `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`

const sendAlertDirectEmail = async ({ alertKey, category, severity, title, message, metrics, topErrorGroup }) => {
    const recipient = (process.env.ADMIN_ALERT_EMAIL || process.env.ADMIN_OTP_EMAIL || "").trim()
    const dashboardUrl = (process.env.ADMIN_DASHBOARD_URL || process.env.CLIENT_ORIGIN || "").trim()

    let emailSent = false
    let mailResult = null

    if (recipient) {
        const html = `
            <div style="font-family: Arial, sans-serif; max-width: 600px; color: #111827;">
                <h2 style="color: ${severity === "critical" ? "#dc2626" : "#d97706"};">[${severity.toUpperCase()}] ${title}</h2>
                <p>${message}</p>
                <pre style="background: #f3f4f6; padding: 12px; border-radius: 6px; font-size: 12px;">${JSON.stringify(metrics, null, 2)}</pre>
                ${topErrorGroup ? `<p><strong>Top Error Group:</strong> ${maskSensitiveText(topErrorGroup.message || "", 300)} (count: ${topErrorGroup.count})</p>` : ""}
                ${dashboardUrl ? `<p><a href="${dashboardUrl}/admin">Open Admin Control Center</a></p>` : ""}
            </div>
        `

        const hasHttpsProvider = Boolean(
            (process.env.RESEND_API_KEY || "").trim() ||
            (process.env.BREVO_API_KEY || "").trim() ||
            (process.env.BREVO_API_KEYS || "").trim() ||
            (process.env.EMAIL_WEBHOOK_URL || "").trim()
        )

        if (!hasHttpsProvider && process.env.APP_EMAIL && process.env.APP_EMAIL_PASSWORD) {
            try {
                const info = await transporter.sendMail({
                    from: process.env.EMAIL_FROM || `EventHub Alerts <${process.env.APP_EMAIL}>`,
                    to: recipient,
                    subject: `[EventHub Alert] ${title}`,
                    html
                })
                mailResult = { success: true, provider: "nodemailer", messageId: info.messageId }
            } catch {
                mailResult = await sendDirectEmail({ to: recipient, subject: `[EventHub Alert] ${title}`, html })
            }
        } else {
            mailResult = await sendDirectEmail({ to: recipient, subject: `[EventHub Alert] ${title}`, html })
        }

        emailSent = Boolean(mailResult?.success)
    }

    try {
        await connectLogDb()
        const now = new Date()
        const AlertLog = getAlertLogModel()
        const EmailLog = getEmailLogModel()

        await AlertLog.create({
            alertKey,
            category,
            severity,
            title,
            message,
            metrics,
            topErrorGroup,
            emailSent,
            timestamp: now,
            expireAt: new Date(now.getTime() + ALERT_RETENTION_DAYS * 86400000)
        })

        if (recipient) {
            const logRetentionMs = (Number(process.env.LOG_RETENTION_DAYS) || 3) * 86400000
            await EmailLog.create({
                type: "ADMIN_ALERT",
                maskedRecipient: maskEmail(recipient) || "unknown",
                status: emailSent ? "sent" : "failed",
                error: emailSent ? "" : maskSensitiveText(mailResult?.error || "Failed", 500),
                messageId: mailResult?.messageId || "",
                provider: mailResult?.provider || "nodemailer",
                retryCount: 0,
                timestamp: now,
                expireAt: new Date(now.getTime() + logRetentionMs)
            })
        }
    } catch (err) {
        console.error("[alerting] Failed to persist alert log:", err?.message)
    }
}

const triggerAlertWithCooldown = async (alertPayload, cooldownMinutes) => {
    await ConnectRedis()
    if (!redisClient.isOpen) return false

    const cooldownSec = Math.max(60, Math.floor((cooldownMinutes || 30) * 60))
    const ok = await redisClient.set(`${ALERT_COOLDOWN_PREFIX}${alertPayload.alertKey}`, "1", {
        NX: true,
        EX: cooldownSec
    })
    if (ok !== "OK") return false

    await sendAlertDirectEmail(alertPayload)
    return true
}

export const evaluateAlertsInFlush = async () => {
    try {
        await ConnectRedis()
        await connectLogDb()

        const snapshot = await getOpsSnapshot()
        const { errorRatePercent, minRequests, cooldownMinutes } = snapshot.alerts
        const fiveMinAgo = new Date(Date.now() - 5 * 60 * 1000)

        const Metrics1Min = getMetrics1MinModel()
        const ErrorGroup = getErrorGroupModel()
        const EmailLog = getEmailLogModel()

        const rows = await Metrics1Min.find({
            minute: { $gte: fiveMinAgo },
            route: { $not: /^\/api\/v1\/admin/ }
        }).lean()

        const buckets = {
            register: { total: 0, count5xx: 0, routes: [] },
            payment: { total: 0, count5xx: 0, routes: [] },
            auth: { total: 0, count5xx: 0, routes: [] }
        }

        for (const r of rows) {
            const routeLower = String(r.route || "").toLowerCase()
            let target = null
            if (routeLower.includes("/register")) target = buckets.register
            else if (routeLower.includes("payment") || routeLower.includes("razorpay") || routeLower.includes("settle")) target = buckets.payment
            else if (routeLower.includes("/users/login") || routeLower.includes("/users/verify-otp") || routeLower.includes("/auth")) target = buckets.auth

            if (target) {
                target.total += r.count || 0
                target.count5xx += r.count5xx || 0
                target.routes.push(r.route)
            }
        }

        for (const [groupName, stats] of Object.entries(buckets)) {
            if (stats.total >= minRequests) {
                const rate5xx = (stats.count5xx / stats.total) * 100
                if (rate5xx > errorRatePercent) {
                    const topErrorGroup = await ErrorGroup.findOne({
                        lastSeen: { $gte: fiveMinAgo },
                        routesAffected: { $in: stats.routes }
                    })
                        .sort({ count: -1 })
                        .select("fingerprint category message count")
                        .lean()

                    await triggerAlertWithCooldown(
                        {
                            alertKey: `5xx:${groupName}`,
                            category: "Endpoint5xxSpike",
                            severity: "critical",
                            title: `High 5xx error rate on ${groupName} endpoints`,
                            message: `${groupName} endpoints reached ${rate5xx.toFixed(1)}% 5xx rate (${stats.count5xx}/${stats.total} requests in last 5m).`,
                            metrics: { group: groupName, total: stats.total, count5xx: stats.count5xx, rate5xx: Number(rate5xx.toFixed(2)), threshold: errorRatePercent },
                            topErrorGroup
                        },
                        cooldownMinutes
                    )
                }
            }
        }

        // Email quota 80% & 95% and failure spike
        const todayKey = getUtcDayKey()
        const dailyEmail = await redisClient.hGetAll(`metrics:email:daily:${todayKey}`).catch(() => ({}))
        const sentToday = Number(dailyEmail?.["total:sent"] || 0)
        const dailyLimit = Number(process.env.EMAIL_DAILY_LIMIT) || 300
        const usagePct = dailyLimit > 0 ? (sentToday / dailyLimit) * 100 : 0

        if (usagePct >= 95) {
            await triggerAlertWithCooldown(
                {
                    alertKey: `email:quota95:${todayKey}`,
                    category: "EmailQuota",
                    severity: "critical",
                    title: "Daily email quota reached 95%",
                    message: `Sent ${sentToday}/${dailyLimit} emails today (${usagePct.toFixed(1)}%).`,
                    metrics: { sentToday, dailyLimit, usagePct: Number(usagePct.toFixed(1)) },
                    topErrorGroup: null
                },
                cooldownMinutes
            )
        } else if (usagePct >= 80) {
            await triggerAlertWithCooldown(
                {
                    alertKey: `email:quota80:${todayKey}`,
                    category: "EmailQuota",
                    severity: "warning",
                    title: "Daily email quota reached 80%",
                    message: `Sent ${sentToday}/${dailyLimit} emails today (${usagePct.toFixed(1)}%).`,
                    metrics: { sentToday, dailyLimit, usagePct: Number(usagePct.toFixed(1)) },
                    topErrorGroup: null
                },
                cooldownMinutes
            )
        }

        const recentEmailFailures = await EmailLog.countDocuments({
            timestamp: { $gte: fiveMinAgo },
            status: { $in: ["failed", "retried"] }
        })
        if (recentEmailFailures >= 5) {
            await triggerAlertWithCooldown(
                {
                    alertKey: "email:failureSpike",
                    category: "EmailFailures",
                    severity: "warning",
                    title: "Email delivery failure spike",
                    message: `${recentEmailFailures} failed/retried email deliveries recorded in the last 5 minutes.`,
                    metrics: { recentEmailFailures },
                    topErrorGroup: null
                },
                cooldownMinutes
            )
        }

        const sheddingActive = await redisClient.get("log:buffer:shedding").catch(() => null)
        if (sheddingActive) {
            await triggerAlertWithCooldown(
                {
                    alertKey: "buffer:shedding",
                    category: "LogBufferShedding",
                    severity: "warning",
                    title: "Log buffer load shedding active",
                    message: "Redis log buffer exceeded LOG_BUFFER_MAX; successful request logs are being shed.",
                    metrics: { bufferMax: Number(process.env.LOG_BUFFER_MAX || 5000) },
                    topErrorGroup: null
                },
                cooldownMinutes
            )
        }
    } catch (err) {
        console.error("[alerting] Evaluation error:", err?.message)
    }
}

export default {
    evaluateAlertsInFlush
}
