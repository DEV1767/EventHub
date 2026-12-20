import Joi from "joi"
import mongoose from "mongoose"
import Event from "../models/event.models.js"
import Team from "../models/team.models.js"
import Expense from "../models/expense.models.js"
import User from "../models/user.models.js"
import Coordinator from "../models/coordinator.models.js"
import WalletTransaction from "../models/walletTransaction.models.js"
import { ApiError, ApiResponse } from "../utils/apiHandler.js"
import asyncHandler from "../utils/asyncHandler.js"
import { escapeRegex } from "../middlewares/sanitize.middleware.js"
import { withAudit } from "../services/audit.service.js"
import { connectLogDb } from "../config/logDb.js"
import { getAdminAuditModel } from "../models/log/adminAudit.model.js"
import { getRequestLogModel } from "../models/log/requestLog.model.js"
import { sendDirectEmail } from "../utils/email.js"
import { buildOtpEmailHtml, buildPasswordResetEmailHtml } from "../utils/emailTemplates.js"
import { qstashClient } from "../config/qstash.js"
import { recordEmailQueued } from "../services/emailLog.service.js"
import { generateRegistrationQR } from "../utils/qr.js"
import { deleteCache, deleteCachePattern, setCache } from "../utils/redis.helpers.js"
import { deletFromCloudinary } from "../utils/cloudinary.js"
import { invalidateEventRagCache } from "../services/nodeRagService.js"
import { invalidateAuthUserCache } from "../middlewares/auth.middleware.js"
import crypto from "crypto"
import {
    clearUserCache,
    generateStatusRef,
    getRecordImpactSummary,
    recomputeEventBudgetFromExpenses,
    recountEventRegistrations,
    setUserBlockInRedis
} from "../services/adminManagement.service.js"
import { getAdminCache, setAdminCache, invalidateAdminCacheByPrefix } from "../services/adminCache.service.js"
import { isRazorpayConfigured } from "../utils/razorpay.js"
import { ENABLE_TEAM_QUOTA_LOCK, calculateTeamPlatformFee } from "../utils/commission.js"

const MODEL_MAP = {
    events: { Model: Event, singular: "event", targetType: "event" },
    users: { Model: User, singular: "user", targetType: "user" },
    registrations: { Model: Team, singular: "registration", targetType: "registration" },
    expenses: { Model: Expense, singular: "expense", targetType: "expense" }
}

const FINANCIAL_FIELDS_BY_TYPE = {
    events: new Set(["registrationFee", "budget", "freeTeamLimit", "unlockedTeamQuota", "isSubscriptionFree", "commissionRatePercent"]),
    registrations: new Set(["paymentStatus", "registrationStatus", "amountPaid", "transactionId", "paymentMethod", "finalPayment"]),
    expenses: new Set(["approvalStatus", "approvedAmount", "requestedAmount", "paymentStatus", "settlementTransactionId"]),
    users: new Set(["isVerified"])
}

const PATCH_SCHEMAS = {
    events: Joi.object({
        title: Joi.string().trim().min(2).max(200),
        description: Joi.string().trim().max(5000),
        venue: Joi.string().trim().max(200),
        status: Joi.string().valid("Draft", "Upcoming", "Ongoing", "Completed", "Cancelled"),
        registrationStatus: Joi.string().valid("Upcoming", "Open", "Closed"),
        isPublished: Joi.boolean(),
        maxParticipants: Joi.number().integer().min(1),
        registrationFee: Joi.number().min(0),
        freeTeamLimit: Joi.number().integer().min(0).max(100000),
        unlockedTeamQuota: Joi.number().integer().min(0).max(100000),
        isSubscriptionFree: Joi.boolean(),
        commissionRatePercent: Joi.number().min(0).max(50),
        budget: Joi.object({
            totalAllocated: Joi.number().min(0),
            categories: Joi.array().items(
                Joi.object({
                    name: Joi.string().required(),
                    allocatedAmount: Joi.number().min(0).required(),
                    spentAmount: Joi.number().min(0),
                    otherCategoryDetails: Joi.string().allow("")
                })
            )
        }),
        updatedAt: Joi.date().required(),
        reason: Joi.string().trim().allow("")
    }).unknown(false),

    users: Joi.object({
        name: Joi.string().trim().min(2).max(120),
        collegename: Joi.string().trim().min(2).max(120),
        department: Joi.string().trim().allow("").max(100),
        role: Joi.string().valid("student", "organiser", "admin"),
        isVerified: Joi.boolean(),
        updatedAt: Joi.date().required(),
        reason: Joi.string().trim().allow("")
    }).unknown(false),

    registrations: Joi.object({
        teamName: Joi.string().trim().min(2).max(120),
        paymentStatus: Joi.string().valid("not_required", "pending", "verified", "rejected"),
        registrationStatus: Joi.string().valid("pending", "confirmed", "cancelled"),
        paymentMethod: Joi.string().valid("free", "razorpay", "manual_upi"),
        amountPaid: Joi.number().min(0),
        transactionId: Joi.string().trim().pattern(/^\d{12}$/).allow("", null),
        rejectionReason: Joi.string().trim().allow("").max(500),
        updatedAt: Joi.date().required(),
        reason: Joi.string().trim().allow("")
    }).unknown(false),

    expenses: Joi.object({
        title: Joi.string().trim().min(2).max(200),
        approvalStatus: Joi.string().valid("pending", "approved", "rejected"),
        requestedAmount: Joi.number().min(0),
        approvedAmount: Joi.number().min(0),
        paymentStatus: Joi.string().valid("not_paid", "processing", "paid"),
        settlementTransactionId: Joi.string().trim().allow("", null),
        rejectionReason: Joi.string().trim().allow("").max(500),
        updatedAt: Joi.date().required(),
        reason: Joi.string().trim().allow("")
    }).unknown(false)
}

const resolveTypeMeta = (rawType) => {
    const meta = MODEL_MAP[String(rawType || "").toLowerCase()]
    if (!meta) {
        throw new ApiError(400, "Invalid resource type. Must be events, users, registrations, or expenses.")
    }
    return meta
}

export const detectPatchSensitiveRequirement = (req) => {
    const type = String(req.params?.type || "").toLowerCase()
    const bodyKeys = Object.keys(req.body || {})
    if (type === "users" && bodyKeys.includes("role")) {
        return "user.role.change"
    }
    const finFields = FINANCIAL_FIELDS_BY_TYPE[type]
    if (finFields && bodyKeys.some((k) => finFields.has(k))) {
        return "financial.override"
    }
    return null
}

