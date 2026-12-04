import { ApiError } from "./apiHandler.js"

/**
 * Returns true if the URL is a valid http:// or https:// URL.
 */
export const isSafeHttpUrl = (raw) => {
    if (!raw || typeof raw !== "string") return false
    try {
        const parsed = new URL(raw.trim())
        return parsed.protocol === "http:" || parsed.protocol === "https:"
    } catch {
        return false
    }
}

/**
 * Validates an optional URL and returns the trimmed string, or throws 400 on unsafe schemes.
 */
export const sanitizeOptionalHttpUrl = (raw, fieldName = "URL") => {
    if (raw === undefined || raw === null) return ""
    const trimmed = String(raw).trim()
    if (!trimmed) return ""
    if (!isSafeHttpUrl(trimmed)) {
        throw new ApiError(400, `${fieldName} must be a valid http:// or https:// URL`)
    }
    return trimmed
}
