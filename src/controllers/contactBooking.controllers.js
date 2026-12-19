import Joi from "joi"
import mongoose from "mongoose"
import ContactBooking from "../models/contactBooking.models.js"
import { ApiError, ApiResponse } from "../utils/apiHandler.js"
import asyncHandler from "../utils/asyncHandler.js"
import { escapeRegex } from "../middlewares/sanitize.middleware.js"
import { withAudit } from "../services/audit.service.js"

const createInquirySchema = Joi.object({
    requestType: Joi.string().valid("contact", "book_call", "custom_event").default("contact"),
    name: Joi.string().trim().min(2).max(120).required(),
    email: Joi.string().trim().email().max(160).required(),
    phone: Joi.string().trim().max(30).allow("").optional(),
    collegeName: Joi.string().trim().max(200).allow("").optional(),
    preferredDate: Joi.string().trim().max(30).allow("").optional(),
    timeSlot: Joi.string().trim().max(60).allow("").optional(),
    topic: Joi.string().trim().max(160).allow("").optional(),
    expectedTeams: Joi.string().trim().max(60).allow("").optional(),
    message: Joi.string().trim().max(2000).allow("").optional(),
    sourcePage: Joi.string().trim().max(60).allow("").optional()
}).unknown(false)

const updateInquirySchema = Joi.object({
    status: Joi.string().valid("new", "contacted", "scheduled", "completed", "archived").optional(),
    adminNotes: Joi.string().trim().max(1000).allow("").optional(),
    reason: Joi.string().trim().max(300).allow("").optional()
}).unknown(false)

export const submitPublicInquiryHandler = asyncHandler(async (req, res) => {
    const rawBody = { ...(req.body || {}) }
    if (!rawBody.requestType && (req.path || "").toLowerCase().includes("book-call")) {
        rawBody.requestType = "book_call"
    }

    const { error, value } = createInquirySchema.validate(rawBody)
    if (error) {
        throw new ApiError(400, error.details[0].message)
    }

    if ((value.requestType === "book_call" || value.requestType === "custom_event") && !String(value.phone || "").trim()) {
        throw new ApiError(400, "Phone / WhatsApp number is required to book a call")
    }

    if (value.requestType === "contact" && !String(value.message || "").trim()) {
        throw new ApiError(400, "Please enter your message before submitting")
    }

    const doc = await ContactBooking.create(value)

    const successMsg =
        doc.requestType === "contact"
            ? "Thanks for reaching out! Your message has been received."
            : "Call request scheduled! Our EventHub team will reach out shortly."

    return res.status(201).json(
        new ApiResponse(
            201,
            {
                bookingId: doc._id,
                requestType: doc.requestType,
                status: doc.status,
                createdAt: doc.createdAt
            },
            successMsg
        )
    )
})

export const getAdminInquiriesHandler = asyncHandler(async (req, res) => {
    const q = String(req.query.q || "").trim()
    const statusFilter = String(req.query.status || "all").toLowerCase()
    const typeFilter = String(req.query.requestType || "all").toLowerCase()
    const limit = Math.min(200, Math.max(10, Number(req.query.limit) || 100))

    const filter = {}
    if (["new", "contacted", "scheduled", "completed", "archived"].includes(statusFilter)) {
        filter.status = statusFilter
    }
    if (["contact", "book_call", "custom_event"].includes(typeFilter)) {
        filter.requestType = typeFilter
    }
    if (q) {
        const rx = new RegExp(escapeRegex(q), "i")
        filter.$or = [
            { name: rx },
            { email: rx },
            { phone: rx },
            { collegeName: rx },
            { topic: rx },
            { message: rx }
        ]
    }

    const [items, totalCount, statusAgg, typeAgg] = await Promise.all([
        ContactBooking.find(filter).sort({ createdAt: -1 }).limit(limit).lean(),
        ContactBooking.countDocuments({}),
        ContactBooking.aggregate([{ $group: { _id: "$status", count: { $sum: 1 } } }]),
        ContactBooking.aggregate([{ $group: { _id: "$requestType", count: { $sum: 1 } } }])
    ])

    const byStatus = { new: 0, contacted: 0, scheduled: 0, completed: 0, archived: 0 }
    for (const row of statusAgg) {
        if (row._id && row._id in byStatus) byStatus[row._id] = row.count
    }
    const byType = { contact: 0, book_call: 0, custom_event: 0 }
    for (const row of typeAgg) {
        if (row._id && row._id in byType) byType[row._id] = row.count
    }

    return res.status(200).json(
        new ApiResponse(
            200,
            {
                summary: { total: totalCount, byStatus, byType },
                inquiries: items
            },
            "Inquiries & call bookings fetched successfully"
        )
    )
})

export const updateAdminInquiryHandler = asyncHandler(async (req, res) => {
    const { id } = req.params
    if (!mongoose.isValidObjectId(id)) {
        throw new ApiError(400, "Invalid inquiry ID")
    }

    const { error, value } = updateInquirySchema.validate(req.body || {})
    if (error) {
        throw new ApiError(400, error.details[0].message)
    }

    const { status, adminNotes, reason = "" } = value

    const { result, auditId } = await withAudit({
        req,
        action: "inquiry.update",
        target: { type: "inquiry", id },
        reason: reason || `Admin updated inquiry status${status ? ` to ${status}` : ""}`,
        stepUp: false,
        getBefore: async () => await ContactBooking.findById(id).lean(),
        perform: async () => {
            const doc = await ContactBooking.findById(id)
            if (!doc) throw new ApiError(404, "Inquiry not found")
            if (status) doc.status = status
            if (adminNotes !== undefined) doc.adminNotes = adminNotes
            await doc.save()
            return doc.toObject()
        },
        getAfter: async (r) => r
    })

    return res.status(200).json(new ApiResponse(200, { inquiry: result, auditId }, "Inquiry updated"))
})

export const deleteAdminInquiryHandler = asyncHandler(async (req, res) => {
    const { id } = req.params
    if (!mongoose.isValidObjectId(id)) {
        throw new ApiError(400, "Invalid inquiry ID")
    }

    const { result, auditId } = await withAudit({
        req,
        action: "inquiry.delete",
        target: { type: "inquiry", id },
        reason: "Admin deleted contact/call inquiry",
        stepUp: false,
        getBefore: async () => await ContactBooking.findById(id).lean(),
        perform: async () => {
            const deleted = await ContactBooking.findByIdAndDelete(id).lean()
            if (!deleted) throw new ApiError(404, "Inquiry not found")
            return deleted
        },
        getAfter: async () => null
    })

    return res.status(200).json(new ApiResponse(200, { deletedId: result._id, auditId }, "Inquiry deleted"))
})