export const globalAdminSearch = asyncHandler(async (req, res) => {
    const q = String(req.query.q || "").trim()
    if (!q) {
        return res.status(200).json(
            new ApiResponse(200, { events: [], users: [], registrations: [], expenses: [] }, "Empty search query")
        )
    }

    const escaped = escapeRegex(q)
    const prefixRegex = new RegExp(`^${escaped}`, "i")
    const isId = mongoose.isValidObjectId(q)
    const objId = isId ? new mongoose.Types.ObjectId(q) : null

    const [events, users, registrations, expenses] = await Promise.all([
        Event.find({
            $or: [{ title: prefixRegex }, ...(objId ? [{ _id: objId }] : [])]
        })
            .setOptions({ withDeleted: true })
            .select("title collegename status startDate registeredCount maxParticipants isDeleted")
            .limit(20)
            .lean(),
        User.find({
            $or: [
                { email: prefixRegex },
                { name: prefixRegex },
                { statusRef: q.toUpperCase() },
                ...(objId ? [{ _id: objId }] : [])
            ]
        })
            .setOptions({ withDeleted: true })
            .select("name email role collegename status accountStatus statusRef isDeleted")
            .limit(20)
            .lean(),
        Team.find({
            $or: [
                { teamName: prefixRegex },
                { transactionId: q },
                ...(objId ? [{ _id: objId }] : [])
            ]
        })
            .setOptions({ withDeleted: true })
            .select("teamName eventId registrationStatus paymentStatus transactionId amountPaid isDeleted")
            .limit(20)
            .lean(),
        Expense.find({
            $or: [
                { title: prefixRegex },
                { settlementTransactionId: q },
                ...(objId ? [{ _id: objId }] : [])
            ]
        })
            .setOptions({ withDeleted: true })
            .select("title eventId approvalStatus paymentStatus requestedAmount approvedAmount isDeleted")
            .limit(20)
            .lean()
    ])

    return res.status(200).json(
        new ApiResponse(200, { events, users, registrations, expenses }, "Global search completed")
    )
})

export const listAdminRecords = asyncHandler(async (req, res) => {
    const typeKey = String(req.params.type || "").toLowerCase()
    const { Model } = resolveTypeMeta(typeKey)

    const { q, status, includeDeleted = "false", cursor, limit = 25, eventId, needsReview } = req.query
    const limitNum = Math.max(1, Math.min(50, parseInt(limit, 10) || 25))
    const showDeleted = includeDeleted === "true"
    const forceRefresh = req.query.refresh === "true"
    const cacheKey = `admin:cache:mgmt:list:${typeKey}:${JSON.stringify({
        q: String(q || "").trim(),
        status: status || "",
        includeDeleted,
        onlyDeleted: req.query.onlyDeleted || "false",
        cursor: cursor || "",
        limit: limitNum,
        eventId: eventId || "",
        needsReview: needsReview || ""
    })}`

    if (!forceRefresh) {
        const cached = await getAdminCache(cacheKey)
        if (cached) {
            return res.status(200).json(new ApiResponse(200, cached, `${typeKey} list fetched`))
        }
    }

    const filter = {}
    if (showDeleted === false) {
        filter.isDeleted = { $ne: true }
    } else if (req.query.onlyDeleted === "true") {
        filter.isDeleted = true
    }

    if (eventId && mongoose.isValidObjectId(eventId)) {
        filter.eventId = new mongoose.Types.ObjectId(eventId)
    }
    if (needsReview === "true" && typeKey === "users") {
        filter.needsReview = true
    }
    if (status) {
        if (typeKey === "events") filter.status = status
        else if (typeKey === "users") filter.status = status
        else if (typeKey === "registrations") filter.registrationStatus = status
        else if (typeKey === "expenses") filter.approvalStatus = status
    }

    if (q && String(q).trim()) {
        const cleanQ = String(q).trim()
        const prefix = new RegExp(`^${escapeRegex(cleanQ)}`, "i")
        if (typeKey === "events") filter.$or = [{ title: prefix }]
        else if (typeKey === "users") filter.$or = [{ email: prefix }, { name: prefix }, { statusRef: cleanQ.toUpperCase() }]
        else if (typeKey === "registrations") filter.$or = [{ teamName: prefix }, { transactionId: cleanQ }]
        else if (typeKey === "expenses") filter.$or = [{ title: prefix }, { settlementTransactionId: cleanQ }]
    }

    if (cursor && mongoose.isValidObjectId(cursor)) {
        filter._id = { $lt: new mongoose.Types.ObjectId(cursor) }
    }

    const docs = await Model.find(filter)
        .setOptions({ withDeleted: true })
        .sort({ _id: -1 })
        .limit(limitNum + 1)
        .lean()

    const hasMore = docs.length > limitNum
    const items = hasMore ? docs.slice(0, limitNum) : docs
    const nextCursor = hasMore ? String(items[items.length - 1]._id) : null
    const payload = { items, nextCursor, hasMore }

    await setAdminCache(cacheKey, payload)

    return res.status(200).json(
        new ApiResponse(200, payload, `${typeKey} list fetched`)
    )
})

export const getAdminRecordDetail = asyncHandler(async (req, res) => {
    const typeKey = String(req.params.type || "").toLowerCase()
    const { Model, targetType } = resolveTypeMeta(typeKey)
    const { id } = req.params

    if (!mongoose.isValidObjectId(id)) {
        throw new ApiError(400, "Invalid record ID")
    }

    const forceRefresh = req.query.refresh === "true"
    const cacheKey = `admin:cache:mgmt:detail:${typeKey}:${id}`
    if (!forceRefresh) {
        const cached = await getAdminCache(cacheKey)
        if (cached) {
            return res.status(200).json(new ApiResponse(200, cached, "Record detail fetched"))
        }
    }

    const record = await Model.findById(id).setOptions({ withDeleted: true }).lean()
    if (!record) {
        throw new ApiError(404, "Record not found")
    }

    await connectLogDb()
    const AdminAudit = getAdminAuditModel()
    const auditHistory = await AdminAudit.find({
        "target.type": targetType,
        "target.id": String(id)
    })
        .sort({ createdAt: -1 })
        .limit(30)
        .lean()

    let related = {}
    if (typeKey === "events") {
        const [registrations, expenses, coordinators] = await Promise.all([
            Team.find({ eventId: id }).setOptions({ withDeleted: true }).limit(50).lean(),
            Expense.find({ eventId: id }).setOptions({ withDeleted: true }).limit(50).lean(),
            Coordinator.find({ eventId: id }).populate("userId", "name email").lean()
        ])
        related = { registrations, expenses, coordinators }
    } else if (typeKey === "users") {
        const RequestLog = getRequestLogModel()
        const [registrations, recentRequests, walletTransactions] = await Promise.all([
            Team.find({ leaderId: id }).setOptions({ withDeleted: true }).limit(25).lean(),
            RequestLog.find({ userId: new mongoose.Types.ObjectId(id) })
                .sort({ timestamp: -1 })
                .limit(30)
                .lean(),
            WalletTransaction.find({ userId: id })
                .populate("eventId", "title")
                .sort({ createdAt: -1 })
                .limit(25)
                .lean()
        ])
        related = { registrations, recentRequests, walletTransactions }
    } else if (typeKey === "registrations") {
        const [event, leader] = await Promise.all([
            Event.findById(record.eventId).setOptions({ withDeleted: true }).select("title venue startDate registrationFee").lean(),
            User.findById(record.leaderId).setOptions({ withDeleted: true }).select("name email status").lean()
        ])
        related = { event, leader }
    } else if (typeKey === "expenses") {
        const [event, coordinator] = await Promise.all([
            Event.findById(record.eventId).setOptions({ withDeleted: true }).select("title budget").lean(),
            User.findById(record.coordinatorId).setOptions({ withDeleted: true }).select("name email status").lean()
        ])
        related = { event, coordinator }
    }

    const payload = { record, related, auditHistory }
    await setAdminCache(cacheKey, payload, 30)

    return res.status(200).json(
        new ApiResponse(200, payload, "Record detail fetched")
    )
})

