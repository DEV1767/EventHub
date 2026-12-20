import { qstashReceiver } from "../config/qstash.js"
import { sendDirectEmail } from "../utils/email.js"
import {
    buildExpenseApprovedEmailHtml,
    buildOtpEmailHtml,
    buildTeamRegistrationSuccessEmailHtml,
    buildSubmissionShortlistedEmailHtml
} from "../utils/emailTemplates.js"
import { ApiError, ApiResponse } from "../utils/apiHandler.js"
import asyncHandler from "../utils/asyncHandler.js"
import { flushLogBuffer } from "../services/logFlush.service.js"
import { recordEmailDelivery, resolveNotificationRecipient } from "../services/emailLog.service.js"
import { buildHallPassAttachments } from "../services/hallPassEmail.service.js"
import { analyzeBillCorrectness } from "../utils/aiClient.js"
import Expense from "../models/expense.models.js"
import mongoose from "mongoose"
import redisClient, { ConnectRedis } from "../config/redis.js"

const QSTASH_DEDUP_TTL_SEC = 86400

const acquireQStashLock = async (messageId, scope = "notif") => {
    // Fail closed: require message ID and live Redis dedup store to prevent replay
    if (!messageId || typeof messageId !== "string" || !messageId.trim()) {
        throw new ApiError(400, "Missing QStash message ID header")
    }
    try {
        await ConnectRedis()
        if (!redisClient.isOpen) {
            throw new ApiError(503, "Webhook deduplication store temporarily unavailable")
        }
        const res = await redisClient.set(`qstash:dedup:${scope}:${messageId.trim()}`, "1", {
            NX: true,
            EX: QSTASH_DEDUP_TTL_SEC
        })
        return res === "OK"
    } catch (err) {
        if (err instanceof ApiError) throw err
        throw new ApiError(503, "Webhook deduplication store temporarily unavailable")
    }
}

const releaseQStashLock = async (messageId, scope = "notif") => {
    if (!messageId) return
    try {
        if (redisClient.isOpen) {
            await redisClient.del(`qstash:dedup:${scope}:${messageId}`)
        }
    } catch {
        // Non-fatal
    }
}

const verifyQStashRequest = async (req) => {
    const signature = req.headers["upstash-signature"]
    if (!signature) {
        throw new ApiError(401, "Missing QStash webhook signature")
    }

    const rawBody = Buffer.isBuffer(req.body)
        ? req.body.toString("utf8")
        : Buffer.isBuffer(req.rawBody)
            ? req.rawBody.toString("utf8")
            : typeof req.body === "string"
                ? req.body
                : JSON.stringify(req.body || {})

    let isValid = false
    try {
        isValid = await qstashReceiver.verify({
            signature,
            body: rawBody
        })
    } catch {
        isValid = false
    }

    if (!isValid) {
        throw new ApiError(401, "Invalid QStash webhook signature")
    }

    return rawBody
}

