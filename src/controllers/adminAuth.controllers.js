import Joi from "joi"
import Admin from "../models/admin.model.js"
import { ApiError, ApiResponse } from "../utils/apiHandler.js"
import asyncHandler from "../utils/asyncHandler.js"
import { extractClientIp } from "../utils/logSanitizer.js"
import { ADMIN_SESSION_COOKIE } from "../middlewares/adminAuth.middleware.js"
import {
    ABSOLUTE_MAX_MS,
    clearAdminLoginFailures,
    createAdminSession,
    deleteAdminSession,
    isAdminLoginLocked,
    recordAdminFailedLogin
} from "../services/adminSession.service.js"
import { requestStepUpOtp, verifyStepUpOtp, verifyStepUpPin } from "../services/stepUp.service.js"
import { recordAuthOrSystemAudit, withAudit } from "../services/audit.service.js"
import { connectLogDb } from "../config/logDb.js"
import { getAdminAuditModel } from "../models/log/adminAudit.model.js"
import { getAdminCache, setAdminCache } from "../services/adminCache.service.js"

const isSecureHttpsRequest = (req) =>
    process.env.NODE_ENV === "production" ||
    process.env.ADMIN_COOKIE_SECURE === "true" ||
    Boolean(process.env.RENDER) ||
    Boolean(req?.secure) ||
    String(req?.headers?.["x-forwarded-proto"] || "").toLowerCase().includes("https")

const adminCookieOptions = (req) => {
    const isProd = isSecureHttpsRequest(req)
    return {
        httpOnly: true,
        secure: isProd,
        sameSite: isProd ? "none" : "lax",
        path: "/api/v1/admin",
        maxAge: ABSOLUTE_MAX_MS
    }
}

const loginSchema = Joi.object({
    email: Joi.string().email().trim().lowercase().required(),
    password: Joi.string().min(1).max(200).required()
})

const stepUpRequestSchema = Joi.object({
    action: Joi.string().trim().required(),
    target: Joi.alternatives().try(Joi.object(), Joi.string()).required(),
    mode: Joi.string().valid("auto", "pin", "otp").optional()
})

const stepUpVerifySchema = Joi.alternatives().try(
    Joi.object({
        stepUpId: Joi.string().trim().required(),
        code: Joi.string().pattern(/^\d{6}$/).required()
    }),
    Joi.object({
        action: Joi.string().trim().required(),
        target: Joi.alternatives().try(Joi.object(), Joi.string()).required(),
        pin: Joi.string().pattern(/^\d{4,8}$/).required()
    })
)

export const adminLogin = asyncHandler(async (req, res) => {
    const { error, value } = loginSchema.validate(req.body)
    if (error) {
        throw new ApiError(400, "Invalid email or password format")
    }

    const { email, password } = value
    const ip = extractClientIp(req)

    const locked = await isAdminLoginLocked(email, ip)
    if (locked) {
        await recordAuthOrSystemAudit({
            req,
            actorType: "admin",
            adminEmail: email,
            action: "admin.login.locked",
            target: { type: "admin", id: email },
            status: "failed",
            error: "Login blocked due to active 15-minute lockout"
        })
        throw new ApiError(429, "Too many failed login attempts. Please try again later.")
    }

    const admin = await Admin.findOne({ email }).select("+passwordHash")
    const passwordOk = admin && admin.isActive ? await admin.verifyPassword(password) : false

    if (!admin || !admin.isActive || !passwordOk) {
        const failInfo = await recordAdminFailedLogin(email, ip)

        if (admin) {
            await Admin.updateOne(
                { _id: admin._id },
                {
                    $inc: { failedLogins: 1 },
                    ...(failInfo.triggeredLock ? { $set: { lockedUntil: new Date(Date.now() + 15 * 60 * 1000) } } : {})
                }
            ).catch(() => {})
        }

        await recordAuthOrSystemAudit({
            req,
            actorType: "admin",
            adminId: admin?._id || null,
            adminEmail: email,
            action: failInfo.triggeredLock ? "admin.login.lockout" : "admin.login.failed",
            target: { type: "admin", id: admin ? String(admin._id) : email },
            status: "failed",
            error: "Invalid credentials or inactive admin"
        })

        // Generic error message; never reveal whether email exists
        throw new ApiError(401, "Invalid credentials")
    }

    await clearAdminLoginFailures(email, ip)

    const { csrfToken, jwtToken, expiresAt } = await createAdminSession({
        adminId: admin._id,
        ip,
        userAgent: req.headers["user-agent"] || ""
    })

    await Admin.updateOne(
        { _id: admin._id },
        {
            $set: {
                failedLogins: 0,
                lockedUntil: null,
                lastLoginAt: new Date(),
                lastLoginIp: ip
            }
        }
    )

    await recordAuthOrSystemAudit({
        req,
        actorType: "admin",
        adminId: admin._id,
        adminEmail: admin.email,
        action: "admin.login.success",
        target: { type: "admin", id: String(admin._id) },
        status: "done"
    })

    res.cookie(ADMIN_SESSION_COOKIE, jwtToken, adminCookieOptions(req))

    return res.status(200).json(
        new ApiResponse(
            200,
            {
                admin: {
                    _id: admin._id,
                    email: admin.email,
                    name: admin.name,
                    isActive: admin.isActive,
                    lastLoginAt: new Date()
                },
                sessionToken: jwtToken,
                csrfToken,
                expiresAt
            },
            "Admin login successful"
        )
    )
})

