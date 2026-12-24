import crypto from "crypto"
import adminRedisClient, { ConnectAdminRedis } from "../config/adminRedis.js"
import { connectLogDb } from "../config/logDb.js"
import { getEmailLogModel } from "../models/log/emailLog.model.js"
import { getActionDefinition } from "../admin/actions.js"
import { hashTarget, recordAuthOrSystemAudit } from "./audit.service.js"
import { sendDirectEmail, transporter } from "../utils/email.js"
import { maskEmail, maskSensitiveText } from "../utils/logSanitizer.js"
import { recordEmailDelivery } from "./emailLog.service.js"

const OTP_KEY_PREFIX = "admin:stepup:otp:"
const TOKEN_KEY_PREFIX = "admin:stepup:token:"
const REQ_COUNT_PREFIX = "admin:stepup:req:"
const COOLDOWN_PREFIX = "admin:stepup:cd:"
const DESTROYED_PREFIX = "admin:stepup:destroyed:"
const LOCKED_PREFIX = "admin:stepup:locked:"

const OTP_TTL_SECONDS = 5 * 60
const TOKEN_TTL_SECONDS = 2 * 60
const MAX_OTP_ATTEMPTS = 3
const MAX_OTP_REQUESTS_PER_15M = 5
const REQ_WINDOW_SECONDS = 15 * 60
const RESEND_COOLDOWN_SECONDS = 30
const DESTROYED_WINDOW_SECONDS = 30 * 60
const MAX_DESTROYED_OTPS = 3
const STEPUP_LOCK_SECONDS = 15 * 60

const getOtpPepper = () => {
    const pepper = (process.env.ADMIN_OTP_PEPPER || "").trim()
    if (!pepper || pepper.length < 32) {
        throw new Error("ADMIN_OTP_PEPPER must be configured and at least 32 characters")
    }
    return pepper
}

const hashOtpCode = (code, stepUpId) => {
    const key = `${getOtpPepper()}${stepUpId}`
    return crypto.createHmac("sha256", key).update(String(code).trim()).digest("hex")
}

const hashStepUpToken = (rawToken) => {
    return crypto.createHash("sha256").update(String(rawToken).trim()).digest("hex")
}

const getLogRetentionMs = () => {
    const days = Number(process.env.LOG_RETENTION_DAYS) || 3
    return days * 24 * 60 * 60 * 1000
}

const hasHttpsEmailProvider = () =>
    Boolean(
        (process.env.RESEND_API_KEY || "").trim() ||
        (process.env.BREVO_API_KEY || "").trim() ||
        (process.env.BREVO_API_KEYS || "").trim() ||
        (process.env.EMAIL_WEBHOOK_URL || "").trim()
    )

const sendAdminDirectMail = async ({ to, subject, html, logType }) => {
    let mailResult
    if (!hasHttpsEmailProvider() && process.env.APP_EMAIL && process.env.APP_EMAIL_PASSWORD) {
        try {
            const info = await transporter.sendMail({
                from: process.env.EMAIL_FROM || `EventHub Admin <${process.env.APP_EMAIL}>`,
                to,
                subject,
                html
            })
            mailResult = { success: true, provider: "nodemailer", messageId: info.messageId }
        } catch (err) {
            mailResult = await sendDirectEmail({ to, subject, html, telemetry: { skip: true } })
            if (!mailResult?.success) {
                mailResult = {
                    success: false,
                    provider: "nodemailer",
                    error: err?.message || mailResult?.error || "Email delivery failed"
                }
            }
        }
    } else {
        mailResult = await sendDirectEmail({ to, subject, html, telemetry: { skip: true } })
    }

    await recordEmailDelivery({
        type: logType,
        to,
        mailResult
    }).catch((err) => {
        console.error(`[stepUp] Failed to write ${logType} to email_log:`, err?.message)
    })

    return mailResult
}

const getDelAtomically = async (key) => {
    if (typeof adminRedisClient.getDel === "function") {
        try {
            return await adminRedisClient.getDel(key)
        } catch {
            // Fall back to Lua if Redis server version lacks GETDEL
        }
    }
    return await adminRedisClient.eval(
        "local v = redis.call('get', KEYS[1]); if v then redis.call('del', KEYS[1]); end; return v",
        { keys: [key], arguments: [] }
    )
}