export const getAdminRecordImpact = asyncHandler(async (req, res) => {
    const typeKey = String(req.params.type || "").toLowerCase()
    resolveTypeMeta(typeKey)
    const { id } = req.params

    const impact = await getRecordImpactSummary(typeKey, id)
    if (!impact) {
        throw new ApiError(404, "Record not found")
    }

    return res.status(200).json(new ApiResponse(200, impact, "Impact summary calculated"))
})

export const patchAdminRecord = asyncHandler(async (req, res) => {
    const { type, id } = req.params
    const typeKey = String(type || "").toLowerCase()
    const { Model, targetType } = resolveTypeMeta(typeKey)

    if (!mongoose.isValidObjectId(id)) {
        throw new ApiError(400, "Invalid record ID")
    }

    const { error, value } = PATCH_SCHEMAS[typeKey].validate(req.body)
    if (error) {
        throw new ApiError(400, error.details[0].message)
    }

    const { updatedAt, reason = "", ...updates } = value
    const sensitiveAction = detectPatchSensitiveRequirement(req)
    if (sensitiveAction === "financial.override" && !reason.trim()) {
        throw new ApiError(400, "Reason is mandatory for financial overrides")
    }

    if (Object.keys(updates).length === 0) {
        throw new ApiError(400, "No editable fields provided")
    }

    const existing = await Model.findById(id).setOptions({ withDeleted: true }).lean()
    if (!existing) {
        throw new ApiError(404, "Record not found")
    }

    const clientUpdatedAt = new Date(updatedAt).getTime()
    const serverUpdatedAt = new Date(existing.updatedAt).getTime()
    if (Math.abs(clientUpdatedAt - serverUpdatedAt) > 1000) {
        return res.status(409).json({
            success: false,
            statusCode: 409,
            code: "CONFLICT_STALE_EDIT",
            requestId: req.requestId || null,
            message: "Record was modified since you loaded it. Refresh and try again.",
            data: { current: existing }
        })
    }

    const auditAction = sensitiveAction || "record.update"

    const { result, auditId } = await withAudit({
        req,
        action: auditAction,
        target: { type: targetType, id },
        reason,
        stepUp: Boolean(sensitiveAction),
        getBefore: async () => existing,
        perform: async () => {
            if (typeKey === "registrations" && updates.transactionId) {
                const dup = await Team.findOne({
                    _id: { $ne: id },
                    transactionId: updates.transactionId
                }).setOptions({ withDeleted: true }).lean()
                if (dup) {
                    throw new ApiError(400, "Duplicate transactionId already exists")
                }
            }

            if (sensitiveAction === "financial.override" && (typeKey === "registrations" || typeKey === "expenses")) {
                updates.adminOverride = {
                    adminId: req.admin._id,
                    at: new Date(),
                    reason: reason.trim()
                }
            }

            const updated = await Model.findByIdAndUpdate(
                id,
                { $set: updates },
                { new: true, runValidators: true, withDeleted: true }
            ).lean()

            if (typeKey === "expenses") {
                await recomputeEventBudgetFromExpenses(updated.eventId)
            } else if (typeKey === "registrations") {
                await recountEventRegistrations(updated.eventId)
            } else if (typeKey === "users") {
                await clearUserCache(id)
            }

            return updated
        },
        getAfter: async (doc) => doc
    })

    await invalidateAdminCacheByPrefix("admin:cache:mgmt:")
    return res.status(200).json(new ApiResponse(200, { record: result, auditId }, "Record updated successfully"))
})

export const softDeleteAdminRecord = asyncHandler(async (req, res) => {
    const typeKey = String(req.params.type || "").toLowerCase()
    const { Model, singular, targetType } = resolveTypeMeta(typeKey)
    const { id } = req.params
    const reason = String(req.body?.reason || "").trim()

    if (!mongoose.isValidObjectId(id)) throw new ApiError(400, "Invalid record ID")
    if (!reason) throw new ApiError(400, "Delete reason is mandatory")

    const action = `${singular}.delete`

    const { result, auditId } = await withAudit({
        req,
        action,
        target: { type: targetType, id },
        reason,
        stepUp: true,
        getBefore: async () => await Model.findById(id).setOptions({ withDeleted: true }).lean(),
        perform: async () => {
            const doc = await Model.findById(id).setOptions({ withDeleted: true })
            if (!doc) throw new ApiError(404, "Record not found")
            if (doc.isDeleted) throw new ApiError(400, "Record is already soft-deleted")

            doc.isDeleted = true
            doc.deletedAt = new Date()
            doc.deletedBy = req.admin._id
            doc.deleteReason = reason
            doc.purgeAt = typeKey === "events" ? new Date(Date.now() + 3 * 24 * 60 * 60 * 1000) : null

            if (typeKey === "users") {
                const ref = doc.statusRef || generateStatusRef("DEL")
                doc.status = "suspended"
                doc.accountStatus = "suspended"
                doc.statusReason = `Account deleted: ${reason}`
                doc.statusSource = "admin"
                doc.statusChangedBy = req.admin._id
                doc.statusChangedAt = new Date()
                doc.statusRef = ref
                doc.refreshToken = undefined
                doc.tokensValidAfter = new Date()
            }

            await doc.save({ validateBeforeSave: false })

            if (typeKey === "events") {
                const cascadePatch = {
                    $set: {
                        isDeleted: true,
                        deletedAt: doc.deletedAt,
                        deletedBy: req.admin._id,
                        deleteReason: "Parent event deleted",
                        purgeAt: doc.purgeAt
                    }
                }
                await Promise.all([
                    Team.updateMany({ eventId: id, isDeleted: { $ne: true } }, cascadePatch).setOptions({ withDeleted: true }),
                    Expense.updateMany({ eventId: id, isDeleted: { $ne: true } }, cascadePatch).setOptions({ withDeleted: true }),
                    Coordinator.updateMany({ eventId: id, isDeleted: { $ne: true } }, cascadePatch).setOptions({ withDeleted: true }),
                    deleteCache(`event:${id}`),
                    deleteCache(`events:${doc.collegename}`),
                    deleteCachePattern("events:*")
                ])
                invalidateEventRagCache(id).catch(() => {})
            } else if (typeKey === "users") {
                await setUserBlockInRedis({ userId: id, status: "suspended", ref: doc.statusRef })
                await clearUserCache(id)
            } else if (typeKey === "registrations") {
                await recountEventRegistrations(doc.eventId)
            } else if (typeKey === "expenses") {
                await recomputeEventBudgetFromExpenses(doc.eventId)
            }

            return doc.toObject()
        },
        getAfter: async (doc) => doc
    })

    await invalidateAdminCacheByPrefix("admin:cache:mgmt:")
    return res.status(200).json(new ApiResponse(200, { record: result, auditId }, "Record soft-deleted"))
})

