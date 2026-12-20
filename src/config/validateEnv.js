import { parseBankEncryptionKey } from "../utils/crypto.js"

const REQUIRED_SECRETS = [
    "ACCESS_TOKEN_SECRET",
    "REFRESH_TOKEN_SECRET",
    "BANK_ENCRYPTION_KEY",
    "QR_HMAC_SECRET",
    "INTERNAL_API_KEY"
]

export const validateRequiredSecrets = () => {
    const errors = []

    for (const envName of REQUIRED_SECRETS) {
        const value = process.env[envName]
        const len = typeof value === "string" ? value.trim().length : 0
        if (!value || typeof value !== "string" || len < 32) {
            errors.push(`${envName} must be set and at least 32 characters long (current length: ${len})`)
        }
    }

    if (process.env.BANK_ENCRYPTION_KEY && process.env.BANK_ENCRYPTION_KEY.trim().length >= 32) {
        try {
            parseBankEncryptionKey(process.env.BANK_ENCRYPTION_KEY)
        } catch (err) {
            errors.push(err.message)
        }
    }

    if (
        process.env.ACCESS_TOKEN_SECRET &&
        process.env.REFRESH_TOKEN_SECRET &&
        process.env.ACCESS_TOKEN_SECRET.trim() === process.env.REFRESH_TOKEN_SECRET.trim()
    ) {
        errors.push("ACCESS_TOKEN_SECRET and REFRESH_TOKEN_SECRET must be distinct values")
    }

    const isProd = process.env.NODE_ENV === "production" || Boolean(process.env.RENDER || process.env.VERCEL)
    for (const adminEnv of ["ADMIN_JWT_SECRET", "ADMIN_OTP_PEPPER"]) {
        const val = process.env[adminEnv]
        if (val && val.trim().length < 32) {
            errors.push(`${adminEnv} must be at least 32 characters long when configured`)
        } else if (!val && isProd) {
            errors.push(`${adminEnv} must be set in production environments`)
        }
    }

    if (errors.length > 0) {
        throw new Error(`Startup aborted due to invalid secret configuration:\n- ${errors.join("\n- ")}`)
    }
}

export default validateRequiredSecrets
