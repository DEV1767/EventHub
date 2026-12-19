import crypto from "crypto"
import jwt from "jsonwebtoken"
import User from "../models/user.models.js"
import redisClient, { ConnectRedis } from "../config/redis.js"
import { ApiError } from "../utils/apiHandler.js"
import asyncHandler from "../utils/asyncHandler.js"

const BLOCK_USER_PREFIX = "block:user:"
const AUTH_USER_PREFIX = "auth:user:"

const getAuthUserCacheTtlSec = () => {
    const parsed = Number(process.env.AUTH_USER_CACHE_TTL_SEC)
    return Number.isFinite(parsed) && parsed >= 10 ? Math.floor(parsed) : 60
}

export const invalidateAuthUserCache = async (userId) => {
    if (!userId) return
    try {
        if (redisClient.isOpen) {
            await redisClient.del(`${AUTH_USER_PREFIX}${userId}`)
        }
    } catch {
        // Non-fatal cache invalidation
    }
}

const clearExpiredStatusInDb = async (user) => {
    await User.updateOne(
        { _id: user._id },
        {
            $set: {
                status: "active",
                accountStatus: "active",
                statusReason: "",
                statusUntil: null,
                statusSource: null,
                statusRef: ""
            }
        }
    ).catch(() => {})
    if (redisClient.isOpen) {
        await redisClient.del([
            `${BLOCK_USER_PREFIX}${user._id}`,
            `${AUTH_USER_PREFIX}${user._id}`
        ]).catch(() => {})
    }
}

export const verifyJWT = asyncHandler(async (req, res, next) => {
    const authHeader = req.header("Authorization")
    const bearerToken = authHeader?.startsWith("Bearer ") ? authHeader.slice(7).trim() : ""
    const token = req.cookies?.accessToken || req.cookies?.token || bearerToken

    if (!token || token === "undefined" || token === "null") {
        throw new ApiError(401, "Unauthorized request: No token provided")
    }

    let decodeToken
    try {
        decodeToken = jwt.verify(token, process.env.ACCESS_TOKEN_SECRET)
    } catch (error) {
        throw new ApiError(401, "Invalid or expired access token")
    }

    const userId = decodeToken?._id ? String(decodeToken._id) : ""
    if (!userId) {
        throw new ApiError(401, "Invalid or inactive user session")
    }

    let user = null
    let redisBlock = null
    let redisAvailable = false

    try {
        await ConnectRedis()
        if (redisClient.isOpen) {
            redisAvailable = true
            const [rawUser, rawBlock] = await redisClient.mGet([
                `${AUTH_USER_PREFIX}${userId}`,
                `${BLOCK_USER_PREFIX}${userId}`
            ])
            if (rawUser) {
                try {
                    const parsed = JSON.parse(rawUser)
                    if (parsed && parsed._id) {
                        user = parsed
                    }
                } catch {
                    user = null
                }
            }
            if (rawBlock) {
                try {
                    redisBlock = JSON.parse(rawBlock)
                } catch {
                    redisBlock = { status: rawBlock, ref: "" }
                }
            }
        }
    } catch (redisErr) {
        redisAvailable = false
        console.error("[auth] Redis auth/block check failed:", redisErr?.message)
    }

    if (!user) {
        user = await User.findById(userId).select("-password -refreshToken").lean()
        if (!user) {
            throw new ApiError(401, "Invalid or inactive user session")
        }
        if (redisAvailable && redisClient.isOpen) {
            redisClient
                .set(`${AUTH_USER_PREFIX}${userId}`, JSON.stringify(user), { EX: getAuthUserCacheTtlSec() })
                .catch(() => {})
        }
    }

    if (user.tokensValidAfter && decodeToken?.iat) {
        const validAfterSec = Math.floor(new Date(user.tokensValidAfter).getTime() / 1000)
        if (Number.isFinite(validAfterSec) && decodeToken.iat < validAfterSec) {
            throw new ApiError(401, "Session has been invalidated. Please log in again.")
        }
    }

    if (!redisAvailable) {
        // Fall back strictly to MongoDB user status on Redis outage (never fail open on restrictions)
        if (user.status === "suspended" || user.accountStatus === "suspended") {
            throw new ApiError(
                403,
                `Account suspended. Reference: ${user.statusRef || "N/A"}`,
                [],
                "",
                { code: "ACCOUNT_SUSPENDED", ref: user.statusRef || "" }
            )
        }
        if (user.accountStatus !== "active") {
            throw new ApiError(401, "Invalid or inactive user session")
        }
        let fallbackStatus = user.status || "active"
        let fallbackRef = user.statusRef || ""
        if (fallbackStatus !== "active" && user.statusUntil && Date.now() > new Date(user.statusUntil).getTime()) {
            await clearExpiredStatusInDb(user)
            fallbackStatus = "active"
            fallbackRef = ""
        }
        req.user = user
        req.userStatus = fallbackStatus
        req.userStatusRef = fallbackRef
        return next()
    }

    let effectiveStatus = redisBlock?.status || user.status || (user.accountStatus === "suspended" ? "suspended" : "active")
    let effectiveUntil = redisBlock?.until || user.statusUntil || null
    let effectiveRef = redisBlock?.ref || user.statusRef || ""

    if (effectiveStatus !== "active" && effectiveUntil && Date.now() > new Date(effectiveUntil).getTime()) {
        await clearExpiredStatusInDb(user)
        effectiveStatus = "active"
        effectiveRef = ""
    }

    if (effectiveStatus === "suspended" || user.accountStatus === "suspended") {
        throw new ApiError(
            403,
            `Your account is suspended. Reference code: ${effectiveRef || "N/A"}`,
            [],
            "",
            { code: "ACCOUNT_SUSPENDED", ref: effectiveRef }
        )
    }

    if (user.accountStatus !== "active") {
        throw new ApiError(401, "Invalid or inactive user session")
    }

    req.user = user
    req.userStatus = effectiveStatus
    req.userStatusRef = effectiveRef
    next()
})

