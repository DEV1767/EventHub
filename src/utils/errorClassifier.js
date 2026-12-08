import crypto from "crypto"
import path from "path"
import { maskSensitiveText } from "./logSanitizer.js"

export const ERROR_CATEGORIES = [
    "Validation",
    "Auth",
    "RateLimit",
    "Payment",
    "Database",
    "Upload",
    "AI",
    "Queue",
    "Other"
]

export const normalizeErrorMessage = (message) => {
    if (!message || typeof message !== "string") return ""
    const preNormalized = message
        .replace(/[a-zA-Z0-9._%*+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g, "<EMAIL>")
        .replace(/\b[a-zA-Z0-9._*-]{2,}@[a-zA-Z]{2,15}\b/g, "<UPI>")
        .replace(/[0-9a-fA-F]{24}/g, "<ID>")
        .replace(/[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}/gi, "<UUID>")
        .replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, "<IP>")
        .replace(/(?:\+?\d{1,3}[\s-]?)?\b[6-9]\d{9}\b/g, "<PHONE>")
        .replace(/\b\d{4,}\b/g, "<NUM>")

    return maskSensitiveText(preNormalized, 500)
        .replace(/\s+/g, " ")
        .trim()
        .toLowerCase()
}

export const extractTopStackFrame = (stack) => {
    if (!stack || typeof stack !== "string") return ""
    const lines = stack
        .split("\n")
        .map((l) => l.trim())
        .filter((l) => l.startsWith("at "))

    if (lines.length === 0) return ""

    const appFrame = lines.find(
        (line) => !line.includes("node_modules") && !line.includes("node:internal")
    )
    const rawFrame = appFrame || lines[0]

    const cwdNormalized = path.resolve(process.cwd()).replace(/\\/g, "/")
    return rawFrame
        .replace(/\\/g, "/")
        .replace(cwdNormalized, "")
        .replace(/file:\/\/\/[A-Za-z]:/g, "")
        .replace(/:\d+\)$/, ")")
        .replace(/\s+/g, " ")
        .trim()
}

export const computeErrorFingerprint = ({ message, stack }) => {
    const normalizedMessage = normalizeErrorMessage(message)
    const topFrame = extractTopStackFrame(stack)
    const seed = `${normalizedMessage}|${topFrame}`
    const fingerprint = crypto
        .createHash("sha256")
        .update(seed)
        .digest("hex")
        .slice(0, 24)

    return {
        fingerprint,
        normalizedMessage,
        topFrame
    }
}

export const classifyError = ({ statusCode = 500, errorName = "", errorMessage = "", route = "", stack = "" }) => {
    const msg = `${errorName} ${errorMessage}`.toLowerCase()
    const pathLower = String(route || "").toLowerCase()
    const stackLower = String(stack || "").toLowerCase()

    if (statusCode === 429 || /rate limit|too many/.test(msg)) {
        return "RateLimit"
    }

    if (
        pathLower.startsWith("/api/v1/webhooks") ||
        /qstash|webhook signature|email delivery failed/.test(msg)
    ) {
        return "Queue"
    }

    if (
        statusCode === 401 ||
        statusCode === 403 ||
        /jsonwebtoken|tokenexpired|notbefore|unauthorized|forbidden|permission|invalid or expired.*token|otp/.test(msg)
    ) {
        return "Auth"
    }

    if (
        /mongo|mongoose|e11000|cast to objectid|buffering timed out/.test(msg) ||
        errorName === "MongoServerError" ||
        errorName === "MongoNetworkError" ||
        errorName === "CastError"
    ) {
        return "Database"
    }

    if (
        /payment|razorpay|utr|transaction reference|settlement|insufficient.*budget/.test(msg) ||
        /payment|razorpay|settle/.test(pathLower)
    ) {
        return "Payment"
    }

    if (
        errorName === "MulterError" ||
        /cloudinary|multer|file too large|unsupported file|upload/.test(msg) ||
        stackLower.includes("cloudinary")
    ) {
        return "Upload"
    }

    if (
        pathLower.startsWith("/api/v1/ai") ||
        pathLower.includes("/ai-") ||
        /groq|gemini|qdrant|vector store|rag|langsmith/.test(msg)
    ) {
        return "AI"
    }

    if (
        statusCode === 400 ||
        statusCode === 422 ||
        errorName === "ValidationError" ||
        /validation|required|invalid|must be/.test(msg)
    ) {
        return "Validation"
    }

    return "Other"
}

export default {
    ERROR_CATEGORIES,
    normalizeErrorMessage,
    extractTopStackFrame,
    computeErrorFingerprint,
    classifyError
}
