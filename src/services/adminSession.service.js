import crypto from "crypto"
import jwt from "jsonwebtoken"
import adminRedisClient, { ConnectAdminRedis } from "../config/adminRedis.js"

const SESSION_PREFIX = "admin:sess:"
const LOGIN_FAIL_PREFIX = "admin:lock:fail:"
const LOGIN_LOCK_PREFIX = "admin:lock:until:"

export const IDLE_TIMEOUT_MS = 30 * 60 * 1000
export const ABSOLUTE_MAX_MS = 4 * 60 * 60 * 1000
export const MAX_FAILED_LOGINS = 5
export const LOGIN_LOCK_SECONDS = 15 * 60

export const getAdminJwtSecret = () => {
    const secret = (process.env.ADMIN_JWT_SECRET || "").trim()
    if (!secret || secret.length < 32) {
        throw new Error("ADMIN_JWT_SECRET must be configured and at least 32 characters")
    }
    return secret
}

const getLockKeySuffix = (email, ip) => {
    const raw = `${String(email || "").trim().toLowerCase()}|${String(ip || "").trim()}`
    return crypto.createHash("sha256").update(raw).digest("hex").slice(0, 32)
}

export const isAdminLoginLocked = async (email, ip) => {
    await ConnectAdminRedis()
    const lockKey = `${LOGIN_LOCK_PREFIX}${getLockKeySuffix(email, ip)}`
    const locked = await adminRedisClient.get(lockKey)
    return Boolean(locked)
}

export const recordAdminFailedLogin = async (email, ip) => {
    await ConnectAdminRedis()
    const suffix = getLockKeySuffix(email, ip)
    const failKey = `${LOGIN_FAIL_PREFIX}${suffix}`
    const lockKey = `${LOGIN_LOCK_PREFIX}${suffix}`

    const attempts = await adminRedisClient.incr(failKey)
    if (attempts === 1) {
        await adminRedisClient.expire(failKey, LOGIN_LOCK_SECONDS)
    }

    let triggeredLock = false
    if (attempts >= MAX_FAILED_LOGINS) {
        await adminRedisClient.set(lockKey, "1", { EX: LOGIN_LOCK_SECONDS })
        await adminRedisClient.del(failKey)
        triggeredLock = true
    }

    return { attempts, triggeredLock }
}

export const clearAdminLoginFailures = async (email, ip) => {
    await ConnectAdminRedis()
    const suffix = getLockKeySuffix(email, ip)
    await adminRedisClient.del([`${LOGIN_FAIL_PREFIX}${suffix}`, `${LOGIN_LOCK_PREFIX}${suffix}`])
}

export const createAdminSession = async ({ adminId, ip, userAgent }) => {
    await ConnectAdminRedis()
    const sessionId = crypto.randomBytes(24).toString("hex")
    const csrfToken = crypto.randomBytes(24).toString("hex")
    const now = Date.now()

    const sessionData = {
        sessionId,
        adminId: String(adminId),
        ip: String(ip || ""),
        userAgent: String(userAgent || "").slice(0, 300),
        csrfToken,
        createdAt: now,
        lastSeen: now
    }

    await adminRedisClient.set(`${SESSION_PREFIX}${sessionId}`, JSON.stringify(sessionData), {
        EX: Math.floor(IDLE_TIMEOUT_MS / 1000)
    })

    const jwtToken = jwt.sign(
        { sid: sessionId, sub: String(adminId), typ: "admin_session" },
        getAdminJwtSecret(),
        { expiresIn: Math.floor(ABSOLUTE_MAX_MS / 1000), algorithm: "HS256" }
    )

    return {
        sessionId,
        csrfToken,
        jwtToken,
        expiresAt: new Date(now + ABSOLUTE_MAX_MS)
    }
}

export const verifyAdminSessionToken = (token) => {
    const decoded = jwt.verify(token, getAdminJwtSecret(), { algorithms: ["HS256"] })
    if (!decoded || decoded.typ !== "admin_session" || !decoded.sid || !decoded.sub) {
        throw new Error("Invalid admin session token")
    }
    return decoded
}

export const getAndTouchAdminSession = async (sessionId) => {
    await ConnectAdminRedis()
    const key = `${SESSION_PREFIX}${sessionId}`
    const raw = await adminRedisClient.get(key)
    if (!raw) return null

    let session
    try {
        session = JSON.parse(raw)
    } catch {
        return null
    }

    const now = Date.now()
    if (!session?.createdAt || now - session.createdAt > ABSOLUTE_MAX_MS) {
        await adminRedisClient.del(key)
        return null
    }
    if (!session?.lastSeen || now - session.lastSeen > IDLE_TIMEOUT_MS) {
        await adminRedisClient.del(key)
        return null
    }

    const remainingAbsSec = Math.max(1, Math.floor((session.createdAt + ABSOLUTE_MAX_MS - now) / 1000))
    const ttlSec = Math.min(Math.floor(IDLE_TIMEOUT_MS / 1000), remainingAbsSec)

    session.lastSeen = now
    // Atomic check-and-update prevents concurrent requests from resurrecting a deleted/logged-out session
    const touched = await adminRedisClient.eval(
        `if redis.call("EXISTS", KEYS[1]) == 1 then redis.call("SET", KEYS[1], ARGV[1], "EX", tonumber(ARGV[2])) return 1 else return 0 end`,
        {
            keys: [key],
            arguments: [JSON.stringify(session), String(ttlSec)]
        }
    )
    if (!touched) return null

    return session
}

export const deleteAdminSession = async (sessionId) => {
    if (!sessionId) return
    await ConnectAdminRedis()
    await adminRedisClient.del(`${SESSION_PREFIX}${sessionId}`)
}

export const verifyCsrfToken = (sessionCsrf, headerCsrf) => {
    if (!sessionCsrf || !headerCsrf || typeof headerCsrf !== "string") return false
    const a = Buffer.from(String(sessionCsrf), "utf8")
    const b = Buffer.from(String(headerCsrf).trim(), "utf8")
    return a.length === b.length && crypto.timingSafeEqual(a, b)
}

export default {
    IDLE_TIMEOUT_MS,
    ABSOLUTE_MAX_MS,
    MAX_FAILED_LOGINS,
    LOGIN_LOCK_SECONDS,
    getAdminJwtSecret,
    isAdminLoginLocked,
    recordAdminFailedLogin,
    clearAdminLoginFailures,
    createAdminSession,
    verifyAdminSessionToken,
    getAndTouchAdminSession,
    deleteAdminSession,
    verifyCsrfToken
}
