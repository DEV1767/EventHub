import { dispatchNotificationWithFallback, sendDirectEmail } from "../utils/email.js"
import { buildTeamRegistrationSuccessEmailHtml } from "../utils/emailTemplates.js"
import {
    createQrPassImageUrl,
    generateRegistrationQRBuffer,
    qrDataUrlToBase64
} from "../utils/qr.js"

const sanitizeRegFilePart = (val) =>
    String(val || "PASS").replace(/[^a-zA-Z0-9_-]+/g, "_")

export const buildHallPassAttachments = async ({
    teamId,
    eventId,
    registrationNumber,
    qrDataUrl = ""
}) => {
    try {
        let base64Png = qrDataUrlToBase64(qrDataUrl)
        if (!base64Png && teamId && eventId && registrationNumber) {
            const buf = await generateRegistrationQRBuffer(teamId, registrationNumber, eventId)
            base64Png = buf.toString("base64")
        }
        if (!base64Png) return []
        return [
            {
                filename: `HallPass_${sanitizeRegFilePart(registrationNumber)}.png`,
                contentBase64: base64Png,
                contentType: "image/png"
            }
        ]
    } catch {
        return []
    }
}

const prepareTeamRegistrationEmailPayload = async ({
    team,
    event,
    leaderEmail,
    leaderName
}) => {
    const email = String(leaderEmail || team?.leaderId?.email || "").trim()
    const ev = event && typeof event === "object" ? event : (typeof team.eventId === "object" ? team.eventId : {})
    const teamIdStr = String(team._id || team.id || "")
    const eventIdStr = String(ev?._id || ev?.id || team.eventId || "")
    const regNo = team.registrationNumber || teamIdStr
    const status = team.registrationStatus || "pending"
    const isConfirmed = status === "confirmed"
    const eventTitle = ev?.title || "Campus Event"
    const name = leaderName || team?.leaderId?.name || "Team Leader"

    const qrPassUrl =
        isConfirmed && teamIdStr && eventIdStr && regNo
            ? createQrPassImageUrl({ teamId: teamIdStr, registrationNumber: regNo, eventId: eventIdStr })
            : ""

    const attachments = isConfirmed
        ? await buildHallPassAttachments({
            teamId: teamIdStr,
            eventId: eventIdStr,
            registrationNumber: regNo,
            qrDataUrl: team.qrCode || ""
        })
        : []

    const payloadData = {
        userEmail: email,
        userName: name,
        eventTitle,
        registrationNumber: regNo,
        teamName: team.teamName || "Participant",
        paymentStatus: team.paymentStatus || "not_required",
        registrationStatus: status,
        venue: ev?.venue || "",
        startDate: ev?.startDate || "",
        members: Array.isArray(team.members) ? team.members : [],
        teamId: teamIdStr,
        eventId: eventIdStr,
        qrPassUrl
    }

    const subject = isConfirmed
        ? `Your Hall Pass is Ready: ${eventTitle} (${regNo})`
        : `Registration Received: ${eventTitle} (${regNo})`

    return {
        email,
        teamIdStr,
        status,
        regNo,
        subject,
        html: buildTeamRegistrationSuccessEmailHtml(payloadData),
        attachments,
        payloadData
    }
}

export const dispatchTeamRegistrationEmail = async ({
    team,
    event,
    leaderEmail,
    leaderName,
    deduplicationPrefix = "reg-email"
}) => {
    const email = String(leaderEmail || team?.leaderId?.email || "").trim()
    if (!email || !team) return

    const {
        teamIdStr,
        status,
        subject,
        html,
        attachments,
        payloadData
    } = await prepareTeamRegistrationEmailPayload({ team, event, leaderEmail: email, leaderName })

    await dispatchNotificationWithFallback({
        to: email,
        subject,
        html,
        attachments,
        deduplicationId: `${deduplicationPrefix}-${teamIdStr}-${status}`,
        qstashPayload: {
            type: "REGISTRATION_CONFIRMED",
            refType: "registration",
            refId: teamIdStr,
            data: payloadData
        }
    })
}

export const sendTeamHallPassDirect = async ({
    team,
    event,
    leaderEmail,
    leaderName,
    requestId = ""
}) => {
    const email = String(leaderEmail || team?.leaderId?.email || "").trim()
    if (!email || !team) {
        return { success: false, error: "Team leader email is missing" }
    }

    const {
        teamIdStr,
        regNo,
        subject,
        html,
        attachments
    } = await prepareTeamRegistrationEmailPayload({ team, event, leaderEmail: email, leaderName })

    const mailRes = await sendDirectEmail({
        to: email,
        subject,
        html,
        attachments,
        telemetry: {
            type: "REGISTRATION_CONFIRMED",
            requestId,
            refType: "registration",
            refId: teamIdStr
        }
    })

    return { ...mailRes, sentTo: email, registrationNumber: regNo }
}
