import mongoose from "mongoose"

const EMAIL_REGEX = /([a-zA-Z0-9._%+-])([a-zA-Z0-9._%+-]*)(@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})/g
const UPI_REGEX = /\b([a-zA-Z0-9._-]{2,})@([a-zA-Z]{2,15})\b/g
const JWT_REGEX = /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g
const BEARER_REGEX = /(Bearer\s+)[A-Za-z0-9\-._~+/]+=*/gi
const URI_CREDS_REGEX = /(mongodb(?:\+srv)?|rediss?):\/\/([^:@\s]+):([^@\s]+)@/gi
const PHONE_REGEX = /(?:\+?\d{1,3}[\s-]?)?\b([6-9]\d{9})\b/g
const CARD_REGEX = /\b(?:\d[ -]*?){13,19}\b/g

export const maskEmail = (email) => {
    if (!email || typeof email !== "string") return ""
    const trimmed = email.trim().toLowerCase()
    const atIdx = trimmed.indexOf("@")
    if (atIdx <= 0) return "***"
    const local = trimmed.slice(0, atIdx)
    const domain = trimmed.slice(atIdx + 1)
    if (local.length <= 2) {
        return `${local[0]}***@${domain}`
    }
    return `${local.slice(0, 2)}***@${domain}`
}

export const maskPhone = (phone) => {
    if (!phone || typeof phone !== "string") return ""
    const digits = phone.replace(/\D/g, "")
    if (digits.length < 4) return "****"
    return `${"*".repeat(Math.max(4, digits.length - 4))}${digits.slice(-4)}`
}

export const maskSensitiveText = (input, maxLength = 2000) => {
    if (input === null || input === undefined) return ""
    let str = String(input)

    str = str
        .replace(URI_CREDS_REGEX, "$1://[REDACTED]:[REDACTED]@")
        .replace(JWT_REGEX, "[REDACTED_JWT]")
        .replace(BEARER_REGEX, "$1[REDACTED_TOKEN]")
        .replace(EMAIL_REGEX, (_m, first, _rest, domain) => `${first}***${domain}`)
        .replace(UPI_REGEX, (_m, handle, bank) => `${handle.slice(0, 2)}***@${bank}`)
        .replace(PHONE_REGEX, (_m, tenDigits) => `******${tenDigits.slice(-4)}`)
        .replace(CARD_REGEX, (match) => {
            const digitsOnly = match.replace(/\D/g, "")
            if (digitsOnly.length >= 13 && digitsOnly.length <= 19) {
                return `****-****-****-${digitsOnly.slice(-4)}`
            }
            return match
        })

    if (maxLength && str.length > maxLength) {
        str = str.slice(0, maxLength) + "...[TRUNCATED]"
    }
    return str
}

export const extractClientIp = (req) => {
    const raw =
        req.ip ||
        req.headers?.["x-forwarded-for"]?.split(",")[0]?.trim() ||
        req.socket?.remoteAddress ||
        ""
    return String(raw).replace(/^::ffff:/, "").trim()
}

export const normalizeUnmatchedPath = (rawPath) => {
    const clean = String(rawPath || "/").split("?")[0] || "/"
    return clean
        .replace(/[0-9a-fA-F]{24}/g, ":id")
        .replace(/[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}/gi, ":uuid")
        .replace(/\/\d+(?=\/|$)/g, "/:num")
        .slice(0, 200)
}

export const extractRoutePattern = (req) => {
    if (req.route?.path) {
        const routePath = Array.isArray(req.route.path) ? req.route.path[0] : String(req.route.path)
        const normalizedRoutePath = routePath === "/" ? "" : routePath

        if (req.baseUrl) {
            return `${req.baseUrl}${normalizedRoutePath}`.replace(/\/+/g, "/") || "/"
        }

        // Express clears req.baseUrl when unwinding a sub-router into root errorHandler.
        // Reconstruct the mount prefix from originalUrl by stripping the matched route's tail segments.
        const rawPath = String(req.originalUrl || req.url || req.path || "/").split("?")[0]
        const rawSegments = rawPath.split("/").filter(Boolean)
        const routeSegments = normalizedRoutePath.split("/").filter(Boolean)
        const prefixLen = Math.max(0, rawSegments.length - routeSegments.length)
        const mountPrefix = prefixLen > 0 ? "/" + rawSegments.slice(0, prefixLen).join("/") : ""

        return `${mountPrefix}${normalizedRoutePath}`.replace(/\/+/g, "/") || "/"
    }
    return normalizeUnmatchedPath(req.originalUrl || req.url || req.path || "/")
}

export const extractEventId = (req, res, context) => {
    const candidate =
        context?.eventId ||
        res?.locals?.eventId ||
        req.params?.eventId ||
        (req.baseUrl?.includes("/events") ? req.params?.id : null) ||
        req.query?.eventId ||
        req.body?.eventId ||
        null

    if (candidate && mongoose.isValidObjectId(candidate)) {
        return String(candidate)
    }
    return null
}

export default {
    maskEmail,
    maskPhone,
    maskSensitiveText,
    extractClientIp,
    normalizeUnmatchedPath,
    extractRoutePattern,
    extractEventId
}