const MAX_PIN_ATTEMPTS = 5
const PIN_ATTEMPT_WINDOW_SECONDS = 15 * 60

const getConfiguredStepUpPin = () => {
    const raw = (process.env.ADMIN_STEPUP_PIN || "").trim()
    return /^\d{4,8}$/.test(raw) ? raw : ""
}

export const isStepUpPinConfigured = () => Boolean(getConfiguredStepUpPin())

const hashPinValue = (pin) => {
    return crypto.createHmac("sha256", getOtpPepper()).update(`pin:${String(pin).trim()}`).digest("hex")
}

export const requestStepUpOtp = async ({ admin, action, target, req, mode = "auto" }) => {
    await ConnectAdminRedis()
    const actionDef = getActionDefinition(action)
    if (!actionDef || !actionDef.requiresOtp) {
        const err = new Error("Action does not exist or does not support step-up verification")
        err.statusCode = 400
        throw err
    }

    const adminIdStr = String(admin._id)

    const isLocked = await adminRedisClient.get(`${LOCKED_PREFIX}${adminIdStr}`)
    if (isLocked) {
        const err = new Error("Step-up verification is temporarily locked due to repeated failed attempts")
        err.statusCode = 429
        throw err
    }

    const summary = actionDef.describe(target)
    if (mode !== "otp" && isStepUpPinConfigured()) {
        return {
            mode: "pin",
            stepUpId: "",
            action: actionDef.key,
            summary,
            expiresAt: null
        }
    }

    const cooldownKey = `${COOLDOWN_PREFIX}${adminIdStr}`
    const cooldownHit = await adminRedisClient.set(cooldownKey, "1", { NX: true, EX: RESEND_COOLDOWN_SECONDS })
    if (cooldownHit !== "OK") {
        const err = new Error(`Please wait ${RESEND_COOLDOWN_SECONDS} seconds before requesting another OTP`)
        err.statusCode = 429
        throw err
    }

    const reqCountKey = `${REQ_COUNT_PREFIX}${adminIdStr}`
    const reqCount = await adminRedisClient.incr(reqCountKey)
    if (reqCount === 1) {
        await adminRedisClient.expire(reqCountKey, REQ_WINDOW_SECONDS)
    }
    if (reqCount > MAX_OTP_REQUESTS_PER_15M) {
        const err = new Error("Step-up OTP request limit exceeded. Try again in 15 minutes.")
        err.statusCode = 429
        throw err
    }

    const otpRecipient = (admin.otpEmail || process.env.ADMIN_OTP_EMAIL || "").trim().toLowerCase()
    if (!otpRecipient) {
        const err = new Error("Admin OTP inbox is not configured")
        err.statusCode = 500
        throw err
    }

    const stepUpId = crypto.randomBytes(16).toString("hex")
    const code = String(crypto.randomInt(100000, 1000000))
    const otpHash = hashOtpCode(code, stepUpId)
    const targetHash = hashTarget(target)
    const expiresAt = new Date(Date.now() + OTP_TTL_SECONDS * 1000)

    const record = {
        adminId: adminIdStr,
        sessionId: String(req?.adminSessionId || ""),
        action: actionDef.key,
        targetHash,
        otpHash,
        attempts: 0
    }

    await adminRedisClient.set(`${OTP_KEY_PREFIX}${stepUpId}`, JSON.stringify(record), {
        EX: OTP_TTL_SECONDS
    })

    const ip = req?.ip || req?.headers?.["x-forwarded-for"] || ""
    const targetStr = typeof target === "string" ? target : JSON.stringify(target || {})

    const mailRes = await sendAdminDirectMail({
        to: otpRecipient,
        subject: `EventHub Admin Step-Up OTP: ${actionDef.key}`,
        logType: "ADMIN_OTP",
        html: `
            <div style="font-family: Arial, sans-serif; max-width: 560px; margin: 0 auto; color: #111827;">
                <h2>EventHub Admin Verification Code</h2>
                <p>Use this one-time verification code to authorize the requested admin action:</p>
                <div style="font-size: 28px; font-weight: bold; letter-spacing: 6px; padding: 14px 18px; background: #f3f4f6; border-radius: 6px; display: inline-block; margin: 12px 0;">
                    ${code}
                </div>
                <table style="width: 100%; border-collapse: collapse; margin-top: 12px; font-size: 14px;">
                    <tr><td style="padding: 6px 0; color: #6b7280;">Action:</td><td><strong>${actionDef.key}</strong></td></tr>
                    <tr><td style="padding: 6px 0; color: #6b7280;">Summary:</td><td>${summary}</td></tr>
                    <tr><td style="padding: 6px 0; color: #6b7280;">Target:</td><td><code>${maskSensitiveText(targetStr, 250)}</code></td></tr>
                    <tr><td style="padding: 6px 0; color: #6b7280;">Requester IP:</td><td>${maskSensitiveText(String(ip), 64)}</td></tr>
                    <tr><td style="padding: 6px 0; color: #6b7280;">Expires:</td><td>5 minutes</td></tr>
                </table>
                <p style="margin-top: 16px; font-size: 12px; color: #6b7280;">
                    If you did not initiate this action, do not share this code and review your admin sessions immediately.
                </p>
            </div>
        `
    })

    if (!mailRes?.success) {
        await adminRedisClient.del(`${OTP_KEY_PREFIX}${stepUpId}`)
        const err = new Error("Failed to send step-up OTP email")
        err.statusCode = 502
        throw err
    }

    await recordAuthOrSystemAudit({
        req,
        actorType: "admin",
        adminId: admin._id,
        adminEmail: admin.email,
        action: "admin.otp.requested",
        target: { type: "stepup", id: actionDef.key },
        status: "done",
        reason: summary
    })

    return {
        mode: "otp",
        stepUpId,
        action: actionDef.key,
        summary,
        expiresAt: expiresAt.toISOString()
    }
}

