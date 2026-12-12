import QRCode from "qrcode"
import crypto from "crypto"

export const generateRegistrationQR = async (teamId, registrationNumber, eventId) => {
    const secret = process.env.QR_HMAC_SECRET
    if (!secret || secret.length < 32) {
        throw new Error("QR_HMAC_SECRET is not configured")
    }
    const resolvedTeamId = teamId?._id ? teamId._id.toString() : String(teamId)
    const resolvedEventId = eventId?._id ? eventId._id.toString() : String(eventId)
    const signature = crypto
        .createHmac("sha256", secret)
        .update(`${resolvedTeamId}:${registrationNumber}:${resolvedEventId}`)
        .digest("hex")
        .slice(0, 16)

    const payload = JSON.stringify({
        tid: resolvedTeamId,
        reg: registrationNumber,
        eid: resolvedEventId,
        sig: signature
    })

    return await QRCode.toDataURL(payload, {
        errorCorrectionLevel: "M",
        margin: 2,
        width: 320,
        color: {
            dark: "#000000",
            light: "#ffffff"
        }
    })
}

export const verifyQrPayload = (payloadString) => {
    try {
        let parsed = typeof payloadString === "string" ? JSON.parse(payloadString) : payloadString
        if (!parsed.tid || !parsed.reg || !parsed.eid || !parsed.sig) {
            return { isValid: false, data: null }
        }

        const secret = process.env.QR_HMAC_SECRET
        if (!secret || secret.length < 32) {
            return { isValid: false, data: null }
        }
        const expectedSig = crypto
            .createHmac("sha256", secret)
            .update(`${parsed.tid}:${parsed.reg}:${parsed.eid}`)
            .digest("hex")
            .slice(0, 16)

        if (parsed.sig !== expectedSig) {
            return { isValid: false, data: null }
        }

        return { isValid: true, data: parsed }
    } catch {
        return { isValid: false, data: null }
    }
}

export default {
    generateRegistrationQR,
    verifyQrPayload
}