export const restoreAdminRecord = asyncHandler(async (req, res) => {
    const typeKey = String(req.params.type || "").toLowerCase()
    const { Model, targetType } = resolveTypeMeta(typeKey)
    const { id } = req.params
    const reason = String(req.body?.reason || "Restored by admin").trim()

    if (!mongoose.isValidObjectId(id)) throw new ApiError(400, "Invalid record ID")

    const { result, auditId } = await withAudit({
        req,
        action: "record.restore",
        target: { type: targetType, id },
        reason,
        stepUp: false,
        getBefore: async () => await Model.findById(id).setOptions({ withDeleted: true }).lean(),
        perform: async () => {
            const doc = await Model.findById(id).setOptions({ withDeleted: true })
            if (!doc) throw new ApiError(404, "Record not found")
            if (!doc.isDeleted) throw new ApiError(400, "Record is not deleted")

            if (typeKey === "registrations") {
                const event = await Event.findById(doc.eventId).setOptions({ withDeleted: true }).lean()
                if (!event || event.isDeleted) {
                    throw new ApiError(409, "Cannot restore registration because parent event is missing or deleted")
                }
                const currentCount = await Team.countDocuments({
                    eventId: event._id,
                    registrationStatus: { $ne: "cancelled" }
                })
                if (currentCount >= event.maxParticipants && doc.registrationStatus !== "cancelled") {
                    throw new ApiError(409, `Cannot restore registration: event capacity (${event.maxParticipants}) is full`)
                }
            }

            doc.isDeleted = false
            doc.deletedAt = null
            doc.deletedBy = null
            doc.deleteReason = ""
            doc.purgeAt = null

            if (typeKey === "users") {
                doc.status = "active"
                doc.accountStatus = "active"
                doc.statusReason = ""
                doc.statusUntil = null
                doc.statusRef = ""
            }

            await doc.save({ validateBeforeSave: false })

            if (typeKey === "events") {
                const restorePatch = {
                    $set: {
                        isDeleted: false,
                        deletedAt: null,
                        deletedBy: null,
                        deleteReason: "",
                        purgeAt: null
                    }
                }
                await Promise.all([
                    Team.updateMany({ eventId: id, deleteReason: "Parent event deleted" }, restorePatch).setOptions({ withDeleted: true }),
                    Expense.updateMany({ eventId: id, deleteReason: "Parent event deleted" }, restorePatch).setOptions({ withDeleted: true }),
                    Coordinator.updateMany({ eventId: id, deleteReason: "Parent event deleted" }, restorePatch).setOptions({ withDeleted: true }),
                    deleteCache(`event:${id}`),
                    deleteCache(`events:${doc.collegename}`),
                    deleteCachePattern("events:*")
                ])
                await recountEventRegistrations(id).catch(() => {})
                invalidateEventRagCache(id).catch(() => {})
            } else if (typeKey === "users") {
                await setUserBlockInRedis({ userId: id, status: "active" })
                await clearUserCache(id)
            } else if (typeKey === "registrations") {
                await recountEventRegistrations(doc.eventId)
            } else if (typeKey === "expenses") {
                await recomputeEventBudgetFromExpenses(doc.eventId)
            }

            return doc.toObject()
        },
        getAfter: async (doc) => doc
    })

    await invalidateAdminCacheByPrefix("admin:cache:mgmt:")
    return res.status(200).json(new ApiResponse(200, { record: result, auditId }, "Record restored"))
})

export const purgeAdminRecord = asyncHandler(async (req, res) => {
    const typeKey = String(req.params.type || "").toLowerCase()
    const { Model, singular, targetType } = resolveTypeMeta(typeKey)
    const { id } = req.params
    const reason = String(req.body?.reason || "").trim()

    if (!mongoose.isValidObjectId(id)) throw new ApiError(400, "Invalid record ID")
    if (!reason) throw new ApiError(400, "Purge reason is mandatory")

    const action = `${singular}.purge`

    const { result, auditId } = await withAudit({
        req,
        action,
        target: { type: targetType, id },
        reason,
        stepUp: true,
        getBefore: async () => await Model.findById(id).setOptions({ withDeleted: true }).lean(),
        perform: async () => {
            const doc = await Model.findById(id).setOptions({ withDeleted: true }).lean()
            if (!doc) throw new ApiError(404, "Record not found")
            if (!doc.isDeleted && req.body?.direct !== true) {
                throw new ApiError(409, "Permanent purge is allowed only after soft delete")
            }

            if (typeKey === "registrations") {
                if (doc.transactionId || doc.registrationStatus === "confirmed" || doc.paymentStatus === "verified") {
                    throw new ApiError(409, "Cannot purge a confirmed or paid registration with financial records (FR-06/NFR-05)")
                }
            }

            if (typeKey === "expenses") {
                if (doc.approvalStatus === "approved" || doc.paymentStatus === "paid") {
                    throw new ApiError(409, "Cannot purge an approved or paid expense record (NFR-05)")
                }
            }

            await Model.deleteOne({ _id: id })
            if (typeKey === "events") {
                if (doc.banner?.public_id) {
                    await deletFromCloudinary(doc.banner.public_id).catch(() => {})
                }
                await Promise.all([
                    Team.deleteMany({ eventId: id }).setOptions({ withDeleted: true }),
                    Expense.deleteMany({ eventId: id }).setOptions({ withDeleted: true }),
                    Coordinator.deleteMany({ eventId: id }).setOptions({ withDeleted: true }),
                    deleteCache(`event:${id}`),
                    deleteCache(`events:${doc.collegename}`),
                    deleteCachePattern("events:*")
                ])
                invalidateEventRagCache(id).catch(() => {})
            } else if (typeKey === "users") {
                await setUserBlockInRedis({ userId: id, status: "active" })
                await clearUserCache(id)
            } else if (typeKey === "registrations") {
                await recountEventRegistrations(doc.eventId)
            } else if (typeKey === "expenses") {
                await recomputeEventBudgetFromExpenses(doc.eventId)
            }
            return { purged: true, id }
        },
        getAfter: async (r) => r
    })

    await invalidateAdminCacheByPrefix("admin:cache:mgmt:")
    return res.status(200).json(new ApiResponse(200, { ...result, auditId }, "Record permanently purged"))
})