export const verifyStepUpPin = async ({ admin, action, target, pin, req }) => {
    await ConnectAdminRedis()
    const configuredPin = getConfiguredStepUpPin()
    if (!configuredPin) {
        const err = new Error("Admin step-up PIN is not configured")
        err.statusCode = 400
        throw err
    }

    const actionDef = getActionDefinition(action)
    if (!actionDef || !actionDef.requiresOtp) {
        const err = new Error("Action does not exist or does not support step-up verification")
        err.statusCode = 400
        throw err
    }

    const adminIdStr = String(admin._id)
    const isLocked = await adminRedisClient.get(`${LOCKED_PREFIX}${adminIdStr}`)
    if (isLocked) {
        const err = new Error("Step-up verification is locked for 15 minutes due to repeated failures")
        err.statusCode = 429
        throw err
    }

    const attemptKey = `${OTP_KEY_PREFIX}pin_att:${adminIdStr}`
    const attemptNum = await adminRedisClient.incr(attemptKey)
    if (attemptNum === 1) {
        await adminRedisClient.expire(attemptKey, PIN_ATTEMPT_WINDOW_SECONDS)
    }
    if (attemptNum > MAX_PIN_ATTEMPTS) {
        await adminRedisClient.set(`${LOCKED_PREFIX}${adminIdStr}`, "1", { EX: STEPUP_LOCK_SECONDS })
        await adminRedisClient.del(attemptKey)
        const err = new Error("Too many invalid PIN attempts. Step-up locked for 15 minutes.")
        err.statusCode = 429
        throw err
    }

    const expectedBuf = Buffer.from(hashPinValue(configuredPin), "utf8")
    const providedBuf = Buffer.from(hashPinValue(pin), "utf8")
    const isMatch = expectedBuf.length === providedBuf.length && crypto.timingSafeEqual(expectedBuf, providedBuf)

    if (!isMatch) {
        if (attemptNum >= MAX_PIN_ATTEMPTS) {
            await adminRedisClient.set(`${LOCKED_PREFIX}${adminIdStr}`, "1", { EX: STEPUP_LOCK_SECONDS })
            await adminRedisClient.del(attemptKey)
        }
        await recordAuthOrSystemAudit({
            req,
            actorType: "admin",
            adminId: admin._id,
            adminEmail: admin.email,
            action: "admin.pin.failed",
            target: { type: "stepup", id: actionDef.key },
            status: "failed",
            error: `Invalid step-up PIN attempt ${attemptNum}/${MAX_PIN_ATTEMPTS}`
        })
        const remaining = Math.max(0, MAX_PIN_ATTEMPTS - attemptNum)
        const err = new Error(
            remaining > 0
                ? `Invalid PIN. ${remaining} attempt(s) remaining.`
                : "Invalid PIN. Step-up locked for 15 minutes."
        )
        err.statusCode = remaining > 0 ? 400 : 429
        throw err
    }

    await adminRedisClient.del(attemptKey)

    const targetHash = hashTarget(target)
    const stepUpToken = crypto.randomBytes(32).toString("hex")
    const tokenHash = hashStepUpToken(stepUpToken)

    await adminRedisClient.set(
        `${TOKEN_KEY_PREFIX}${tokenHash}`,
        JSON.stringify({
            adminId: adminIdStr,
            sessionId: String(req?.adminSessionId || ""),
            action: actionDef.key,
            targetHash
        }),
        { EX: TOKEN_TTL_SECONDS }
    )

    await recordAuthOrSystemAudit({
        req,
        actorType: "admin",
        adminId: admin._id,
        adminEmail: admin.email,
        action: "admin.pin.verified",
        target: { type: "stepup", id: actionDef.key },
        status: "done"
    })

    return {
        stepUpToken,
        expiresAt: new Date(Date.now() + TOKEN_TTL_SECONDS * 1000).toISOString()
    }
}

