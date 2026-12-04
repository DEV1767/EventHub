/**
 * Escapes regex metacharacters and bounds length to prevent ReDoS/regex injection.
 */
export const escapeRegex = (value, maxLength = 100) =>
    String(value ?? "")
        .trim()
        .slice(0, maxLength)
        .replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

const stripUnsafeKeys = (obj) => {
    if (!obj || typeof obj !== "object") return obj
    if (Array.isArray(obj)) {
        for (const item of obj) stripUnsafeKeys(item)
        return obj
    }
    for (const key of Object.keys(obj)) {
        if (key.startsWith("$") || key.includes(".") || key === "__proto__" || key === "constructor" || key === "prototype") {
            delete obj[key]
        } else {
            stripUnsafeKeys(obj[key])
        }
    }
    return obj
}

/**
 * Strips MongoDB operator ($...) and dotted keys from body, query, and params.
 */
export const sanitizeNoSqlInputs = (req, _res, next) => {
    if (!req.path.startsWith("/api/v1/webhooks")) {
        stripUnsafeKeys(req.body)
        stripUnsafeKeys(req.query)
        stripUnsafeKeys(req.params)
    }
    next()
}