export const handleQStashNotification = asyncHandler(async (req, res) => {
    const rawBody = await verifyQStashRequest(req)

    let payload
    try {
        payload = JSON.parse(rawBody)
    } catch {
        throw new ApiError(400, "Invalid JSON webhook payload")
    }
    const { type, data } = payload || {}
    const retryCount = Math.max(0, parseInt(req.headers["upstash-retried"] || "0", 10) || 0)
    const qstashMessageId = String(req.headers["upstash-message-id"] || "")
    const recipient = resolveNotificationRecipient(payload)

    const acquired = await acquireQStashLock(qstashMessageId, "notif")
    if (!acquired) {
        return res.status(200).json(
            new ApiResponse(200, { duplicate: true }, "Duplicate QStash webhook ignored")
        )
    }

    let emailDispatched = false
    try {

    let mailResult = { success: true }
    let handledEmail = true
    if (type === "REGISTRATION_CONFIRMED") {
        const isConfirmed = data?.registrationStatus === "confirmed"
        const passEnabled = data?.passEnabled !== false
        const hallPassAttachments =
            isConfirmed && passEnabled && data?.teamId && data?.eventId && data?.registrationNumber
                ? await buildHallPassAttachments({
                    teamId: data.teamId,
                    eventId: data.eventId,
                    registrationNumber: data.registrationNumber
                })
                : []
        mailResult = await sendDirectEmail({
            to: data.userEmail,
            telemetry: { skip: true },
            subject: isConfirmed
                ? (passEnabled
                    ? `Your Hall Pass is Ready: ${data.eventTitle}${data.registrationNumber ? ` (${data.registrationNumber})` : ""}`
                    : `Registration Confirmed: ${data.eventTitle}${data.registrationNumber ? ` (${data.registrationNumber})` : ""}`)
                : `Registration Received: ${data.eventTitle}`,
            html: buildTeamRegistrationSuccessEmailHtml({
                userName: data.userName,
                eventTitle: data.eventTitle,
                registrationNumber: data.registrationNumber,
                teamName: data.teamName,
                paymentStatus: data.paymentStatus,
                registrationStatus: data.registrationStatus,
                venue: data.venue,
                startDate: data.startDate,
                members: data.members,
                teamId: data.teamId || "",
                eventId: data.eventId || "",
                qrPassUrl: isConfirmed && passEnabled ? (data.qrPassUrl || "") : "",
                passEnabled,
                isPptRequired: Boolean(data?.isPptRequired)
            }),
            attachments: hallPassAttachments
        })
    } else if (type === "SUBMISSION_SHORTLISTED") {
        mailResult = await sendDirectEmail({
            to: data.userEmail,
            telemetry: { skip: true },
            subject: `Shortlisted for Final Round: ${data.eventTitle}`,
            html: buildSubmissionShortlistedEmailHtml({
                userName: data.userName,
                eventTitle: data.eventTitle,
                teamName: data.teamName,
                feedback: data.feedback,
                finalFee: data.finalFee
            })
        })
    } else if (type === "EXPENSE_APPROVED") {
        mailResult = await sendDirectEmail({
            to: data.coordinatorEmail,
            telemetry: { skip: true },
            subject: `Expense Claim Approved: ${data.claimTitle}`,
            html: buildExpenseApprovedEmailHtml({
                coordinatorName: data.coordinatorName,
                claimTitle: data.claimTitle,
                approvedAmount: data.approvedAmount
            })
        })
    } else if (type === "OTP_SENT") {
        mailResult = await sendDirectEmail({
            to: data.email,
            telemetry: { skip: true },
            subject: "EventHub Registration Verification OTP",
            html: buildOtpEmailHtml({ otp: data.otp, expiryMinutes: 5 })
        })
    } else if (payload?.to && payload?.subject && payload?.html) {
        mailResult = await sendDirectEmail({
            to: payload.to,
            subject: payload.subject,
            html: payload.html,
            telemetry: { skip: true }
        })
    } else {
        handledEmail = false
    }

    if (handledEmail) {
        const inferredRefType =
            payload?.refType ||
            (type === "REGISTRATION_CONFIRMED" || type === "SUBMISSION_SHORTLISTED"
                ? "registration"
                : type === "EXPENSE_APPROVED"
                    ? "expense"
                    : "")
        const inferredRefId =
            payload?.refId ||
            data?.teamId ||
            data?.registrationId ||
            data?.expenseId ||
            ""
        await recordEmailDelivery({
            type: type || "GENERIC",
            to: recipient,
            mailResult,
            retryCount,
            qstashMessageId,
            requestId: req.requestId || "",
            refType: inferredRefType,
            refId: inferredRefId
        })
    }

    if (handledEmail && mailResult?.success !== false) {
        emailDispatched = true
    }

    if (mailResult && mailResult.success === false) {
        await releaseQStashLock(qstashMessageId, "notif")
        throw new ApiError(502, mailResult.error || "Email delivery failed inside webhook")
    }

    return res.status(200).json(
        new ApiResponse(200, {}, "Webhook processed successfully")
    )
    } catch (err) {
        if (!emailDispatched) {
            await releaseQStashLock(qstashMessageId, "notif")
        }
        throw err
    }
})

export const handleLogFlushWebhook = asyncHandler(async (req, res) => {
    await verifyQStashRequest(req)

    const qstashMessageId = String(req.headers["upstash-message-id"] || "")
    const acquired = await acquireQStashLock(qstashMessageId, "logflush")
    if (!acquired) {
        return res.status(200).json(
            new ApiResponse(200, { duplicate: true }, "Duplicate QStash log flush ignored")
        )
    }

    try {
        const result = await flushLogBuffer()
        return res.status(200).json(
            new ApiResponse(200, result, "Log buffer flush completed")
        )
    } catch (err) {
        await releaseQStashLock(qstashMessageId, "logflush")
        throw err
    }
})