export const verifyStepUpOtp = async ({ admin, stepUpId, code, req }) => {
    await ConnectAdminRedis()
    const adminIdStr = String(admin._id)

    const isLocked = await adminRedisClient.get(`${LOCKED_PREFIX}${adminIdStr}`)
    if (isLocked) {
        const err = new Error("Step-up verification is locked for 15 minutes due to repeated failures")
        err.statusCode = 429
        throw err
    }

    const otpKey = `${OTP_KEY_PREFIX}${stepUpId}`
    const raw = await adminRedisClient.get(otpKey)
    if (!raw) {
        await recordAuthOrSystemAudit({
            req,
            actorType: "admin",
            adminId: admin._id,
            adminEmail: admin.email,
            action: "admin.otp.failed",
            target: { type: "stepup", id: String(stepUpId || "") },
            status: "failed",
            error: "OTP expired or not found"
        })
        const err = new Error("Step-up OTP has expired or is invalid")
        err.statusCode = 400
        throw err
    }

    const record = JSON.parse(raw)
    if (record.adminId !== adminIdStr) {
        const err = new Error("Step-up OTP does not belong to this admin")
        err.statusCode = 403
        throw err
    }
    if (record.sessionId && req?.adminSessionId && record.sessionId !== String(req.adminSessionId)) {
        const err = new Error("Step-up OTP is bound to a different admin session")
        err.statusCode = 403
        throw err
    }

    // Atomic attempt reservation BEFORE comparing OTP (eliminates TOCTOU race)
    const attemptKey = `${OTP_KEY_PREFIX}att:${stepUpId}`
    const attemptNum = await adminRedisClient.incr(attemptKey)
    if (attemptNum === 1) {
        await adminRedisClient.expire(attemptKey, OTP_TTL_SECONDS)
    }
    if (attemptNum > MAX_OTP_ATTEMPTS) {
        await Promise.all([adminRedisClient.del(otpKey), adminRedisClient.del(attemptKey)])
        const err = new Error("Invalid OTP. Maximum attempts exceeded; OTP destroyed.")
        err.statusCode = 400
        throw err
    }

    const expectedBuf = Buffer.from(record.otpHash, "utf8")
    const providedBuf = Buffer.from(hashOtpCode(code, stepUpId), "utf8")
    const isMatch = expectedBuf.length === providedBuf.length && crypto.timingSafeEqual(expectedBuf, providedBuf)

    if (!isMatch) {
        if (attemptNum >= MAX_OTP_ATTEMPTS) {
            await Promise.all([adminRedisClient.del(otpKey), adminRedisClient.del(attemptKey)])

            const destroyedKey = `${DESTROYED_PREFIX}${adminIdStr}`
            const destroyedCount = await adminRedisClient.incr(destroyedKey)
            if (destroyedCount === 1) {
                await adminRedisClient.expire(destroyedKey, DESTROYED_WINDOW_SECONDS)
            }

            if (destroyedCount >= MAX_DESTROYED_OTPS) {
                await adminRedisClient.set(`${LOCKED_PREFIX}${adminIdStr}`, "1", { EX: STEPUP_LOCK_SECONDS })
                await adminRedisClient.del(destroyedKey)

                const alertEmail = (process.env.ADMIN_ALERT_EMAIL || process.env.ADMIN_OTP_EMAIL || "").trim()
                if (alertEmail) {
                    sendAdminDirectMail({
                        to: alertEmail,
                        subject: "SECURITY ALERT: Admin Step-Up OTP Locked",
                        logType: "ADMIN_ALERT",
                        html: `<p>Admin <strong>${maskEmail(admin.email)}</strong> triggered 3 destroyed step-up OTPs within 30 minutes. Step-up verification has been locked for 15 minutes.</p>`
                    }).catch(() => {})
                }
            }

            await recordAuthOrSystemAudit({
                req,
                actorType: "admin",
                adminId: admin._id,
                adminEmail: admin.email,
                action: "admin.otp.failed",
                target: { type: "stepup", id: record.action },
                status: "failed",
                error: "OTP invalidated after 3 failed attempts"
            })

            const err = new Error("Invalid OTP. Maximum attempts exceeded; OTP destroyed.")
            err.statusCode = 400
            throw err
        }

        await recordAuthOrSystemAudit({
            req,
            actorType: "admin",
            adminId: admin._id,
            adminEmail: admin.email,
            action: "admin.otp.failed",
            target: { type: "stepup", id: record.action },
            status: "failed",
            error: `Invalid OTP attempt ${attemptNum}/${MAX_OTP_ATTEMPTS}`
        })

        const err = new Error(`Invalid OTP. ${MAX_OTP_ATTEMPTS - attemptNum} attempt(s) remaining.`)
        err.statusCode = 400
        throw err
    }

    // Success: destroy OTP + attempt counter and issue session-bound single-use 32-byte stepUpToken
    await Promise.all([adminRedisClient.del(otpKey), adminRedisClient.del(attemptKey)])

    const stepUpToken = crypto.randomBytes(32).toString("hex")
    const tokenHash = hashStepUpToken(stepUpToken)

    await adminRedisClient.set(
        `${TOKEN_KEY_PREFIX}${tokenHash}`,
        JSON.stringify({
            adminId: adminIdStr,
            sessionId: String(req?.adminSessionId || record.sessionId || ""),
            action: record.action,
            targetHash: record.targetHash
        }),
        { EX: TOKEN_TTL_SECONDS }
    )

    await recordAuthOrSystemAudit({
        req,
        actorType: "admin",
        adminId: admin._id,
        adminEmail: admin.email,
        action: "admin.otp.verified",
        target: { type: "stepup", id: record.action },
        status: "done"
    })

    return {
        stepUpToken,
        expiresAt: new Date(Date.now() + TOKEN_TTL_SECONDS * 1000).toISOString()
    }
}