export const executeBulkAdminAction = asyncHandler(async (req, res) => {
    const { type, operation, ids, reason = "" } = req.body || {}
    const typeKey = String(type || "").toLowerCase()
    const { Model, targetType } = resolveTypeMeta(typeKey)

    if (!Array.isArray(ids) || ids.length === 0 || ids.length > 100) {
        throw new ApiError(400, "ids must be a non-empty array of at most 100 items")
    }
    if (!["delete", "restore", "suspend", "unsuspend"].includes(operation)) {
        throw new ApiError(400, "Unsupported bulk operation")
    }
    if (operation === "delete" && !String(reason).trim()) {
        throw new ApiError(400, "Reason is mandatory for bulk delete")
    }

    const actionKey = `bulk.${typeKey}.${operation}`
    const results = []

    for (const id of ids) {
        if (!mongoose.isValidObjectId(id)) {
            results.push({ id, ok: false, error: "Invalid ObjectId" })
            continue
        }
        try {
            const { auditId } = await withAudit({
                req,
                action: actionKey,
                target: { type: targetType, id: String(id) },
                reason: String(reason || `Bulk ${operation}`),
                stepUp: true,
                getBefore: async () => await Model.findById(id).setOptions({ withDeleted: true }).lean(),
                perform: async () => {
                    const doc = await Model.findById(id).setOptions({ withDeleted: true })
                    if (!doc) throw new ApiError(404, "Not found")

                    if (operation === "delete") {
                        doc.isDeleted = true
                        doc.deletedAt = new Date()
                        doc.deletedBy = req.admin._id
                        doc.deleteReason = reason
                        if (typeKey === "users") {
                            doc.status = "suspended"
                            doc.accountStatus = "suspended"
                            doc.refreshToken = undefined
                            doc.tokensValidAfter = new Date()
                            doc.statusRef = doc.statusRef || generateStatusRef("BLK")
                            await setUserBlockInRedis({ userId: id, status: "suspended", ref: doc.statusRef })
                        }
                        await doc.save({ validateBeforeSave: false })
                    } else if (operation === "restore") {
                        doc.isDeleted = false
                        doc.deletedAt = null
                        doc.deletedBy = null
                        doc.deleteReason = ""
                        await doc.save({ validateBeforeSave: false })
                    } else if (operation === "suspend" && typeKey === "users") {
                        const ref = generateStatusRef("SUS")
                        doc.status = "suspended"
                        doc.accountStatus = "suspended"
                        doc.statusReason = reason || "Bulk suspended"
                        doc.statusRef = ref
                        doc.refreshToken = undefined
                        doc.tokensValidAfter = new Date()
                        await doc.save({ validateBeforeSave: false })
                        await setUserBlockInRedis({ userId: id, status: "suspended", ref })
                    } else if (operation === "unsuspend" && typeKey === "users") {
                        doc.status = "active"
                        doc.accountStatus = "active"
                        doc.statusReason = ""
                        doc.statusUntil = null
                        doc.statusRef = ""
                        await doc.save({ validateBeforeSave: false })
                        await setUserBlockInRedis({ userId: id, status: "active" })
                    }

                    if (typeKey === "registrations") await recountEventRegistrations(doc.eventId)
                    if (typeKey === "expenses") await recomputeEventBudgetFromExpenses(doc.eventId)
                    if (typeKey === "users") await clearUserCache(id)
                    return doc.toObject()
                },
                getAfter: async (doc) => doc
            })
            results.push({ id, ok: true, auditId })
        } catch (err) {
            results.push({ id, ok: false, error: err?.message || "Failed" })
        }
    }

    await invalidateAdminCacheByPrefix("admin:cache:mgmt:")
    return res.status(200).json(new ApiResponse(200, { results }, "Bulk action completed"))
})

const changeUserStatusHandler = (targetStatus) =>
    asyncHandler(async (req, res) => {
        const { id } = req.params
        const { reason = "", until = null } = req.body || {}

        if (!mongoose.isValidObjectId(id)) throw new ApiError(400, "Invalid user ID")
        if (targetStatus !== "active" && !String(reason).trim()) {
            throw new ApiError(400, "Reason is required when suspending or restricting a user")
        }

        const actionMap = {
            suspended: "user.suspend",
            restricted: "user.restrict",
            active: "user.unsuspend"
        }

        const statusUntil = until ? new Date(until) : null
        const ref = targetStatus === "active" ? "" : generateStatusRef(targetStatus === "suspended" ? "SUS" : "RST")

        const { result, auditId } = await withAudit({
            req,
            action: actionMap[targetStatus],
            target: { type: "user", id },
            reason: String(reason || ""),
            stepUp: false,
            getBefore: async () => await User.findById(id).setOptions({ withDeleted: true }).lean(),
            perform: async () => {
                const user = await User.findById(id).setOptions({ withDeleted: true })
                if (!user) throw new ApiError(404, "User not found")

                user.status = targetStatus
                user.accountStatus = targetStatus === "suspended" ? "suspended" : "active"
                user.statusReason = targetStatus === "active" ? "" : String(reason).trim()
                user.statusUntil = targetStatus === "active" ? null : statusUntil
                user.statusChangedBy = req.admin._id
                user.statusSource = "admin"
                user.statusChangedAt = new Date()
                user.statusRef = ref
                if (targetStatus === "suspended") {
                    user.refreshToken = undefined
                    user.tokensValidAfter = new Date()
                }

                await user.save({ validateBeforeSave: false })
                await setUserBlockInRedis({ userId: id, status: targetStatus, until: statusUntil, ref })
                await clearUserCache(id)
                return user.toObject()
            },
            getAfter: async (u) => u
        })

        await invalidateAdminCacheByPrefix("admin:cache:mgmt:")
        return res.status(200).json(
            new ApiResponse(200, { user: result, ref, auditId }, `User status updated to ${targetStatus}`)
        )
    })

export const suspendUser = changeUserStatusHandler("suspended")
export const restrictUser = changeUserStatusHandler("restricted")
export const unsuspendUser = changeUserStatusHandler("active")

export const forceLogoutUser = asyncHandler(async (req, res) => {
    const { id } = req.params
    if (!mongoose.isValidObjectId(id)) throw new ApiError(400, "Invalid user ID")

    const { result, auditId } = await withAudit({
        req,
        action: "user.forceLogout",
        target: { type: "user", id },
        reason: req.body?.reason || "Forced logout by admin",
        stepUp: false,
        getBefore: async () => ({ hasRefreshToken: Boolean((await User.findById(id).select("+refreshToken").lean())?.refreshToken) }),
        perform: async () => {
            const updated = await User.findByIdAndUpdate(
                id,
                { $unset: { refreshToken: 1 }, $set: { tokensValidAfter: new Date() } },
                { new: true }
            ).lean()
            if (!updated) throw new ApiError(404, "User not found")
            await invalidateAuthUserCache(id)
            await clearUserCache(id)
            return { forcedLogout: true, id }
        },
        getAfter: async (r) => r
    })

    await invalidateAdminCacheByPrefix("admin:cache:mgmt:")
    return res.status(200).json(new ApiResponse(200, { ...result, auditId }, "User refresh token cleared"))
})

export const resendUserVerification = asyncHandler(async (req, res) => {
    const { id } = req.params
    if (!mongoose.isValidObjectId(id)) throw new ApiError(400, "Invalid user ID")

    const user = await User.findById(id).lean()
    if (!user) throw new ApiError(404, "User not found")

    const otp = String(crypto.randomInt(100000, 1000000))
    const hash = crypto
        .createHmac("sha256", process.env.ACCESS_TOKEN_SECRET)
        .update(`${String(user.email).toLowerCase().trim()}:${otp}`)
        .digest("hex")
    await setCache(`otp:${user.email}`, hash, 300)

    const emailRes = await sendDirectEmail({
        to: user.email,
        subject: "EventHub Account Verification OTP",
        html: buildOtpEmailHtml({ otp, expiryMinutes: 5 }),
        telemetry: { type: "OTP_SENT", requestId: req.requestId || "", refType: "user", refId: id }
    })

    return res.status(200).json(
        new ApiResponse(200, { sent: Boolean(emailRes?.success) }, "Verification email triggered")
    )
})

export const triggerUserPasswordReset = asyncHandler(async (req, res) => {
    const { id } = req.params
    if (!mongoose.isValidObjectId(id)) throw new ApiError(400, "Invalid user ID")

    const user = await User.findById(id)
    if (!user) throw new ApiError(404, "User not found")

    const resetToken = user.generateTemporaryToken()
    await user.save({ validateBeforeSave: false })

    const frontendBase = String(process.env.FRONTEND_URL || process.env.CORS_ORIGIN || "http://localhost:5173")
        .split(",")[0]
        .trim()
        .replace(/\/$/, "")
    const resetUrl = `${frontendBase}/reset-password/${resetToken}`

    const emailRes = await sendDirectEmail({
        to: user.email,
        subject: "EventHub Password Reset Request",
        html: buildPasswordResetEmailHtml({ resetUrl, expiryMinutes: 20 }),
        telemetry: { type: "PASSWORD_RESET", requestId: req.requestId || "", refType: "user", refId: id }
    })

    return res.status(200).json(
        new ApiResponse(200, { sent: Boolean(emailRes?.success) }, "Password reset email triggered")
    )
})