export const handleOcrProcessWebhook = asyncHandler(async (req, res) => {
    const rawBody = await verifyQStashRequest(req)

    let payload
    try {
        payload = JSON.parse(rawBody)
    } catch {
        throw new ApiError(400, "Invalid JSON webhook payload")
    }

    const { expenseId, eventId, billUrl, requestedAmount } = payload || {}
    if (!expenseId || !mongoose.isValidObjectId(expenseId)) {
        throw new ApiError(400, "Valid expenseId is required for OCR processing")
    }

    const qstashMessageId = String(req.headers["upstash-message-id"] || "")
    const acquired = await acquireQStashLock(qstashMessageId, "ocr")
    if (!acquired) {
        return res.status(200).json(
            new ApiResponse(200, { duplicate: true }, "Duplicate OCR webhook ignored")
        )
    }

    const expense = await Expense.findById(expenseId)
    if (!expense) {
        return res.status(200).json(
            new ApiResponse(200, { skipped: true }, "Expense record no longer exists")
        )
    }

    expense.aiProcessingStatus = "processing"
    await expense.save()

    try {
        const result = await analyzeBillCorrectness({
            billUrl: billUrl || expense.bill?.url,
            eventId: eventId || expense.eventId,
            expenseId: expense._id,
            requestedAmount: requestedAmount !== undefined ? requestedAmount : expense.requestedAmount
        })

        const details = result.invoice_details || {}
        expense.aiProcessingStatus = "completed"
        expense.aiConfidence = Math.max(0, Math.min(1, Number(result.ai_confidence ?? ((result.correctness_score || 0) / 100))))
        expense.invoiceDetails = {
            vendorName: details.vendorName || "",
            invoiceNumber: details.invoiceNumber || "",
            invoiceDate: details.invoiceDate ? new Date(details.invoiceDate) : undefined,
            items: Array.isArray(details.items) ? details.items : [],
            subtotal: Number(details.subtotal) || 0,
            gst: Number(details.gst) || 0,
            totalAmount: Number(details.totalAmount) || 0,
            currency: details.currency || "INR"
        }
        expense.billAnalysis = {
            correctnessScore: Math.max(0, Math.min(100, Number(result.correctness_score) || 0)),
            rawScore: Math.max(0, Math.min(100, Number(result.raw_score) || 0)),
            penaltyPoints: Number(result.penalty_points) || 0,
            confidenceLevel: result.confidence_level || "UNREADABLE",
            summary: result.summary || "",
            hasWarnings: Boolean(result.has_warnings),
            checks: Array.isArray(result.checks)
                ? result.checks.map((c) => ({
                    key: c.key,
                    label: c.label,
                    points: c.points,
                    maxPoints: c.max_points,
                    status: c.status,
                    detail: c.detail
                }))
                : [],
            penalties: Array.isArray(result.penalties) ? result.penalties : [],
            duplicateCheck: result.duplicate_check
                ? {
                    potentialDuplicate: Boolean(result.duplicate_check.potential_duplicate),
                    matchPercentage: Number(result.duplicate_check.match_percentage) || 0,
                    sharedBillId: result.duplicate_check.shared_bill_id || null,
                    matchedExpenseId: result.duplicate_check.matched_expense_id || null,
                    reason: result.duplicate_check.reason || ""
                }
                : undefined,
            amountCheck: result.amount_check
                ? {
                    requestedAmount: Number(result.amount_check.requested_amount) || 0,
                    extractedAmount: Number(result.amount_check.extracted_amount) || 0,
                    discrepancy: Number(result.amount_check.discrepancy) || 0,
                    matches: Boolean(result.amount_check.matches)
                }
                : undefined,
            gstin: result.gstin || null,
            phone: result.phone || null,
            sourceType: result.source_type || "",
            ocrTimeSeconds: Number(result.ocr_time_seconds) || 0,
            extractedText: result.extracted_text || ""
        }
        await expense.save()

        return res.status(200).json(
            new ApiResponse(
                200,
                {
                    expenseId: expense._id,
                    correctnessScore: expense.billAnalysis.correctnessScore,
                    confidenceLevel: expense.billAnalysis.confidenceLevel,
                    aiConfidence: expense.aiConfidence
                },
                "Bill OCR and correctness scoring completed"
            )
        )
    } catch (err) {
        expense.aiProcessingStatus = "failed"
        await expense.save().catch(() => {})
        await releaseQStashLock(qstashMessageId, "ocr")
        throw err
    }
})