export const consumeStepUpToken = async ({ token, adminId, sessionId = "", action, target }) => {
    if (!token || typeof token !== "string") {
        return { ok: false, reason: "Missing step-up token" }
    }

    await ConnectAdminRedis()
    const tokenHash = hashStepUpToken(token)
    const raw = await getDelAtomically(`${TOKEN_KEY_PREFIX}${tokenHash}`)
    if (!raw) {
        return { ok: false, reason: "Invalid, expired, or already used step-up token" }
    }

    let bound
    try {
        bound = JSON.parse(raw)
    } catch {
        return { ok: false, reason: "Malformed step-up token payload" }
    }

    const expectedTargetHash = hashTarget(target)
    const targetBufA = Buffer.from(String(bound.targetHash || ""), "utf8")
    const targetBufB = Buffer.from(String(expectedTargetHash || ""), "utf8")
    const targetMatch = targetBufA.length === targetBufB.length && crypto.timingSafeEqual(targetBufA, targetBufB)

    if (
        bound.adminId !== String(adminId) ||
        bound.action !== action ||
        !targetMatch ||
        (bound.sessionId && sessionId && bound.sessionId !== String(sessionId))
    ) {
        return { ok: false, reason: "Step-up token does not match this session, action, or target" }
    }

    return { ok: true }
}

export default {
    isStepUpPinConfigured,
    requestStepUpOtp,
    verifyStepUpPin,
    verifyStepUpOtp,
    consumeStepUpToken
}