export const confirmStuckRegistration = asyncHandler(async (req, res) => {
    const { id } = req.params
    const reason = String(req.body?.reason || "Confirmed stuck pending registration").trim()
    if (!mongoose.isValidObjectId(id)) throw new ApiError(400, "Invalid registration ID")

    const { result, auditId } = await withAudit({
        req,
        action: "registration.confirmStuck",
        target: { type: "registration", id },
        reason,
        stepUp: false,
        getBefore: async () => await Team.findById(id).lean(),
        perform: async () => {
            const team = await Team.findById(id).populate("eventId", "title venue startDate").populate("leaderId", "name email")
            if (!team) throw new ApiError(404, "Registration not found")

            team.registrationStatus = "confirmed"
            if (team.paymentMethod !== "free") {
                team.paymentStatus = "verified"
                team.verifiedAt = team.verifiedAt || new Date()
            }
            team.adminOverride = {
                adminId: req.admin._id,
                at: new Date(),
                reason
            }
            if (!team.qrCode) {
                const regNo = team.registrationNumber || team._id.toString()
                team.qrCode = await generateRegistrationQR(team._id, regNo, team.eventId?._id || team.eventId)
            }
            await team.save()

            if (team.leaderId?.email && process.env.QSTASH_TOKEN && process.env.APP_URL) {
                const dedupeId = `confirm-stuck-${team._id}-${Math.floor(Date.now() / 60000)}`
                const payload = {
                    type: "REGISTRATION_CONFIRMED",
                    refType: "registration",
                    refId: String(team._id),
                    data: {
                        userEmail: team.leaderId.email,
                        userName: team.leaderId.name,
                        eventTitle: team.eventId?.title || "Event",
                        registrationNumber: team.registrationNumber,
                        teamName: team.teamName,
                        paymentStatus: team.paymentStatus,
                        registrationStatus: team.registrationStatus,
                        venue: team.eventId?.venue || "",
                        startDate: team.eventId?.startDate,
                        members: team.members || [],
                        teamId: String(team._id),
                        eventId: String(team.eventId?._id || team.eventId || "")
                    }
                }
                const pub = await qstashClient.publishJSON({
                    url: `${process.env.APP_URL.replace(/\/$/, "")}/api/v1/webhooks/notifications`,
                    body: payload,
                    deduplicationId: dedupeId
                }).catch(() => null)
                if (pub?.messageId) {
                    await recordEmailQueued({
                        type: "REGISTRATION_CONFIRMED",
                        to: team.leaderId.email,
                        messageId: pub.messageId,
                        requestId: req.requestId || "",
                        refType: "registration",
                        refId: String(team._id)
                    })
                }
            }

            return team.toObject()
        },
        getAfter: async (doc) => doc
    })

    await invalidateAdminCacheByPrefix("admin:cache:mgmt:")
    return res.status(200).json(new ApiResponse(200, { registration: result, auditId }, "Stuck registration confirmed"))
})

export const recountEventTeamsHandler = asyncHandler(async (req, res) => {
    const { id } = req.params
    if (!mongoose.isValidObjectId(id)) throw new ApiError(400, "Invalid event ID")

    const { result, auditId } = await withAudit({
        req,
        action: "event.recount",
        target: { type: "event", id },
        reason: "Recount registeredCount from non-deleted registrations",
        stepUp: false,
        getBefore: async () => await Event.findById(id).select("registeredCount").lean(),
        perform: async () => {
            const registeredCount = await recountEventRegistrations(id)
            if (registeredCount === null) throw new ApiError(404, "Event not found")
            return { registeredCount }
        },
        getAfter: async (r) => r
    })

    await invalidateAdminCacheByPrefix("admin:cache:mgmt:")
    return res.status(200).json(new ApiResponse(200, { ...result, auditId }, "Event registration count recalculated"))
})

export const recalculateEventBudgetHandler = asyncHandler(async (req, res) => {
    const { id } = req.params
    if (!mongoose.isValidObjectId(id)) throw new ApiError(400, "Invalid event ID")

    const { result, auditId } = await withAudit({
        req,
        action: "event.recalculateBudget",
        target: { type: "event", id },
        reason: "Recalculate event budget from non-deleted approved expenses",
        stepUp: false,
        getBefore: async () => await Event.findById(id).select("budget").lean(),
        perform: async () => {
            const budget = await recomputeEventBudgetFromExpenses(id)
            if (!budget) throw new ApiError(404, "Event not found")
            return { budget }
        },
        getAfter: async (r) => r
    })

    await invalidateAdminCacheByPrefix("admin:cache:mgmt:")
    return res.status(200).json(new ApiResponse(200, { ...result, auditId }, "Event budget recalculated"))
})

const userSubscriptionSchema = Joi.object({
    plan: Joi.string().valid("pay_as_you_go", "free_forever", "pro_monthly", "campus_annual").required(),
    isFreeOverride: Joi.boolean().default(false),
    customFreeTeamLimit: Joi.number().integer().min(0).max(100000).allow(null).optional(),
    durationDays: Joi.number().integer().min(1).max(3650).allow(null).optional(),
    creditWalletAmount: Joi.number().min(0).max(100000).optional(),
    unlockLockedTeams: Joi.boolean().default(true),
    notes: Joi.string().trim().max(300).allow("").optional(),
    reason: Joi.string().trim().max(300).allow("").optional()
})

