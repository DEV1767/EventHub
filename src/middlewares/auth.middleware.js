import crypto from "crypto"
import jwt from "jsonwebtoken"
import User from "../models/user.models.js"
import redisClient, { ConnectRedis } from "../config/redis.js"
import { ApiError } from "../utils/apiHandler.js"
import asyncHandler from "../utils/asyncHandler.js"

const BLOCK_USER_PREFIX = "block:user:"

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
        await redisClient.del(`${BLOCK_USER_PREFIX}${user._id}`).catch(() => {})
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

    const user = await User.findById(decodeToken?._id).select("-password -refreshToken")
    if (!user) {
        throw new ApiError(401, "Invalid or inactive user session")
    }

    let redisBlock = null
    try {
        await ConnectRedis()
        if (redisClient.isOpen) {
            const raw = await redisClient.get(`${BLOCK_USER_PREFIX}${user._id}`)
            if (raw) {
                try {
                    redisBlock = JSON.parse(raw)
                } catch {
                    redisBlock = { status: raw, ref: user.statusRef || "" }
                }
            }
        }
    } catch (redisErr) {
        console.error("[auth] Redis block:user check failed:", redisErr?.message)
        // Fail open for restricted; fall back to already-loaded user doc for suspended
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
        req.user = user
        req.userStatus = "active"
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