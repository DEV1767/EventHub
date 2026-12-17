import crypto from "crypto"
import Razorpay from "razorpay"

const isUsableEnv = (val) => {
    const clean = String(val || "").trim()
    return Boolean(clean && !clean.startsWith("replace-with-") && !clean.startsWith("your_"))
}

export const getRazorpayConfig = () => {
    const keyId = String(process.env.RAZORPAY_KEY_ID || "").trim()
    const keySecret = String(process.env.RAZORPAY_KEY_SECRET || "").trim()
    const configured = isUsableEnv(keyId) && isUsableEnv(keySecret)
    return { keyId, keySecret, configured }
}

export const isRazorpayConfigured = () => getRazorpayConfig().configured

let cachedClient = null
let cachedClientFingerprint = ""

const getRazorpayClient = () => {
    const cfg = getRazorpayConfig()
    if (!cfg.configured) {
        const err = new Error(
            "Razorpay is not configured on the server yet. Please add RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET."
        )
        err.statusCode = 503
        err.code = "RAZORPAY_NOT_CONFIGURED"
        throw err
    }

    const fingerprint = `${cfg.keyId}:${cfg.keySecret}`
    if (!cachedClient || cachedClientFingerprint !== fingerprint) {
        cachedClient = new Razorpay({
            key_id: cfg.keyId,
            key_secret: cfg.keySecret
        })
        cachedClientFingerprint = fingerprint
    }
    return { client: cachedClient, cfg }
}

const mapRazorpaySdkError = (sdkErr, fallbackMessage) => {
    const status = Number(sdkErr?.statusCode || sdkErr?.status || 500)
    const msg =
        sdkErr?.error?.description ||
        sdkErr?.error?.reason ||
        sdkErr?.message ||
        fallbackMessage

    const err = new Error(msg)
    if (status === 401 || status === 403) {
        err.statusCode = 401
    } else if (status >= 400 && status < 500) {
        err.statusCode = 400
    } else {
        err.statusCode = 500
    }
    return err
}

export const createRazorpayOrder = async ({ amountRupees, receipt, notes = {} }) => {
    const { client, cfg } = getRazorpayClient()

    const numericRupees = Number(amountRupees)
    const amountPaise = Math.round(numericRupees * 100)
    if (!Number.isFinite(numericRupees) || amountPaise < 100) {
        const err = new Error("Order amount must be at least 100 paise (₹1)")
        err.statusCode = 400
        throw err
    }

    try {
        const data = await client.orders.create({
            amount: amountPaise,
            currency: "INR",
            receipt: String(receipt || `eh_${Date.now()}`).slice(0, 40),
            payment_capture: 1,
            notes
        })

        return {
            orderId: data.id,
            amountPaise: data.amount,
            amountRupees: Math.round((Number(data.amount) / 100) * 100) / 100,
            currency: data.currency || "INR",
            keyId: cfg.keyId,
            receipt: data.receipt || receipt
        }
    } catch (sdkErr) {
        throw mapRazorpaySdkError(sdkErr, "Failed to create Razorpay order")
    }
}

export const fetchRazorpayOrder = async (orderId) => {
    const { client } = getRazorpayClient()
    const cleanId = String(orderId || "").trim()
    if (!cleanId) {
        const err = new Error("Razorpay orderId is required")
        err.statusCode = 400
        throw err
    }

    try {
        return await client.orders.fetch(cleanId)
    } catch (sdkErr) {
        throw mapRazorpaySdkError(sdkErr, "Unable to verify Razorpay order")
    }
}

export const verifyRazorpayPaymentSignature = ({ orderId, paymentId, signature }) => {
    const cfg = getRazorpayConfig()
    if (!cfg.configured) return false
    if (!orderId || !paymentId || !signature) return false

    const expected = crypto
        .createHmac("sha256", cfg.keySecret)
        .update(`${String(orderId).trim()}|${String(paymentId).trim()}`)
        .digest("hex")

    const provided = String(signature).trim()
    if (expected.length !== provided.length) return false
    return crypto.timingSafeEqual(Buffer.from(expected, "utf8"), Buffer.from(provided, "utf8"))
}