export const updateUserSubscriptionHandler = asyncHandler(async (req, res) => {
    const { id } = req.params
    if (!mongoose.isValidObjectId(id)) throw new ApiError(400, "Invalid user ID")

    const { error, value } = userSubscriptionSchema.validate(req.body || {})
    if (error) throw new ApiError(400, error.details[0].message)

    const {
        plan,
        isFreeOverride,
        customFreeTeamLimit = null,
        durationDays = null,
        creditWalletAmount = 0,
        unlockLockedTeams = true,
        notes = "",
        reason = ""
    } = value

    const { result, auditId } = await withAudit({
        req,
        action: "user.subscription.update",
        target: { type: "user", id },
        reason: reason || `Admin set subscription plan to ${plan}`,
        stepUp: false,
        getBefore: async () => await User.findById(id).select("subscription walletBalance").lean(),
        perform: async () => {
            const user = await User.findById(id)
            if (!user) throw new ApiError(404, "User not found")

            let validUntil = null
            if (["pro_monthly", "campus_annual"].includes(plan)) {
                const days = Number(durationDays) || (plan === "campus_annual" ? 365 : 30)
                validUntil = new Date(Date.now() + days * 24 * 60 * 60 * 1000)
            }

            const effectiveFree = Boolean(isFreeOverride || plan === "free_forever")
            user.subscription = {
                plan,
                isFreeOverride: effectiveFree,
                customFreeTeamLimit:
                    customFreeTeamLimit !== null && customFreeTeamLimit !== undefined
                        ? Number(customFreeTeamLimit)
                        : null,
                validUntil,
                grantedByAdmin: plan !== "pay_as_you_go" || effectiveFree || customFreeTeamLimit !== null,
                notes: notes || reason || ""
            }

            const bonusCredit = Number(creditWalletAmount) > 0 ? Math.round(Number(creditWalletAmount) * 100) / 100 : 0
            if (bonusCredit > 0) {
                user.walletBalance = Math.round(((Number(user.walletBalance) || 0) + bonusCredit) * 100) / 100
            }

            await user.save({ validateBeforeSave: false })

            if (bonusCredit > 0) {
                await WalletTransaction.create({
                    userId: user._id,
                    type: "credit",
                    amount: bonusCredit,
                    balanceAfter: user.walletBalance,
                    paymentMethod: "system",
                    description: reason ? `Admin grant: ${reason}` : "Admin wallet credit grant",
                    status: "completed"
                })
            }

            let unlockedTeamsCount = 0
            if (unlockLockedTeams && (effectiveFree || ["pro_monthly", "campus_annual"].includes(plan))) {
                const ownedEvents = await Event.find({ createdBy: user._id }).select("_id").lean()
                const ownedIds = ownedEvents.map((e) => e._id)
                if (ownedIds.length > 0) {
                    const updRes = await Team.updateMany(
                        { eventId: { $in: ownedIds }, detailsUnlocked: false },
                        { $set: { detailsUnlocked: true } }
                    )
                    unlockedTeamsCount = Number(updRes?.modifiedCount || 0)
                }
            }

            await clearUserCache(id)
            return {
                subscription: user.subscription,
                walletBalance: user.walletBalance,
                unlockedTeamsCount
            }
        },
        getAfter: async (r) => r
    })

    await invalidateAdminCacheByPrefix("admin:cache:mgmt:")
    return res.status(200).json(
        new ApiResponse(200, { ...result, auditId }, "User subscription & quota updated")
    )
})

const eventSubscriptionSchema = Joi.object({
    freeTeamLimit: Joi.number().integer().min(0).max(100000).optional(),
    isSubscriptionFree: Joi.boolean().optional(),
    unlockLockedTeams: Joi.boolean().default(true),
    reason: Joi.string().trim().max(300).allow("").optional()
})

export const updateEventSubscriptionHandler = asyncHandler(async (req, res) => {
    const { id } = req.params
    if (!mongoose.isValidObjectId(id)) throw new ApiError(400, "Invalid event ID")

    const { error, value } = eventSubscriptionSchema.validate(req.body || {})
    if (error) throw new ApiError(400, error.details[0].message)

    const { freeTeamLimit, isSubscriptionFree, unlockLockedTeams = true, reason = "" } = value

    const { result, auditId } = await withAudit({
        req,
        action: "event.subscription.update",
        target: { type: "event", id },
        reason: reason || "Admin updated event free team quota / subscription override",
        stepUp: false,
        getBefore: async () => await Event.findById(id).select("freeTeamLimit unlockedTeamQuota isSubscriptionFree").lean(),
        perform: async () => {
            const event = await Event.findById(id)
            if (!event) throw new ApiError(404, "Event not found")

            if (freeTeamLimit !== undefined) {
                event.freeTeamLimit = Number(freeTeamLimit)
                if (event.unlockedTeamQuota < Number(freeTeamLimit)) {
                    event.unlockedTeamQuota = Number(freeTeamLimit)
                }
            }
            if (typeof isSubscriptionFree === "boolean") {
                event.isSubscriptionFree = isSubscriptionFree
            }
            await event.save({ validateBeforeSave: false })

            let unlockedTeamsCount = 0
            if (unlockLockedTeams && (event.isSubscriptionFree || freeTeamLimit !== undefined)) {
                if (event.isSubscriptionFree) {
                    const upd = await Team.updateMany(
                        { eventId: event._id, detailsUnlocked: false },
                        { $set: { detailsUnlocked: true } }
                    )
                    unlockedTeamsCount = Number(upd?.modifiedCount || 0)
                } else if (freeTeamLimit !== undefined) {
                    const active = await Team.find({
                        eventId: event._id,
                        registrationStatus: { $ne: "rejected" },
                        paymentStatus: { $ne: "rejected" }
                    })
                        .sort({ createdAt: 1 })
                        .select("_id detailsUnlocked")
                        .lean()
                    const idsToUnlock = active
                        .slice(0, Number(freeTeamLimit))
                        .filter((t) => t.detailsUnlocked === false)
                        .map((t) => t._id)
                    if (idsToUnlock.length > 0) {
                        const upd = await Team.updateMany(
                            { _id: { $in: idsToUnlock } },
                            { $set: { detailsUnlocked: true } }
                        )
                        unlockedTeamsCount = Number(upd?.modifiedCount || 0)
                    }
                }
            }

            return {
                freeTeamLimit: event.freeTeamLimit,
                unlockedTeamQuota: event.unlockedTeamQuota,
                isSubscriptionFree: event.isSubscriptionFree,
                unlockedTeamsCount
            }
        },
        getAfter: async (r) => r
    })

    await invalidateAdminCacheByPrefix("admin:cache:mgmt:")
    return res.status(200).json(
        new ApiResponse(200, { ...result, auditId }, "Event free team limit & subscription override updated")
    )
})

const walletAdjustSchema = Joi.object({
    mode: Joi.string().valid("credit", "deduct", "set").required(),
    amount: Joi.number().min(0).max(500000).required(),
    reason: Joi.string().trim().max(300).allow("").optional()
})

export const adjustUserWalletHandler = asyncHandler(async (req, res) => {
    const { id } = req.params
    if (!mongoose.isValidObjectId(id)) throw new ApiError(400, "Invalid user ID")

    const { error, value } = walletAdjustSchema.validate(req.body || {})
    if (error) throw new ApiError(400, error.details[0].message)

    const { mode, amount, reason = "" } = value
    const cleanAmount = Math.round(Number(amount) * 100) / 100

    if ((mode === "credit" || mode === "deduct") && cleanAmount <= 0) {
        throw new ApiError(400, "Amount must be greater than 0 for credit or deduct")
    }

    const { result, auditId } = await withAudit({
        req,
        action: `user.wallet.${mode}`,
        target: { type: "user", id },
        reason: reason || `Admin wallet ${mode}: ₹${cleanAmount}`,
        stepUp: false,
        getBefore: async () => await User.findById(id).select("walletBalance name email").lean(),
        perform: async () => {
            const user = await User.findById(id)
            if (!user) throw new ApiError(404, "User not found")

            const prevBalance = Math.round((Number(user.walletBalance) || 0) * 100) / 100
            let nextBalance = prevBalance
            if (mode === "credit") {
                nextBalance = Math.round((prevBalance + cleanAmount) * 100) / 100
            } else if (mode === "deduct") {
                if (cleanAmount > prevBalance) {
                    throw new ApiError(400, `Cannot deduct ₹${cleanAmount}; current wallet balance is ₹${prevBalance}`)
                }
                nextBalance = Math.round((prevBalance - cleanAmount) * 100) / 100
            } else {
                nextBalance = cleanAmount
            }

            const delta = Math.round((nextBalance - prevBalance) * 100) / 100
            user.walletBalance = nextBalance
            await user.save({ validateBeforeSave: false })

            let transaction = null
            if (delta !== 0) {
                transaction = await WalletTransaction.create({
                    userId: user._id,
                    type: delta > 0 ? "credit" : "debit",
                    amount: Math.abs(delta),
                    balanceAfter: nextBalance,
                    paymentMethod: "system",
                    description:
                        reason ||
                        (mode === "set"
                            ? `Admin set wallet balance to ₹${nextBalance}`
                            : mode === "deduct"
                              ? `Admin wallet deduction of ₹${Math.abs(delta)}`
                              : `Admin wallet credit of ₹${Math.abs(delta)}`),
                    status: "completed"
                })
            }

            await clearUserCache(id)
            return {
                previousBalance: prevBalance,
                walletBalance: nextBalance,
                delta,
                transaction
            }
        },
        getAfter: async (r) => r
    })

    await invalidateAdminCacheByPrefix("admin:cache:mgmt:")
    return res.status(200).json(
        new ApiResponse(200, { ...result, auditId }, `Wallet updated (Balance: ₹${result.walletBalance})`)
    )
})

