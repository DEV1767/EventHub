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

export const handleQStashNotification = asyncHandler(async (req, res) => {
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

    let payload
    try {
        payload = JSON.parse(rawBody)
    } catch {
        throw new ApiError(400, "Invalid JSON webhook payload")
    }
    const { type, data } = payload || {}

    let mailResult = { success: true }
    if (type === "REGISTRATION_CONFIRMED") {
        mailResult = await sendDirectEmail({
            to: data.userEmail,
            subject: data.registrationStatus === "pending"
                ? `Team Registration Received: ${data.eventTitle}`
                : `Team Registration Successful: ${data.eventTitle}`,
            html: buildTeamRegistrationSuccessEmailHtml({
                userName: data.userName,
                eventTitle: data.eventTitle,
                registrationNumber: data.registrationNumber,
                teamName: data.teamName,
                paymentStatus: data.paymentStatus,
                registrationStatus: data.registrationStatus,
                venue: data.venue,
                startDate: data.startDate,
                members: data.members
            })
        })
    } else if (type === "SUBMISSION_SHORTLISTED") {
        mailResult = await sendDirectEmail({
            to: data.userEmail,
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
            subject: "EventHub Registration Verification OTP",
            html: buildOtpEmailHtml({ otp: data.otp, expiryMinutes: 5 })
        })
    }

    if (mailResult && mailResult.success === false) {
        throw new ApiError(502, mailResult.error || "Email delivery failed inside webhook")
    }

    return res.status(200).json(
        new ApiResponse(200, {}, "Webhook processed successfully")
    )
})