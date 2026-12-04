import nodemailer from "nodemailer"
import { qstashClient } from "../config/qstash.js"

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

const sendViaResend = async ({ to, subject, html }) => {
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
            html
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

const getBrevoApiKey = () => (process.env.BREVO_API_KEY || process.env.BRAVO_API_KEY || "").trim()
const getResendApiKey = () => (process.env.RESEND_API_KEY || "").trim()
const getEmailWebhookUrl = () => (process.env.EMAIL_WEBHOOK_URL || "").trim()

const sendViaBrevo = async ({ to, subject, html }) => {
    const senderEmail = (process.env.BREVO_SENDER_EMAIL || process.env.APP_EMAIL || "").trim()
    if (!senderEmail) {
        throw new Error("APP_EMAIL or BREVO_SENDER_EMAIL is required for Brevo delivery")
    }

    const response = await fetch("https://api.brevo.com/v3/smtp/email", {
        method: "POST",
        headers: {
            "api-key": getBrevoApiKey(),
            "Content-Type": "application/json"
        },
        body: JSON.stringify({
            sender: {
                name: process.env.EMAIL_SENDER_NAME || "EventHub Notifications",
                email: senderEmail
            },
            to: (Array.isArray(to) ? to : [to]).map(email => ({ email })),
            subject,
            htmlContent: html
        }),
        signal: AbortSignal.timeout(10000)
    })

    if (!response.ok) {
        const errText = await response.text()
        throw new Error(`Brevo API error (${response.status}): ${errText}`)
    }
    const data = await response.json()
    return { success: true, provider: "brevo", messageId: data?.messageId }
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

const activeEmailProvider = getResendApiKey()
    ? "Resend HTTPS API"
    : getBrevoApiKey()
        ? "Brevo HTTPS API"
        : getEmailWebhookUrl()
            ? "HTTPS Email Webhook"
            : "SMTP fallback (blocked on Render Free)"
console.log(`[EMAIL] Active delivery provider: ${activeEmailProvider}`)

export const sendDirectEmail = async ({ to, subject, html }) => {
    try {
        if (getResendApiKey()) {
            return await sendViaResend({ to, subject, html })
        }
        if (getBrevoApiKey()) {
            return await sendViaBrevo({ to, subject, html })
        }
        if (getEmailWebhookUrl()) {
            return await sendViaWebhook({ to, subject, html })
        }

        const info = await transporter.sendMail({
            from: getSenderAddress(),
            to,
            subject,
            html
        })
        return { success: true, provider: "smtp", messageId: info.messageId }
    } catch (error) {
        const msg = error?.message || "Unknown email error"
        const hint = /timeout/i.test(msg)
            ? " (Outbound SMTP ports 25/465/587 are blocked on Render Free tier — set BREVO_API_KEY, RESEND_API_KEY, or EMAIL_WEBHOOK_URL to send over HTTPS port 443)"
            : ""
        console.error(`Direct email delivery failed: ${msg}${hint}`)
        return { success: false, error: msg }
    }
}

export const dispatchNotificationWithFallback = async ({ to, subject, html, qstashPayload }) => {
    let queued = false
    if (process.env.QSTASH_TOKEN && process.env.APP_URL) {
        try {
            await qstashClient.publishJSON({
                url: `${process.env.APP_URL.replace(/\/$/, "")}/api/v1/webhooks/notifications`,
                body: qstashPayload || { to, subject, html }
            })
            queued = true
        } catch {
            console.warn("QStash queue unavailable. Triggering direct email fallback...")
        }
    }
    if (!queued) {
        sendDirectEmail({ to, subject, html }).catch(err => {
            console.error("Fallback email failed:", err?.message)
        })
    }
}

export default {
    transporter,
    sendDirectEmail,
    dispatchNotificationWithFallback
}
