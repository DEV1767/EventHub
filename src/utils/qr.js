import QRCode from "qrcode"
import crypto from "crypto"

const getQrSecret = () => {
    const secret = process.env.QR_HMAC_SECRET
    if (!secret || secret.length < 32) {
        throw new Error("QR_HMAC_SECRET is not configured")
    }
    return secret
}

export const signQrPassParams = (teamId, registrationNumber, eventId) => {
    const secret = getQrSecret()
    const resolvedTeamId = teamId?._id ? teamId._id.toString() : String(teamId)
    const resolvedEventId = eventId?._id ? eventId._id.toString() : String(eventId)
    const reg = String(registrationNumber || "").trim()
    const signature = crypto
        .createHmac("sha256", secret)
        .update(`${resolvedTeamId}:${reg}:${resolvedEventId}`)
        .digest("hex")
        .slice(0, 16)

    return {
        tid: resolvedTeamId,
        reg,
        eid: resolvedEventId,
        sig: signature
    }
}

export const createQrPassImageUrl = ({ teamId, registrationNumber, eventId, apiBaseUrl = "" }) => {
    try {
        const base = String(
            apiBaseUrl ||
                process.env.APP_URL ||
                process.env.RENDER_EXTERNAL_URL ||
                process.env.BACKEND_URL ||
                ""
        )
            .trim()
            .replace(/\/$/, "")
        if (!/^https:\/\//i.test(base) || /localhost|127\.0\.0\.1/i.test(base) || !teamId || !registrationNumber || !eventId) {
            return ""
        }
        const { tid, reg, eid, sig } = signQrPassParams(teamId, registrationNumber, eventId)
        const qs = new URLSearchParams({ tid, reg, eid, sig }).toString()
        return `${base}/api/v1/public/qr-pass.png?${qs}`
    } catch {
        return ""
    }
}

export const buildQrPassHtmlTable = (teamId, registrationNumber, eventId, cellPx = 5) => {
    try {
        if (!teamId || !registrationNumber || !eventId) return ""
        const payload = JSON.stringify(signQrPassParams(teamId, registrationNumber, eventId))
        const qr = QRCode.create(payload, { errorCorrectionLevel: "M" })
        const size = qr.modules.size
        const data = qr.modules.data
        const rowsHtml = []

        for (let r = 0; r < size; r++) {
            const cells = []
            for (let c = 0; c < size; c++) {
                const dark = Boolean(data[r * size + c])
                cells.push(
                    `<td width="${cellPx}" height="${cellPx}" style="width:${cellPx}px;height:${cellPx}px;padding:0;margin:0;font-size:0;line-height:0;background-color:${dark ? "#0F172A" : "#FFFFFF"};">&nbsp;</td>`
                )
            }
            rowsHtml.push(`<tr>${cells.join("")}</tr>`)
        }

        return `<table role="presentation" cellspacing="0" cellpadding="0" border="0" style="border-collapse:collapse;margin:0 auto;background-color:#FFFFFF;border:6px solid #FFFFFF;">${rowsHtml.join("")}</table>`
    } catch {
        return ""
    }
}

export const generateRegistrationQR = async (teamId, registrationNumber, eventId) => {
    const payload = JSON.stringify(signQrPassParams(teamId, registrationNumber, eventId))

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

export const generateRegistrationQRBuffer = async (teamId, registrationNumber, eventId) => {
    const payload = JSON.stringify(signQrPassParams(teamId, registrationNumber, eventId))

    return await QRCode.toBuffer(payload, {
        type: "png",
        errorCorrectionLevel: "M",
        margin: 2,
        width: 360,
        color: {
            dark: "#000000",
            light: "#ffffff"
        }
    })
}

export const qrDataUrlToBase64 = (dataUrl = "") => {
    const raw = String(dataUrl || "")
    const match = raw.match(/^data:image\/[a-zA-Z0-9+.-]+;base64,(.+)$/)
    return match ? match[1] : ""
}

export const verifyQrPayload = (payloadString) => {
    try {
        let parsed = typeof payloadString === "string" ? JSON.parse(payloadString) : payloadString
        if (!parsed?.tid || !parsed?.reg || !parsed?.eid || !parsed?.sig) {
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

        const providedBuf = Buffer.from(String(parsed.sig), "utf8")
        const expectedBuf = Buffer.from(expectedSig, "utf8")
        if (providedBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(providedBuf, expectedBuf)) {
            return { isValid: false, data: null }
        }

        return { isValid: true, data: parsed }
    } catch {
        return { isValid: false, data: null }
    }
}

export default {
    signQrPassParams,
    createQrPassImageUrl,
    generateRegistrationQR,
    generateRegistrationQRBuffer,
    qrDataUrlToBase64,
    verifyQrPayload
}