export const getWalletRazorpayMonitorHandler = asyncHandler(async (req, res) => {
    const q = String(req.query.q || "").trim().toLowerCase()
    const typeFilter = String(req.query.type || "all").toLowerCase()
    const methodFilter = String(req.query.method || "all").toLowerCase()
    const limit = Math.min(200, Math.max(10, Number(req.query.limit) || 80))

    const txFilter = {}
    if (typeFilter === "credit" || typeFilter === "debit") txFilter.type = typeFilter
    if (["razorpay", "wallet", "system"].includes(methodFilter)) txFilter.paymentMethod = methodFilter

    const [
        rawTransactions,
        rawRazorpayTeams,
        rawWalletUsers,
        walletAgg,
        rechargeAgg,
        debitAgg,
        rzpTeamAgg,
        lockedTeams
    ] = await Promise.all([
        WalletTransaction.find(txFilter)
            .populate("userId", "name email role collegename walletBalance")
            .populate("eventId", "title")
            .sort({ createdAt: -1 })
            .limit(limit)
            .lean(),
        Team.find({
            $or: [
                { paymentMethod: "razorpay" },
                { paymentMode: "razorpay" },
                { transactionId: /^pay_/i },
                { razorpayPaymentId: { $exists: true, $ne: "" } },
                { razorpayOrderId: { $exists: true, $ne: "" } }
            ]
        })
            .populate("eventId", "title registrationFee")
            .populate("leaderId", "name email")
            .sort({ createdAt: -1 })
            .limit(limit)
            .lean(),
        User.find(
            q
                ? {
                    $or: [
                        { name: { $regex: escapeRegex(q), $options: "i" } },
                        { email: { $regex: escapeRegex(q), $options: "i" } },
                        { collegename: { $regex: escapeRegex(q), $options: "i" } }
                    ]
                }
                : {
                    $or: [
                        { walletBalance: { $gt: 0 } },
                        { role: "organiser" },
                        { "subscription.isFreeOverride": true },
                        { "subscription.plan": { $in: ["free_forever", "pro_monthly", "campus_annual"] } }
                    ]
                }
        )
            .select("name email role collegename walletBalance subscription createdAt")
            .sort({ walletBalance: -1, createdAt: -1 })
            .limit(limit)
            .lean(),
        User.aggregate([
            { $match: { walletBalance: { $gt: 0 } } },
            { $group: { _id: null, total: { $sum: "$walletBalance" }, count: { $sum: 1 } } }
        ]),
        WalletTransaction.aggregate([
            { $match: { type: "credit", paymentMethod: "razorpay", status: "completed" } },
            { $group: { _id: null, total: { $sum: "$amount" }, count: { $sum: 1 } } }
        ]),
        WalletTransaction.aggregate([
            { $match: { type: "debit", status: "completed" } },
            { $group: { _id: null, total: { $sum: "$amount" }, count: { $sum: 1 } } }
        ]),
        Team.aggregate([
            {
                $match: {
                    $or: [{ paymentMethod: "razorpay" }, { paymentMode: "razorpay" }],
                    paymentStatus: "verified"
                }
            },
            { $group: { _id: null, total: { $sum: "$amountPaid" }, fees: { $sum: "$platformFeeCharged" }, count: { $sum: 1 } } }
        ]),
        ENABLE_TEAM_QUOTA_LOCK
            ? Team.find({ detailsUnlocked: false })
                .select("amountPaid platformFeeCharged")
                .lean()
            : Promise.resolve([])
    ])

    const matchesQuery = (haystacks) => {
        if (!q) return true
        return haystacks.some((val) => String(val || "").toLowerCase().includes(q))
    }

    const transactions = rawTransactions.filter((tx) =>
        matchesQuery([
            tx.userId?.name,
            tx.userId?.email,
            tx.eventId?.title,
            tx.razorpayOrderId,
            tx.razorpayPaymentId,
            tx.description
        ])
    )

    const razorpayTeams = rawRazorpayTeams.filter((t) =>
        matchesQuery([
            t.teamName,
            t.registrationNumber,
            t.eventId?.title,
            t.leaderId?.name,
            t.leaderId?.email,
            t.transactionId,
            t.razorpayOrderId,
            t.razorpayPaymentId
        ])
    )

    const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100
    const lockedUnlockBillTotal = round2(
        lockedTeams.reduce(
            (sum, t) => sum + (Number(t.platformFeeCharged) > 0 ? Number(t.platformFeeCharged) : calculateTeamPlatformFee(t.amountPaid || 0)),
            0
        )
    )

    return res.status(200).json(
        new ApiResponse(
            200,
            {
                summary: {
                    razorpayConfigured: isRazorpayConfigured(),
                    totalHeldBalance: round2(walletAgg[0]?.total || 0),
                    walletHoldersCount: walletAgg[0]?.count || 0,
                    totalRazorpayRecharged: round2(rechargeAgg[0]?.total || 0),
                    razorpayRechargeCount: rechargeAgg[0]?.count || 0,
                    totalWalletDebits: round2(debitAgg[0]?.total || 0),
                    walletDebitCount: debitAgg[0]?.count || 0,
                    totalRazorpayEventPayments: round2(rzpTeamAgg[0]?.total || 0),
                    razorpayEventPaymentsCount: rzpTeamAgg[0]?.count || 0,
                    lockedTeamsCount: lockedTeams.length,
                    lockedUnlockBillTotal
                },
                transactions,
                razorpayTeams,
                walletUsers: rawWalletUsers
            },
            "Wallet & Razorpay monitor fetched successfully"
        )
    )
})

export default {
    detectPatchSensitiveRequirement,
    globalAdminSearch,
    listAdminRecords,
    getAdminRecordDetail,
    getAdminRecordImpact,
    patchAdminRecord,
    softDeleteAdminRecord,
    restoreAdminRecord,
    purgeAdminRecord,
    executeBulkAdminAction,
    suspendUser,
    restrictUser,
    unsuspendUser,
    forceLogoutUser,
    resendUserVerification,
    triggerUserPasswordReset,
    confirmStuckRegistration,
    recountEventTeamsHandler,
    recalculateEventBudgetHandler,
    updateUserSubscriptionHandler,
    updateEventSubscriptionHandler,
    adjustUserWalletHandler,
    getWalletRazorpayMonitorHandler
}
