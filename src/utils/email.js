import nodemailer from "nodemailer"
import { qstashClient } from "../config/qstash.js"
import { getRequestId, timed } from "./requestContext.js"
import { recordEmailQueued, recordEmailDelivery } from "../services/emailLog.service.js"

const SMTP_PORT = Number(process.env.SMTP_PORT || 587)

export const transporter = nodemailer.createTransport({
    host: process.env.SMTP_HOST || "smtp.gmail.com",
    port: SMTP_PORT,
    secure: SMTP_PORT === 465,
    requireTLS: SMTP_PORT === 587,
    family: 4,
    connectionTimeout: 8000,
    greetingTimeout: 8000,
    socketTimeout: 10000,
    auth: {
        user: process.env.APP_EMAIL,
        pass: process.env.APP_EMAIL_PASSWORD
    }
})

const getSenderAddress = () =>
    process.env.EMAIL_FROM || (process.env.APP_EMAIL ? `EventHub Notifications <${process.env.APP_EMAIL}>` : "")

const normalizeEmailAttachments = (attachments = []) =>
    (Array.isArray(attachments) ? attachments : [])
        .filter((att) => att && att.filename && att.contentBase64)
        .map((att) => ({
            filename: String(att.filename),
            contentBase64: String(att.contentBase64),
            contentType: String(att.contentType || "application/octet-stream"),
            cid: att.cid ? String(att.cid) : ""
        }))

const sendViaResend = async ({ to, subject, html, attachments = [] }) => {
    const cleanAttachments = normalizeEmailAttachments(attachments)
    const response = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: {
            Authorization: `Bearer ${process.env.RESEND_API_KEY}`,
            "Content-Type": "application/json"
        },
        body: JSON.stringify({
            from: getSenderAddress() || "EventHub <onboarding@resend.dev>",
            to: Array.isArray(to) ? to : [to],
            subject,
            html,
            ...(cleanAttachments.length > 0
                ? {
                    attachments: cleanAttachments.map((att) => ({
                        filename: att.filename,
                        content: att.contentBase64
                    }))
                }
                : {})
        }),
        signal: AbortSignal.timeout(10000)
    })

    if (!response.ok) {
        const errText = await response.text()
        throw new Error(`Resend API error (${response.status}): ${errText}`)
    }
    const data = await response.json()
    return { success: true, provider: "resend", messageId: data?.id }
}

const getResendApiKey = () => (process.env.RESEND_API_KEY || "").trim()
const getEmailWebhookUrl = () => (process.env.EMAIL_WEBHOOK_URL || "").trim()

const brevoCooldownUntil = new Map()
const BREVO_QUOTA_COOLDOWN_MS = 30 * 60 * 1000
let brevoRoundRobinCursor = 0

const rotateBrevoAccounts = (accounts) => {
    if (accounts.length <= 1) return accounts
    const start = brevoRoundRobinCursor % accounts.length
    brevoRoundRobinCursor = (brevoRoundRobinCursor + 1) % accounts.length
    return [...accounts.slice(start), ...accounts.slice(0, start)]
}

const getBrevoAccounts = () => {
    const defaultSender = (process.env.BREVO_SENDER_EMAIL || process.env.APP_EMAIL || "").trim()
    const accounts = []
    const seenKeys = new Set()

    const addAccount = (key, senderEmail, label) => {
        const cleanKey = (key || "").trim()
        if (!cleanKey || seenKeys.has(cleanKey)) return
        seenKeys.add(cleanKey)
        accounts.push({
            label,
            apiKey: cleanKey,
            senderEmail: (senderEmail || defaultSender).trim()
        })
    }

    addAccount(
        process.env.BREVO_API_KEY || process.env.BRAVO_API_KEY,
        process.env.BREVO_SENDER_EMAIL,
        "Brevo #1"
    )

    for (let i = 2; i <= 10; i++) {
        addAccount(
            process.env[`BREVO_API_KEY_${i}`] || process.env[`BRAVO_API_KEY_${i}`],
            process.env[`BREVO_SENDER_EMAIL_${i}`],
            `Brevo #${i}`
        )
    }

    const extraKeys = (process.env.BREVO_API_KEYS || "")
        .split(",")
        .map((k) => k.trim())
        .filter(Boolean)
    extraKeys.forEach((key, idx) => {
        addAccount(key, defaultSender, `Brevo #${accounts.length + 1 || idx + 1}`)
    })

    return accounts
}

