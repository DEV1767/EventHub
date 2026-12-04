import crypto from "crypto"

export const parseBankEncryptionKey = (rawKey = process.env.BANK_ENCRYPTION_KEY) => {
    const raw = typeof rawKey === "string" ? rawKey.trim() : ""
    if (!raw || raw.length < 32) {
        throw new Error("BANK_ENCRYPTION_KEY must be configured (32-byte key in hex or base64)")
    }

    if (/^[0-9a-fA-F]{64}$/.test(raw)) {
        return Buffer.from(raw, "hex")
    }

    const base64Buf = Buffer.from(raw, "base64")
    if (base64Buf.length === 32) {
        return base64Buf
    }

    throw new Error("BANK_ENCRYPTION_KEY must decode to exactly 32 bytes (64 hex chars or 32-byte base64)")
}

export const encryptAccountNumber = (accountNumber) => {
    const key = parseBankEncryptionKey()
    const iv = crypto.randomBytes(12)
    const cipher = crypto.createCipheriv("aes-256-gcm", key, iv)
    let encrypted = cipher.update(String(accountNumber), "utf-8", "hex")
    encrypted += cipher.final("hex")
    const authTag = cipher.getAuthTag().toString("hex")
    return `v2:${iv.toString("hex")}:${authTag}:${encrypted}`
}

export const decryptAccountNumber = (storedValue, legacySecret = process.env.ACCESS_TOKEN_SECRET) => {
    if (!storedValue || typeof storedValue !== "string") {
        throw new Error("Encrypted account value is empty or invalid")
    }

    let key
    let payload = storedValue

    if (storedValue.startsWith("v2:")) {
        key = parseBankEncryptionKey()
        payload = storedValue.slice(3)
    } else {
        if (!legacySecret) {
            throw new Error("Legacy secret is required to decrypt unversioned bank account value")
        }
        key = crypto.createHash("sha256").update(legacySecret).digest()
    }

    const parts = payload.split(":")
    if (parts.length !== 3) {
        throw new Error("Malformed encrypted bank account payload")
    }

    const [ivHex, authTagHex, cipherHex] = parts
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, Buffer.from(ivHex, "hex"))
    decipher.setAuthTag(Buffer.from(authTagHex, "hex"))
    let decrypted = decipher.update(cipherHex, "hex", "utf-8")
    decrypted += decipher.final("utf-8")
    return decrypted
}

export default {
    parseBankEncryptionKey,
    encryptAccountNumber,
    decryptAccountNumber
}