export const adminLogout = asyncHandler(async (req, res) => {
    await deleteAdminSession(req.adminSessionId)

    await recordAuthOrSystemAudit({
        req,
        actorType: "admin",
        adminId: req.admin?._id || null,
        adminEmail: req.admin?.email || "",
        action: "admin.logout",
        target: { type: "admin", id: String(req.admin?._id || "") },
        status: "done"
    })

    const isProd = isSecureHttpsRequest(req)
    res.clearCookie(ADMIN_SESSION_COOKIE, {
        httpOnly: true,
        secure: isProd,
        sameSite: isProd ? "none" : "lax",
        path: "/api/v1/admin"
    })

    return res.status(200).json(new ApiResponse(200, {}, "Admin logged out successfully"))
})

export const getAdminMe = asyncHandler(async (req, res) => {
    return res.status(200).json(
        new ApiResponse(
            200,
            {
                admin: req.admin,
                csrfToken: req.adminSession?.csrfToken || null
            },
            "Admin session active"
        )
    )
})

export const requestStepUp = asyncHandler(async (req, res) => {
    const { error, value } = stepUpRequestSchema.validate(req.body)
    if (error) {
        throw new ApiError(400, error.details[0].message)
    }

    const result = await requestStepUpOtp({
        admin: req.admin,
        action: value.action,
        target: value.target,
        mode: value.mode || "auto",
        req
    })

    const message = result?.mode === "pin" ? "Enter admin security PIN" : "Step-up OTP sent"
    return res.status(200).json(new ApiResponse(200, result, message))
})

export const verifyStepUp = asyncHandler(async (req, res) => {
    const { error, value } = stepUpVerifySchema.validate(req.body)
    if (error) {
        throw new ApiError(400, error.details[0].message)
    }

    const result = value.pin
        ? await verifyStepUpPin({
            admin: req.admin,
            action: value.action,
            target: value.target,
            pin: value.pin,
            req
        })
        : await verifyStepUpOtp({
            admin: req.admin,
            stepUpId: value.stepUpId,
            code: value.code,
            req
        })

    return res.status(200).json(
        new ApiResponse(200, result, value.pin ? "Admin PIN verified" : "Step-up OTP verified")
    )
})

export const getAdminAuditLogs = asyncHandler(async (req, res) => {
    const {
        page = 1,
        limit = 25,
        adminId,
        adminEmail,
        action,
        targetType,
        targetId,
        status,
        from,
        to,
        refresh
    } = req.query

    const forceRefresh = refresh === "true"
    const cacheKey = `admin:cache:audit:${JSON.stringify({ page, limit, adminId, adminEmail, action, targetType, targetId, status, from, to })}`
    if (!forceRefresh) {
        const cached = await getAdminCache(cacheKey)
        if (cached) {
            return res.status(200).json(new ApiResponse(200, cached, "Admin audit logs fetched from cache"))
        }
    }

    await connectLogDb()
    const AdminAudit = getAdminAuditModel()

    const pageNum = Math.max(1, parseInt(page, 10) || 1)
    const limitNum = Math.max(1, Math.min(50, parseInt(limit, 10) || 25))
    const skip = (pageNum - 1) * limitNum

    const filter = {}
    if (adminId) filter.adminId = adminId
    if (adminEmail) filter.adminEmail = String(adminEmail).trim().toLowerCase()
    if (action) filter.action = String(action).trim()
    if (targetType) filter["target.type"] = String(targetType).trim()
    if (targetId) filter["target.id"] = String(targetId).trim()
    if (status) filter.status = String(status).trim()

    if (from || to) {
        filter.createdAt = {}
        if (from) filter.createdAt.$gte = new Date(from)
        if (to) filter.createdAt.$lte = new Date(to)
    }

    const [items, total] = await Promise.all([
        AdminAudit.find(filter)
            .sort({ createdAt: -1 })
            .skip(skip)
            .limit(limitNum)
            .lean(),
        AdminAudit.countDocuments(filter)
    ])

    const staleCutoffMs = Date.now() - 10 * 60 * 1000
    const enriched = items.map((doc) => {
        const isStalePending =
            doc.status === "pending" &&
            doc.createdAt &&
            new Date(doc.createdAt).getTime() < staleCutoffMs
        return {
            ...doc,
            ...(isStalePending || doc.status === "unknown"
                ? { resolutionNote: "unresolved, verify manually" }
                : {})
        }
    })

    const payload = {
        dataAsOf: new Date().toISOString(),
        items: enriched,
        pagination: {
            page: pageNum,
            limit: limitNum,
            totalItems: total,
            totalPages: Math.ceil(total / limitNum)
        }
    }
    await setAdminCache(cacheKey, payload, 20)

    return res.status(200).json(
        new ApiResponse(200, payload, "Admin audit logs fetched successfully")
    )
})

export const runSelfTestDangerous = asyncHandler(async (req, res) => {
    const target = req.stepUpTarget || req.body?.target || { type: "selftest", id: "default" }
    const reason = req.body?.reason || "Phase 2 step-up self-test"

    const { result, auditId } = await withAudit({
        req,
        action: "selftest.dangerous",
        target,
        reason,
        stepUp: true,
        getBefore: async () => ({ state: "unchanged" }),
        perform: async () => ({ testedAt: new Date().toISOString(), ok: true }),
        getAfter: async (resData) => ({ state: "unchanged", verified: resData.ok })
    })

    return res.status(200).json(
        new ApiResponse(200, { ...result, auditId }, "Step-up dangerous action self-test succeeded")
    )
})

export default {
    adminLogin,
    adminLogout,
    getAdminMe,
    requestStepUp,
    verifyStepUp,
    getAdminAuditLogs,
    runSelfTestDangerous
}
