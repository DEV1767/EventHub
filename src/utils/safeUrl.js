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

/**
 * Validates that an optional link points specifically to Google Drive / Docs.
 */
export const sanitizeOptionalGoogleDriveUrl = (raw, fieldName = "Google Drive Link") => {
    const clean = sanitizeOptionalHttpUrl(raw, fieldName)
    if (!clean) return ""
    let host = ""
    try {
        host = new URL(clean).hostname.toLowerCase()
    } catch {
        throw new ApiError(400, `${fieldName} must be a valid Google Drive link`)
    }
    const isDriveHost =
        host === "drive.google.com" ||
        host === "docs.google.com" ||
        host.endsWith(".drive.google.com") ||
        host.endsWith(".docs.google.com")
    if (!isDriveHost) {
        throw new ApiError(400, `${fieldName} must be a Google Drive URL (drive.google.com or docs.google.com)`)
    }
    return clean
}