export const blockRestricted = (req, res, next) => {
    const status = req.userStatus || req.user?.status
    if (status === "restricted") {
        const ref = req.userStatusRef || req.user?.statusRef || ""
        return next(
            new ApiError(
                403,
                `Your account is temporarily restricted from performing this action. Reference code: ${ref || "N/A"}`,
                [],
                "",
                { code: "ACCOUNT_RESTRICTED", ref }
            )
        )
    }
    next()
}

export const blockRestrictedIfLoggedIn = async (req, res, next) => {
    try {
        const authHeader = req.header("Authorization")
        const bearerToken = authHeader?.startsWith("Bearer ") ? authHeader.slice(7).trim() : ""
        const token = req.cookies?.accessToken || req.cookies?.token || bearerToken
        if (!token || token === "undefined" || token === "null") {
            return next()
        }
        const decoded = jwt.verify(token, process.env.ACCESS_TOKEN_SECRET)
        if (!decoded?._id) return next()

        req.optionalUser = {
            _id: String(decoded._id),
            role: decoded.role || "student"
        }

        await ConnectRedis()
        if (redisClient.isOpen) {
            const raw = await redisClient.get(`${BLOCK_USER_PREFIX}${decoded._id}`)
            if (raw) {
                let parsed
                try { parsed = JSON.parse(raw) } catch { parsed = { status: raw } }
                if (parsed.status === "suspended") {
                    return next(new ApiError(403, "Account suspended", [], "", { code: "ACCOUNT_SUSPENDED", ref: parsed.ref || "" }))
                }
                if (parsed.status === "restricted" && (!parsed.until || Date.now() <= new Date(parsed.until).getTime())) {
                    return next(new ApiError(403, "Account restricted", [], "", { code: "ACCOUNT_RESTRICTED", ref: parsed.ref || "" }))
                }
            }
        }
    } catch {
        // Fail open for unauthenticated/invalid optional tokens on public endpoints
    }
    return next()
}


export const authorizeRoles=(...allowedRoles)=>{
    return (req,res,next)=>{
        if(!req.user||!allowedRoles.includes(req.user.role)){
            throw new ApiError(403, "Access denied: Insufficient permissions")
        }
        next()
    }
}


export const verifyInternalSignatureOrAdmin = (req, res, next) => {
    const providedHeader = req.header("x-internal-signature")
    if (providedHeader) {
        const internalSecret = process.env.INTERNAL_API_KEY
        if (!internalSecret) {
            return next(new ApiError(401, "Internal authentication not configured"))
        }
        const providedHex = String(providedHeader).replace(/^sha256=/i, "").trim().toLowerCase()
        const rawBody = Buffer.isBuffer(req.rawBody) ? req.rawBody : Buffer.from("")
        const expectedHex = crypto
            .createHmac("sha256", internalSecret)
            .update(rawBody)
            .digest("hex")

        const providedBuf = Buffer.from(providedHex, "utf8")
        const expectedBuf = Buffer.from(expectedHex, "utf8")
        if (providedBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(providedBuf, expectedBuf)) {
            return next(new ApiError(401, "Invalid internal signature"))
        }

        req.isInternalService = true
        return next()
    }

    return verifyJWT(req, res, (jwtErr) => {
        if (jwtErr) return next(jwtErr)
        return authorizeRoles("admin")(req, res, next)
    })
}

export default{
    verifyJWT,
    blockRestricted,
    blockRestrictedIfLoggedIn,
    authorizeRoles,
    verifyInternalSignatureOrAdmin
}