export const getEmailDailyLimit = () => {
    const explicit = Number(process.env.EMAIL_DAILY_LIMIT)
    if (Number.isFinite(explicit) && explicit > 0) return explicit
    const brevoCount = getBrevoAccounts().length
    return Math.max(1, brevoCount) * 300
}

const sendViaBrevo = async ({ to, subject, html, attachments = [] }, account = null) => {
    const target = account || getBrevoAccounts()[0]
    if (!target) {
        throw new Error("No Brevo API key configured")
    }
    if (!target.senderEmail) {
        throw new Error("APP_EMAIL or BREVO_SENDER_EMAIL is required for Brevo delivery")
    }

    const cleanAttachments = normalizeEmailAttachments(attachments)
    const response = await fetch("https://api.brevo.com/v3/smtp/email", {
        method: "POST",
        headers: {
            "api-key": target.apiKey,
            "Content-Type": "application/json"
        },
        body: JSON.stringify({
            sender: {
                name: process.env.EMAIL_SENDER_NAME || "EventHub Notifications",
                email: target.senderEmail
            },
            to: (Array.isArray(to) ? to : [to]).map(email => ({ email })),
            subject,
            htmlContent: html,
            ...(cleanAttachments.length > 0
                ? {
                    attachment: cleanAttachments.map((att) => ({
                        name: att.filename,
                        content: att.contentBase64
                    }))
                }
                : {})
        }),
        signal: AbortSignal.timeout(10000)
    })

    if (!response.ok) {
        const errText = await response.text()
        const isQuotaError = response.status === 402 || response.status === 429 || /limit|quota|credit/i.test(errText)
        const error = new Error(`${target.label} API error (${response.status}): ${errText}`)
        error.isQuotaError = isQuotaError
        throw error
    }
    const data = await response.json()
    return { success: true, provider: "brevo", account: target.label, messageId: data?.messageId }
}

const sendViaWebhook = async ({ to, subject, html }) => {
    const headers = { "Content-Type": "application/json" }
    if (process.env.EMAIL_WEBHOOK_SECRET) {
        headers["X-Email-Secret"] = process.env.EMAIL_WEBHOOK_SECRET
    }

    const response = await fetch(process.env.EMAIL_WEBHOOK_URL, {
        method: "POST",
        headers,
        body: JSON.stringify({
            to,
            subject,
            html,
            secret: process.env.EMAIL_WEBHOOK_SECRET || undefined
        }),
        signal: AbortSignal.timeout(10000)
    })

    if (!response.ok) {
        const errText = await response.text()
        throw new Error(`Email webhook error (${response.status}): ${errText}`)
    }
    return { success: true, provider: "webhook" }
}

const initialBrevoCount = getBrevoAccounts().length
const activeEmailProvider = getResendApiKey()
    ? `Resend HTTPS API${initialBrevoCount ? ` (+ ${initialBrevoCount} Brevo fallback)` : ""}`
    : initialBrevoCount
        ? `Brevo HTTPS API (${initialBrevoCount} key${initialBrevoCount > 1 ? "s" : ""})`
        : getEmailWebhookUrl()
            ? "HTTPS Email Webhook"
            : "SMTP fallback (blocked on Render Free)"
console.log(`[EMAIL] Active delivery provider: ${activeEmailProvider}`)

