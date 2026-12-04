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

    if (errors.length > 0) {
        throw new Error(`Startup aborted due to invalid secret configuration:\n- ${errors.join("\n- ")}`)
    }
}

export default validateRequiredSecrets