export const sendDirectEmail = async ({ to, subject, html, attachments = [], telemetry = null }) => {
    const recordIfEnabled = async (mailResult) => {
        if (telemetry?.skip) return mailResult
        await recordEmailDelivery({
            type: telemetry?.type || "DIRECT_EMAIL",
            to,
            mailResult,
            requestId: telemetry?.requestId || getRequestId() || "",
            refType: telemetry?.refType || "",
            refId: telemetry?.refId || ""
        }).catch(() => {})
        return mailResult
    }

    const errors = []
    const now = Date.now()
    const cleanAttachments = normalizeEmailAttachments(attachments)

    if (getResendApiKey()) {
        try {
            return await recordIfEnabled(await sendViaResend({ to, subject, html, attachments: cleanAttachments }))
        } catch (err) {
            errors.push(`Resend: ${err?.message || "Failed"}`)
            console.warn(`[EMAIL_FALLBACK] Resend failed; trying next provider: ${err?.message}`)
        }
    }

    const brevoAccounts = getBrevoAccounts()
    const readyBrevo = rotateBrevoAccounts(
        brevoAccounts.filter((acc) => (brevoCooldownUntil.get(acc.label) || 0) <= now)
    )
    const cooledBrevo = brevoAccounts.filter((acc) => (brevoCooldownUntil.get(acc.label) || 0) > now)

    for (const account of [...readyBrevo, ...cooledBrevo]) {
        try {
            const res = await sendViaBrevo({ to, subject, html, attachments: cleanAttachments }, account)
            brevoCooldownUntil.delete(account.label)
            return await recordIfEnabled(res)
        } catch (err) {
            errors.push(err?.message || `${account.label} failed`)
            if (err?.isQuotaError) {
                brevoCooldownUntil.set(account.label, Date.now() + BREVO_QUOTA_COOLDOWN_MS)
            }
            console.warn(`[EMAIL_FALLBACK] ${account.label} failed; trying next fallback: ${err?.message}`)
        }
    }

    if (getEmailWebhookUrl()) {
        try {
            return await recordIfEnabled(await sendViaWebhook({ to, subject, html }))
        } catch (err) {
            errors.push(`Webhook: ${err?.message || "Failed"}`)
            console.warn(`[EMAIL_FALLBACK] Webhook failed: ${err?.message}`)
        }
    }

    if (process.env.APP_EMAIL && process.env.APP_EMAIL_PASSWORD) {
        try {
            const info = await transporter.sendMail({
                from: getSenderAddress(),
                to,
                subject,
                html,
                ...(cleanAttachments.length > 0
                    ? {
                        attachments: cleanAttachments.map((att) => ({
                            filename: att.filename,
                            content: Buffer.from(att.contentBase64, "base64"),
                            contentType: att.contentType,
                            ...(att.cid ? { cid: att.cid } : {})
                        }))
                    }
                    : {})
            })
            return await recordIfEnabled({ success: true, provider: "smtp", messageId: info.messageId })
        } catch (error) {
            const msg = error?.message || "Unknown email error"
            const hint = /timeout/i.test(msg)
                ? " (Outbound SMTP ports 25/465/587 are blocked on Render Free tier — set BREVO_API_KEY, RESEND_API_KEY, or EMAIL_WEBHOOK_URL to send over HTTPS port 443)"
                : ""
            errors.push(`SMTP: ${msg}${hint}`)
        }
    }

    const combinedError = errors.length > 0 ? errors.join(" | ") : "No email delivery provider configured"
    console.error(`Direct email delivery failed: ${combinedError}`)
    return await recordIfEnabled({ success: false, error: combinedError })
}

export const dispatchNotificationWithFallback = async ({ to, subject, html, attachments = [], qstashPayload, deduplicationId }) => {
    let queued = false
    if (process.env.QSTASH_TOKEN && process.env.APP_URL) {
        try {
            const publishRes = await timed("qstash", () => qstashClient.publishJSON({
                url: `${process.env.APP_URL.replace(/\/$/, "")}/api/v1/webhooks/notifications`,
                body: qstashPayload || { to, subject, html },
                ...(deduplicationId ? { deduplicationId } : {})
            }))
            queued = true
            recordEmailQueued({
                type: qstashPayload?.type || "GENERIC",
                to,
                messageId: publishRes?.messageId || "",
                requestId: getRequestId() || "",
                refType: qstashPayload?.refType || "",
                refId: qstashPayload?.refId || ""
            }).catch(() => {})
        } catch {
            console.warn("QStash queue unavailable. Triggering direct email fallback...")
        }
    }
    if (!queued) {
        sendDirectEmail({
            to,
            subject,
            html,
            attachments,
            telemetry: {
                type: qstashPayload?.type || "GENERIC",
                requestId: getRequestId() || "",
                refType: qstashPayload?.refType || "",
                refId: qstashPayload?.refId || ""
            }
        }).catch(err => {
            console.error("Fallback email failed:", err?.message)
        })
    }
}

export default {
    transporter,
    sendDirectEmail,
    dispatchNotificationWithFallback
}
