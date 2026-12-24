import fs from "fs"
import mongoose from "mongoose"
import Event from "../models/event.models.js"
import User from "../models/user.models.js"
import Team from "../models/team.models.js"
import Coordinator from "../models/coordinator.models.js"
import Expense from "../models/expense.models.js"
import { ApiError, ApiResponse } from "../utils/apiHandler.js"
import asyncHandler from "../utils/asyncHandler.js"
import { uploadOnCloudinary, deletFromCloudinary } from "../utils/cloudinary.js"
import { getCache, setCache, deleteCache, deleteCachePattern } from "../utils/redis.helpers.js"
import redisClient from "../config/redis.js"
import { generateInvitationCode, hashToken } from "../utils/Invitationutils.js"
import { createEventSchema } from "../validators/joi.validators.js"
import { uploadPdfToVectorStore, syncEventToVectorStore } from "../utils/aiClient.js"
import { findEventSafely } from "./ai.controllers.js"
import { invalidateEventRagCache } from "../services/nodeRagService.js"
import { invalidateCollegeAnalyticsCaches } from "./analytics.controllers.js"
import { invalidateAdminCacheByPrefix } from "../services/adminCache.service.js"
import { assertEventAccess, isSameCollege } from "../utils/accessControl.js"
import { sanitizeOptionalHttpUrl } from "../utils/safeUrl.js"
import { escapeRegex } from "../middlewares/sanitize.middleware.js"
import { resolveCommissionPercent } from "../utils/commission.js"
import { getOpsSnapshot } from "../services/opsConfig.service.js"
import { backfillMissingEventHallPasses } from "../services/hallPassEmail.service.js"

// Ensure Mongoose accepts all domain event categories in memory without modifying model files
Event.schema.path("category").enum("Technical", "Cultural", "Sports", "Workshop", "Hackathon", "Seminar", "Other");

const computeEffectiveEventStatus = (eventDoc, nowMs = Date.now()) => {
    const rawStatus = eventDoc?.status
    if (["Cancelled", "Deleted", "Draft"].includes(rawStatus)) {
        return rawStatus
    }
    const startMs = eventDoc?.startDate ? new Date(eventDoc.startDate).getTime() : null
    const endMs = eventDoc?.endDate ? new Date(eventDoc.endDate).getTime() : null

    if (rawStatus === "Completed" || (endMs && Number.isFinite(endMs) && nowMs > endMs)) {
        return "Completed"
    }
    if (startMs && Number.isFinite(startMs) && nowMs >= startMs) {
        return "Ongoing"
    }
    return "Upcoming"
}

const enrichEventRegistrationState = (eventDoc) => {
    const obj = typeof eventDoc?.toObject === "function" ? eventDoc.toObject() : { ...(eventDoc || {}) }
    const nowMs = Date.now()
    obj.status = computeEffectiveEventStatus(obj, nowMs)

    const endMs = obj.registrationEndDate ? new Date(obj.registrationEndDate).getTime() : null
    const startMs = obj.registrationStartDate ? new Date(obj.registrationStartDate).getTime() : null
    const isPastDeadline = Boolean(endMs && Number.isFinite(endMs) && nowMs > endMs)
    const isBeforeStart = Boolean(startMs && Number.isFinite(startMs) && nowMs < startMs)
    const isFull = Number(obj.maxParticipants) > 0 && Number(obj.registeredCount || 0) >= Number(obj.maxParticipants)
    const isEventInactive = ["Completed", "Cancelled", "Deleted"].includes(obj.status)
    const isClosed =
        obj.registrationStatus === "Closed" ||
        isPastDeadline ||
        isFull ||
        isEventInactive

    let effectiveStatus = obj.registrationStatus || "Open"
    if (isClosed) {
        effectiveStatus = "Closed"
    } else if (isBeforeStart) {
        effectiveStatus = "Upcoming"
    } else {
        effectiveStatus = "Open"
    }

    obj.registrationStatus = effectiveStatus
    obj.isRegistrationOpen = !isClosed && !isBeforeStart
    obj.isRegistrationClosed = isClosed
    return obj
}

const normalizePrizes = (rawPrizes) => {
    let parsed = rawPrizes
    if (typeof parsed === "string") {
        try {
            parsed = JSON.parse(parsed)
        } catch {
            parsed = {}
        }
    }
    if (!parsed || typeof parsed !== "object") {
        return { first: 0, second: 0, third: 0, totalPool: 0, tiers: [], otherNote: "" }
    }

    let tiers = Array.isArray(parsed.tiers)
        ? parsed.tiers
            .filter(t => t && ((t.label || "").trim() || Number(t.amount) > 0 || (t.rewardNote || "").trim()))
            .map((t, idx) => ({
                label: (t.label || "").trim() || `Prize #${idx + 1}`,
                amount: Math.max(0, Number(t.amount) || 0),
                rewardNote: (t.rewardNote || "").trim()
            }))
        : []

    if (tiers.length === 0) {
        const legacyFirst = Math.max(0, Number(parsed.first) || 0)
        const legacySecond = Math.max(0, Number(parsed.second) || 0)
        const legacyThird = Math.max(0, Number(parsed.third) || 0)
        if (legacyFirst > 0) tiers.push({ label: "1st Prize", amount: legacyFirst, rewardNote: "" })
        if (legacySecond > 0) tiers.push({ label: "2nd Prize", amount: legacySecond, rewardNote: "" })
        if (legacyThird > 0) tiers.push({ label: "3rd Prize", amount: legacyThird, rewardNote: "" })
    }

    const first = tiers[0]?.amount ?? Math.max(0, Number(parsed.first) || 0)
    const second = tiers[1]?.amount ?? Math.max(0, Number(parsed.second) || 0)
    const third = tiers[2]?.amount ?? Math.max(0, Number(parsed.third) || 0)
    const totalPool = tiers.reduce((sum, t) => sum + (Number(t.amount) || 0), 0)
    const otherNote = typeof parsed.otherNote === "string" ? parsed.otherNote.trim() : ""

    return {
        first,
        second,
        third,
        totalPool,
        tiers,
        otherNote
    }
}

const canManageEventMentors = async (event, user) => {
    if (!event || !user) return { allowed: false, roleLabel: "student" }
    if (user.role === "admin") {
        return { allowed: true, roleLabel: "admin" }
    }
    const isCreator = event.createdBy && event.createdBy.toString() === user._id.toString()
    if (isCreator) {
        return { allowed: true, roleLabel: "organiser" }
    }

    const hasCoordinatorDoc = await Coordinator.exists({
        eventId: event._id,
        userId: user._id,
        invitationStatus: "accepted"
    })

    if (hasCoordinatorDoc) {
        return { allowed: true, roleLabel: "coordinator" }
    }

    return { allowed: false, roleLabel: "student" }
}

const parseMaybeJson = (raw, fallback) => {
    if (raw === undefined || raw === null) return fallback
    if (typeof raw === "string") {
        try {
            return JSON.parse(raw)
        } catch {
            return fallback
        }
    }
    return typeof raw === "object" ? raw : fallback
}

const parseBoolFlag = (val, fallback) => {
    if (val === undefined || val === null) return fallback
    if (typeof val === "boolean") return val
    if (typeof val === "number") return val !== 0
    if (typeof val === "string") {
        const lower = val.trim().toLowerCase()
        if (lower === "false" || lower === "0" || lower === "no") return false
        if (lower === "true" || lower === "1" || lower === "yes") return true
    }
    return Boolean(val)
}

const normalizeFormConfiguration = (rawConfig, existingConfig = {}) => {
    const parsed = parseMaybeJson(rawConfig, {}) || {}
    const base = typeof existingConfig?.toObject === "function" ? existingConfig.toObject() : (existingConfig || {})
    const rawTracks = parsed.tracks !== undefined ? parsed.tracks : base.tracks
    const seen = new Set()
    const tracks = Array.isArray(rawTracks)
        ? rawTracks
            .map((t) => String(t || "").trim())
            .filter((t) => {
                if (!t) return false
                const key = t.toLowerCase()
                if (seen.has(key)) return false
                seen.add(key)
                return true
            })
        : []
    const collectDomainTrack = parseBoolFlag(parsed.collectDomainTrack, Boolean(base.collectDomainTrack))
    const collectProjectConcept = parseBoolFlag(parsed.collectProjectConcept, Boolean(base.collectProjectConcept))

    return {
        requireUsn: parseBoolFlag(parsed.requireUsn, base.requireUsn ?? true),
        requirePhone: parseBoolFlag(parsed.requirePhone, base.requirePhone ?? true),
        requireDepartment: parseBoolFlag(parsed.requireDepartment, base.requireDepartment ?? true),
        requireRole: parseBoolFlag(parsed.requireRole, base.requireRole ?? true),
        collectDomainTrack,
        tracks: collectDomainTrack ? tracks : [],
        collectProjectConcept,
        requireProjectConcept: collectProjectConcept
            ? parseBoolFlag(parsed.requireProjectConcept, Boolean(base.requireProjectConcept))
            : false
    }
}

const normalizeSubmissionSettings = (rawSettings, existingSettings = {}, fallbackRegistrationFee = 0) => {
    const parsed = parseMaybeJson(rawSettings, {}) || {}
    const base = typeof existingSettings?.toObject === "function" ? existingSettings.toObject() : (existingSettings || {})
    const isRequired = parsed.isRequired !== undefined ? Boolean(parsed.isRequired) : Boolean(base.isRequired)
    const maxSizeMB = parsed.maxSizeMB !== undefined ? Number(parsed.maxSizeMB) : Number(base.maxSizeMB || 15)
    const initialCandidate = parsed.initialRegistrationFee !== undefined
        ? Number(parsed.initialRegistrationFee)
        : (base.initialRegistrationFee !== undefined ? Number(base.initialRegistrationFee) : Number(fallbackRegistrationFee || 0))
    const finalCandidate = parsed.finalParticipationFee !== undefined
        ? Number(parsed.finalParticipationFee)
        : Number(base.finalParticipationFee || 0)

    if (!Number.isFinite(initialCandidate) || initialCandidate < 0 || initialCandidate > 1000000) {
        throw new ApiError(400, "initialRegistrationFee must be a finite non-negative amount")
    }
    if (!Number.isFinite(finalCandidate) || finalCandidate < 0 || finalCandidate > 1000000) {
        throw new ApiError(400, "finalParticipationFee must be a finite non-negative amount")
    }
    if (!Number.isFinite(maxSizeMB) || maxSizeMB < 1 || maxSizeMB > 50) {
        throw new ApiError(400, "maxSizeMB must be between 1 and 50")
    }

    const syncedInitialFee = Math.round((initialCandidate > 0 ? initialCandidate : Number(fallbackRegistrationFee || 0)) * 100) / 100
    const syncedFinalFee = isRequired ? Math.round(finalCandidate * 100) / 100 : 0

    return {
        isRequired,
        submissionMode: "drive_only",
        requirePostShortlistConfirmation: isRequired
            ? (parsed.requirePostShortlistConfirmation !== undefined
                ? Boolean(parsed.requirePostShortlistConfirmation)
                : (Boolean(base.requirePostShortlistConfirmation) || syncedFinalFee > 0))
            : false,
        organiserNote: parsed.organiserNote !== undefined ? String(parsed.organiserNote).trim() : String(base.organiserNote || ""),
        maxSizeMB,
        initialRegistrationFee: syncedInitialFee,
        finalParticipationFee: syncedFinalFee,
        demoDocument: parsed.demoDocument || base.demoDocument || { url: "", public_id: "", originalName: "" }
    }
}

const normalizeFoodSlots = (rawSlots, fallback = []) => {
    const parsed = parseMaybeJson(rawSlots, null)
    if (!Array.isArray(parsed)) return fallback
    return parsed
        .filter(s => s && typeof s === "object" && String(s.slotId || "").trim() && String(s.name || "").trim())
        .slice(0, 20)
        .map(s => ({
            slotId: String(s.slotId).trim().slice(0, 60),
            name: String(s.name).trim().slice(0, 80),
            startTime: String(s.startTime || "").trim().slice(0, 40),
            endTime: String(s.endTime || "").trim().slice(0, 40),
            isActive: s.isActive !== false
        }))
}

const normalizeCustomQuestions = (rawQuestions, fallback = []) => {
    const parsed = parseMaybeJson(rawQuestions, null)
    if (!Array.isArray(parsed)) return fallback
    const validTypes = new Set(["text", "textarea", "select", "radio", "checkbox", "number", "url"])
    return parsed
        .filter(q => q && typeof q === "object" && String(q.label || q.question || "").trim())
        .slice(0, 30)
        .map((q, idx) => ({
            id: String(q.id || `q_${idx + 1}`).trim().slice(0, 60),
            label: String(q.label || q.question).trim().slice(0, 200),
            type: validTypes.has(q.type) ? q.type : "text",
            required: Boolean(q.required),
            placeholder: String(q.placeholder || "").trim().slice(0, 150),
            options: Array.isArray(q.options)
                ? q.options.map(o => String(o || "").trim().slice(0, 100)).filter(Boolean).slice(0, 25)
                : []
        }))
}

export const createEvent = asyncHandler(async (req, res) => {
    if (!["organiser", "admin"].includes(req.user.role)) {
        throw new ApiError(403, "Only organiser and admin can create events")
    }

    const { error, value } = createEventSchema.validate(req.body)
    if (error) {
        throw new ApiError(400, error.details[0].message)
    }

    const {
        title,
        description,
        category,
        otherCategoryDetails,
        department,
        venue,
        startDate,
        endDate,
        registrationStartDate,
        registrationEndDate,
        participationType,
        minTeamSize,
        maxTeamSize,
        maxParticipants,
        registrationFee,
        paymentUpiId = "",
        paymentCollectionMode = "manual_upi",
        rules,
        termsAndConditions,
        budget
    } = value

    const bannerLocalPath = req.file?.path || req.files?.banner?.[0]?.path
    let banner = { url: "", public_id: "" }
    if (bannerLocalPath) {
        const uploadedBanner = await uploadOnCloudinary(bannerLocalPath, "eventhub/banners")
        if (uploadedBanner?.url) {
            banner = {
                url: uploadedBanner.url,
                public_id: uploadedBanner.public_id
            }
        }
    } else if (req.body.banner) {
        if (typeof req.body.banner === "string") {
            try {
                const parsed = JSON.parse(req.body.banner)
                banner = {
                    url: sanitizeOptionalHttpUrl(parsed?.url || req.body.banner, "Banner URL"),
                    public_id: typeof parsed?.public_id === "string" ? parsed.public_id : ""
                }
            } catch {
                banner = { url: sanitizeOptionalHttpUrl(req.body.banner, "Banner URL"), public_id: "" }
            }
        } else if (typeof req.body.banner === "object" && req.body.banner?.url) {
            banner = {
                url: sanitizeOptionalHttpUrl(req.body.banner.url, "Banner URL"),
                public_id: typeof req.body.banner.public_id === "string" ? req.body.banner.public_id : ""
            }
        }
    } else if (req.body.bannerUrl) {
        banner = { url: sanitizeOptionalHttpUrl(req.body.bannerUrl, "Banner URL"), public_id: "" }
    }

    let paymentQrCode = { url: "", public_id: "" }
    const paymentQrLocalPath = req.files?.paymentQrCode?.[0]?.path
    if (paymentQrLocalPath) {
        const uploadedQr = await uploadOnCloudinary(paymentQrLocalPath, "eventhub/payment_qrs")
        if (uploadedQr?.url) {
            paymentQrCode = { url: uploadedQr.url, public_id: uploadedQr.public_id }
        }
    } else if (req.body.paymentQrUrl) {
        paymentQrCode = { url: sanitizeOptionalHttpUrl(req.body.paymentQrUrl, "Payment QR URL"), public_id: "" }
    }

    let advertisementBanner = { url: "", public_id: "", redirectUrl: "" }
    const adBannerLocalPath = req.files?.advertisementBanner?.[0]?.path
    if (adBannerLocalPath) {
        const uploadedAd = await uploadOnCloudinary(adBannerLocalPath, "eventhub/advertisements")
        if (uploadedAd?.url) {
            advertisementBanner = {
                url: uploadedAd.url,
                public_id: uploadedAd.public_id,
                redirectUrl: sanitizeOptionalHttpUrl(req.body.advertisementRedirectUrl, "Advertisement redirect URL")
            }
        }
    } else if (req.body.advertisementBanner) {
        if (typeof req.body.advertisementBanner === "string") {
            try {
                const parsed = JSON.parse(req.body.advertisementBanner)
                advertisementBanner = {
                    url: sanitizeOptionalHttpUrl(parsed.url || req.body.advertisementBanner, "Advertisement banner URL"),
                    public_id: parsed.public_id || "",
                    redirectUrl: sanitizeOptionalHttpUrl(parsed.redirectUrl || req.body.advertisementRedirectUrl, "Advertisement redirect URL")
                }
            } catch {
                advertisementBanner = {
                    url: sanitizeOptionalHttpUrl(req.body.advertisementBanner, "Advertisement banner URL"),
                    public_id: "",
                    redirectUrl: sanitizeOptionalHttpUrl(req.body.advertisementRedirectUrl, "Advertisement redirect URL")
                }
            }
        } else if (typeof req.body.advertisementBanner === "object" && req.body.advertisementBanner?.url) {
            advertisementBanner = {
                url: sanitizeOptionalHttpUrl(req.body.advertisementBanner.url, "Advertisement banner URL"),
                public_id: req.body.advertisementBanner.public_id || "",
                redirectUrl: sanitizeOptionalHttpUrl(req.body.advertisementBanner.redirectUrl || req.body.advertisementRedirectUrl, "Advertisement redirect URL")
            }
        }
    }

    let parsedRules = []
    if (Array.isArray(rules)) {
        parsedRules = rules
    } else if (typeof rules === "string") {
        try {
            parsedRules = JSON.parse(rules)
        } catch {
            parsedRules = rules.split("\n").map(r => r.trim()).filter(Boolean)
        }
    }

    let parsedTerms = ""
    if (Array.isArray(termsAndConditions)) {
        parsedTerms = termsAndConditions.join("\n")
    } else if (typeof termsAndConditions === "string") {
        parsedTerms = termsAndConditions
    }

    let rawBudget = { totalAllocated: 0, categories: [] }
    if (typeof budget === "number") {
        rawBudget.totalAllocated = budget
    } else if (typeof budget === "string") {
        try {
            rawBudget = JSON.parse(budget)
        } catch {
            rawBudget = { totalAllocated: Number(budget) || 0, categories: [] }
        }
    } else if (typeof budget === "object" && budget !== null) {
        rawBudget = budget
    }
    const parsedBudget = {
        totalAllocated: Math.max(0, Number.isFinite(Number(rawBudget?.totalAllocated)) ? Number(rawBudget.totalAllocated) : 0),
        totalSpent: 0,
        categories: Array.isArray(rawBudget?.categories)
            ? rawBudget.categories
                .filter(c => c && c.name)
                .map(c => ({
                    name: String(c.name).trim(),
                    allocatedAmount: Math.max(0, Number.isFinite(Number(c.allocatedAmount ?? c.allocated)) ? Number(c.allocatedAmount ?? c.allocated) : 0),
                    spentAmount: 0,
                    otherCategoryDetails: String(c.otherCategoryDetails || "")
                }))
            : []
    }

    const parsedSubmissionSettings = normalizeSubmissionSettings(
        req.body.submissionSettings,
        {},
        Number(registrationFee) || 0
    )

    if (req.body.organiserNote) {
        parsedSubmissionSettings.organiserNote = req.body.organiserNote.trim()
    }

    const effectiveRegistrationFee = Number(registrationFee) > 0
        ? Math.round(Number(registrationFee) * 100) / 100
        : parsedSubmissionSettings.initialRegistrationFee
    parsedSubmissionSettings.initialRegistrationFee = effectiveRegistrationFee

    const parsedFormConfiguration = normalizeFormConfiguration(req.body.formConfiguration, {})

    const demoLocalPath = req.files?.demoDocument?.[0]?.path || req.files?.demoPpt?.[0]?.path
    if (demoLocalPath) {
        const demoFile = req.files?.demoDocument?.[0] || req.files?.demoPpt?.[0]
        const maxSizeMB = parsedSubmissionSettings.maxSizeMB || 15
        const maxBytes = maxSizeMB * 1024 * 1024

        if (demoFile.size > maxBytes) {
            if (fs.existsSync(demoLocalPath)) fs.unlinkSync(demoLocalPath)
            throw new ApiError(400, `Demo PPT size exceeds the allowed limit of ${maxSizeMB} MB`)
        }

        const uploadedDemo = await uploadOnCloudinary(demoLocalPath, "eventhub/demo_documents")
        if (uploadedDemo?.url) {
            parsedSubmissionSettings.demoDocument = {
                url: uploadedDemo.url,
                public_id: uploadedDemo.public_id,
                originalName: demoFile.originalname || ""
            }
        }
    }

    let rulebookDocument = { url: "", public_id: "", originalName: "" }
    const rulebookFile = req.files?.rulebookDocument?.[0]
    if (rulebookFile?.path) {
        if (rulebookFile.mimetype !== "application/pdf") {
            if (fs.existsSync(rulebookFile.path)) fs.unlinkSync(rulebookFile.path)
            throw new ApiError(400, "Rulebook must be a PDF file")
        }
        if (rulebookFile.size > 5 * 1024 * 1024) {
            if (fs.existsSync(rulebookFile.path)) fs.unlinkSync(rulebookFile.path)
            throw new ApiError(400, "Rulebook PDF size must not exceed 5 MB")
        }
        const uploadedRulebook = await uploadOnCloudinary(rulebookFile.path, "eventhub/rulebooks")
        if (uploadedRulebook?.url) {
            rulebookDocument = {
                url: uploadedRulebook.url,
                public_id: uploadedRulebook.public_id,
                originalName: rulebookFile.originalname || "rulebook.pdf"
            }
        }
    }

    const defaultFoodSlots = [
        { slotId: "breakfast", name: "Morning Breakfast", startTime: "08:00 AM", endTime: "10:30 AM", isActive: true },
        { slotId: "lunch", name: "Afternoon Lunch", startTime: "12:00 PM", endTime: "02:30 PM", isActive: true },
        { slotId: "dinner", name: "Evening Dinner", startTime: "08:00 PM", endTime: "10:00 PM", isActive: true }
    ]
    const parsedFoodSlots = req.body.foodSlots
        ? normalizeFoodSlots(req.body.foodSlots, defaultFoodSlots)
        : defaultFoodSlots

    const parsedCustomQuestions = req.body.customQuestions
        ? normalizeCustomQuestions(req.body.customQuestions, [])
        : []

    const isAiChatEnabled = req.body.isAiChatEnabled === true || req.body.isAiChatEnabled === "true" || req.body.isAiChatEnabled === 1
    const isPassGenerationEnabled = req.body.isPassGenerationEnabled !== false && req.body.isPassGenerationEnabled !== "false" && req.body.isPassGenerationEnabled !== 0
    const isMealDistributionEnabled = req.body.isMealDistributionEnabled !== false && req.body.isMealDistributionEnabled !== "false" && req.body.isMealDistributionEnabled !== 0
    const parsedPrizes = normalizePrizes(req.body.prizes)
    const hasMonetaryPrize = (parsedPrizes.totalPool || 0) > 0 || (parsedPrizes.tiers || []).some(t => Number(t.amount) > 0)
    const collectWinnerBankDetails = hasMonetaryPrize && (req.body.collectWinnerBankDetails === true || req.body.collectWinnerBankDetails === "true" || req.body.collectWinnerBankDetails === 1)

    const opsSnap = await getOpsSnapshot().catch(() => null)
    const billingCfg = opsSnap?.billing || null
    const defaultFreeLimit = Number.isFinite(Number(billingCfg?.defaultFreeTeamLimit))
        ? Number(billingCfg.defaultFreeTeamLimit)
        : 15

    const event = await Event.create({
        title,
        description,
        category,
        otherCategoryDetails: otherCategoryDetails || "",
        department,
        venue,
        startDate,
        endDate,
        registrationStartDate: registrationStartDate || new Date(),
        registrationEndDate,
        participationType,
        teamSize: {
            min: participationType === "Team" ? Number(minTeamSize) : 1,
            max: participationType === "Team" ? Number(maxTeamSize) : 1
        },
        maxParticipants: Number(maxParticipants),
        registrationFee: effectiveRegistrationFee,
        paymentUpiId: String(paymentUpiId || req.body.paymentUpiId || "").trim(),
        paymentQrCode,
        paymentCollectionMode:
            String(paymentCollectionMode || req.body.paymentCollectionMode || "manual_upi").trim() === "razorpay"
                ? "razorpay"
                : "manual_upi",
        freeTeamLimit: defaultFreeLimit,
        unlockedTeamQuota: defaultFreeLimit,
        commissionRatePercent: resolveCommissionPercent(effectiveRegistrationFee, billingCfg),
        eligibility: typeof req.body.eligibility === "string" && req.body.eligibility.trim() ? req.body.eligibility.trim() : "Open to all students",
        rules: parsedRules,
        termsAndConditions: parsedTerms,
        certificate: (() => {
            const parsedCert = parseMaybeJson(req.body.certificate, {}) || {}
            const validTypes = ["Participation", "Merit", "Appreciation", "None"]
            const isProvided = parsedCert.isProvided !== undefined ? Boolean(parsedCert.isProvided) : true
            const certType = validTypes.includes(parsedCert.type) ? parsedCert.type : (isProvided ? "Participation" : "None")
            return { isProvided, type: certType }
        })(),
        budget: parsedBudget,
        prizes: parsedPrizes,
        collectWinnerBankDetails,
        formConfiguration: parsedFormConfiguration,
        submissionSettings: parsedSubmissionSettings,
        banner,
        advertisementBanner,
        rulebookDocument,
        isAiChatEnabled,
        isPassGenerationEnabled,
        isMealDistributionEnabled,
        foodSlots: parsedFoodSlots,
        customQuestions: parsedCustomQuestions,
        collegename: req.user.collegename,
        createdBy: req.user._id,
        contactEmail: req.user.email,
        contactPhone: req.user.phonenumber,
        status: computeEffectiveEventStatus({ startDate, endDate }),
        isPublished: true
    })

    await deleteCache(`events:${req.user.collegename}`)
    invalidateEventsL1Cache()
    await deleteCachePattern("events:*")
    invalidateEventRagCache(event._id).catch(() => {})
    invalidateCollegeAnalyticsCaches(event.collegename, event._id).catch(() => {})
    syncEventToVectorStore(event).catch(err => console.error("AI Sync Error on createEvent:", err.message))

    return res.status(201).json(
        new ApiResponse(201, event, "Event created successfully")
    )
})

const serializePublicUserRef = (u) => {
    if (!u || typeof u !== "object") return u
    return {
        _id: u._id,
        name: u.name,
        department: u.department,
        ...(u.profilePicture !== undefined ? { profilePicture: u.profilePicture } : {})
    }
}

const serializePublicEvent = (eventData, { includePayment = false } = {}) => {
    if (!eventData || typeof eventData !== "object") return eventData
    const {
        budget: _budget,
        commissionRatePercent: _commission,
        freeTeamLimit: _freeLimit,
        unlockedTeamQuota: _unlockedQuota,
        isSubscriptionFree: _subFree,
        contactEmail: _contactEmail,
        contactPhone: _contactPhone,
        isDeleted: _isDeleted,
        deletedAt: _deletedAt,
        deletedBy: _deletedBy,
        aiKnowledgeBase: _aiKb,
        paymentUpiId,
        paymentQrCode,
        ...safeRest
    } = eventData

    return {
        ...safeRest,
        ...(includePayment ? { paymentUpiId, paymentQrCode } : {}),
        createdBy: serializePublicUserRef(eventData.createdBy),
        coordinators: Array.isArray(eventData.coordinators)
            ? eventData.coordinators.map(serializePublicUserRef)
            : [],
        mentors: Array.isArray(eventData.mentors)
            ? eventData.mentors.map((m) => {
                  if (!m || typeof m !== "object") return m
                  const { email: _mEmail, assignedBy: _assignedBy, ...mRest } = m
                  return {
                      ...mRest,
                      userId: serializePublicUserRef(m.userId)
                  }
              })
            : []
    }
}

const EVENTS_L1_TTL_MS = 30 * 1000
const EVENTS_L1_MAX = 100
const eventsL1Cache = new Map()

const getEventsL1 = (key) => {
    const entry = eventsL1Cache.get(key)
    if (!entry) return null
    if (Date.now() > entry.expiresAt) {
        eventsL1Cache.delete(key)
        return null
    }
    return entry.data
}

const setEventsL1 = (key, data) => {
    if (eventsL1Cache.size >= EVENTS_L1_MAX) {
        const oldestKey = eventsL1Cache.keys().next().value
        if (oldestKey) eventsL1Cache.delete(oldestKey)
    }
    eventsL1Cache.set(key, { data, expiresAt: Date.now() + EVENTS_L1_TTL_MS })
}

export const invalidateEventsL1Cache = () => {
    eventsL1Cache.clear()
}

export const getAllEvents = asyncHandler(async (req, res) => {
    const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1)
    const limit = Math.min(100, Math.max(1, Number.parseInt(req.query.limit, 10) || 10))
    const status = typeof req.query.status === "string" ? req.query.status.trim() : ""
    const category = typeof req.query.category === "string" ? req.query.category.trim() : ""
    const search = typeof req.query.search === "string" ? req.query.search.trim() : ""
    const rawCollege = req.user?.collegename || (typeof req.query.collegename === "string" ? req.query.collegename : "")
    const collegename = rawCollege.trim()
    const bustCache = Boolean(req.query._v)

    const cacheKey = `events:pub:${collegename || "all"}:${status || "all"}:${category || "all"}:${search || "all"}:${page}:${limit}`
    if (!bustCache) {
        const l1Data = getEventsL1(cacheKey)
        if (l1Data) {
            const refreshed = {
                ...l1Data,
                events: Array.isArray(l1Data.events)
                    ? l1Data.events.map((ev) => serializePublicEvent(enrichEventRegistrationState(ev), { includePayment: false }))
                    : []
            }
            res.setHeader("Cache-Control", "public, max-age=60, s-maxage=300, stale-while-revalidate=60")
            return res.status(200).json(
                new ApiResponse(200, refreshed, "Events fetched from cache")
            )
        }
    }

    const cachedData = bustCache ? null : await getCache(cacheKey)
    if (cachedData) {
        setEventsL1(cacheKey, cachedData)
        const refreshed = {
            ...cachedData,
            events: Array.isArray(cachedData.events)
                ? cachedData.events.map((ev) => serializePublicEvent(enrichEventRegistrationState(ev), { includePayment: false }))
                : []
        }
        res.setHeader("Cache-Control", "public, max-age=60, s-maxage=300, stale-while-revalidate=60")
        return res.status(200).json(
            new ApiResponse(200, refreshed, "Events fetched from cache")
        )
    }

    const filter = {
        status: { $nin: ["Deleted", "Draft"] },
        isPublished: true,
        isArchived: { $ne: true }
    }
    const andClauses = []
    if (collegename && collegename.toLowerCase() !== "all" && collegename.toLowerCase() !== "campus portal") {
        filter.collegename = collegename.toLowerCase()
    }
    if (status && status !== "All") {
        const now = new Date()
        if (status === "Upcoming") {
            andClauses.push({
                status: { $nin: ["Cancelled", "Deleted", "Draft", "Completed"] },
                startDate: { $gt: now }
            })
        } else if (status === "Ongoing") {
            andClauses.push({
                status: { $nin: ["Cancelled", "Deleted", "Draft", "Completed"] },
                startDate: { $lte: now },
                endDate: { $gte: now }
            })
        } else if (status === "Completed") {
            andClauses.push({
                $or: [
                    { status: "Completed" },
                    { status: { $nin: ["Cancelled", "Deleted", "Draft"] }, endDate: { $lt: now } }
                ]
            })
        } else {
            filter.status = status
        }
    }
    if (category && category !== "All") {
        filter.category = category
    }
    if (search) {
        const safeSearch = escapeRegex(search)
        andClauses.push({
            $or: [
                { title: { $regex: safeSearch, $options: "i" } },
                { description: { $regex: safeSearch, $options: "i" } }
            ]
        })
    }
    if (andClauses.length > 0) {
        filter.$and = andClauses
    }

    const skip = (page - 1) * limit
    const [events, totalEvents] = await Promise.all([
        Event.find(filter)
            .populate("createdBy", "name department")
            .populate("coordinators", "name department profilePicture")
            .sort({ startDate: 1 })
            .skip(skip)
            .limit(limit)
            .lean(),
        Event.countDocuments(filter)
    ])

    const responseData = {
        events: events.map((ev) => serializePublicEvent(enrichEventRegistrationState(ev), { includePayment: false })),
        totalEvents,
        page,
        totalPages: Math.ceil(totalEvents / limit)
    }

    setEventsL1(cacheKey, responseData)
    await setCache(cacheKey, responseData, 300)

    res.setHeader(
        "Cache-Control",
        bustCache ? "private, no-store" : "public, max-age=60, s-maxage=300, stale-while-revalidate=60"
    )
    return res.status(200).json(
        new ApiResponse(200, responseData, "Events fetched successfully")
    )
})

export const getEventById = asyncHandler(async (req, res) => {
    const { id } = req.params
    if (!mongoose.isValidObjectId(id)) {
        throw new ApiError(400, "Invalid event ID")
    }

    const actor = req.user || req.optionalUser || null
    const cacheKey = `event:pub:${id}`

    let rawEvent = await Event.findById(id)
        .populate("createdBy", "name department")
        .populate("coordinators", "name department profilePicture")
        .populate("mentors.userId", "name department profilePicture")
        .lean()

    if (!rawEvent || rawEvent.status === "Deleted") {
        throw new ApiError(404, "Event not found")
    }

    const actorId = actor?._id ? String(actor._id) : ""
    const isAdmin = actor?.role === "admin"
    const isCreator = Boolean(actorId && rawEvent.createdBy?._id && String(rawEvent.createdBy._id) === actorId)
    const isAcceptedCoordinator = Boolean(
        actorId &&
        !isAdmin &&
        !isCreator &&
        (await Coordinator.exists({
            eventId: rawEvent._id,
            userId: actorId,
            invitationStatus: "accepted"
        }))
    )
    const isPrivileged = isAdmin || isCreator || isAcceptedCoordinator

    const isPubliclyVisible =
        rawEvent.isPublished === true &&
        rawEvent.isArchived !== true &&
        !["Draft", "Deleted"].includes(rawEvent.status)

    if (!isPubliclyVisible && !isPrivileged) {
        throw new ApiError(404, "Event not found")
    }

    const enriched = enrichEventRegistrationState(rawEvent)

    // Creator/Admin get full operational view (never cached in public cache)
    if (isAdmin || isCreator) {
        res.setHeader("Cache-Control", "private, no-store")
        return res.status(200).json(
            new ApiResponse(200, enriched, "Event details fetched successfully")
        )
    }

    // Authenticated students/staff can see payment info only for active published events (same college when set)
    const canSeePayment = Boolean(
        actor &&
        isPubliclyVisible &&
        !["Cancelled", "Completed"].includes(enriched.effectiveStatus || enriched.status) &&
        (isAcceptedCoordinator || !rawEvent.collegename || !actor.collegename || isSameCollege(rawEvent.collegename, actor.collegename))
    )

    if (canSeePayment) {
        res.setHeader("Cache-Control", "private, no-store")
        return res.status(200).json(
            new ApiResponse(200, serializePublicEvent(enriched, { includePayment: true }), "Event details fetched successfully")
        )
    }

    // Public anonymous response (safe to cache separately)
    const publicDto = serializePublicEvent(enriched, { includePayment: false })
    await setCache(cacheKey, publicDto, 300)

    res.setHeader("Cache-Control", "public, max-age=60, s-maxage=300, stale-while-revalidate=60")
    return res.status(200).json(
        new ApiResponse(200, publicDto, "Event details fetched successfully")
    )
})

export const updateEvent = asyncHandler(async (req, res) => {
    const { id } = req.params
    if (!mongoose.isValidObjectId(id)) {
        throw new ApiError(400, "Invalid event ID")
    }
    const event = await Event.findById(id)

    if (!event) {
        throw new ApiError(404, "Event not found")
    }

    const isOwner = event.createdBy && event.createdBy.toString() === req.user._id.toString()

    if (!isOwner && req.user.role !== "admin") {
        throw new ApiError(403, "You do not have permission to update this event")
    }

    const bannerLocalPath = req.file?.path || req.files?.banner?.[0]?.path
    if (bannerLocalPath) {
        const uploadedBanner = await uploadOnCloudinary(bannerLocalPath, "eventhub/banners")
        if (uploadedBanner?.url) {
            if (event.banner?.public_id) {
                await deletFromCloudinary(event.banner.public_id)
            }
            event.banner = {
                url: uploadedBanner.url,
                public_id: uploadedBanner.public_id
            }
        }
    } else if (req.body.banner) {
        if (typeof req.body.banner === "string") {
            try {
                const parsed = JSON.parse(req.body.banner)
                if (parsed?.url) {
                    event.banner = {
                        url: sanitizeOptionalHttpUrl(parsed.url, "Banner URL"),
                        public_id: typeof parsed.public_id === "string" ? parsed.public_id : ""
                    }
                } else {
                    event.banner = { url: sanitizeOptionalHttpUrl(req.body.banner, "Banner URL"), public_id: "" }
                }
            } catch {
                event.banner = { url: sanitizeOptionalHttpUrl(req.body.banner, "Banner URL"), public_id: "" }
            }
        } else if (typeof req.body.banner === "object" && req.body.banner?.url) {
            event.banner = {
                url: sanitizeOptionalHttpUrl(req.body.banner.url, "Banner URL"),
                public_id: typeof req.body.banner.public_id === "string" ? req.body.banner.public_id : ""
            }
        }
    } else if (req.body.bannerUrl !== undefined) {
        if (typeof req.body.bannerUrl === "string" && req.body.bannerUrl.trim()) {
            event.banner = { url: sanitizeOptionalHttpUrl(req.body.bannerUrl, "Banner URL"), public_id: "" }
        } else if (req.body.bannerUrl === "") {
            event.banner = { url: "", public_id: "" }
        }
    }

    const adBannerLocalPath = req.files?.advertisementBanner?.[0]?.path
    if (adBannerLocalPath) {
        const uploadedAd = await uploadOnCloudinary(adBannerLocalPath, "eventhub/advertisements")
        if (uploadedAd?.url) {
            if (event.advertisementBanner?.public_id) {
                await deletFromCloudinary(event.advertisementBanner.public_id)
            }
            event.advertisementBanner = {
                url: uploadedAd.url,
                public_id: uploadedAd.public_id,
                redirectUrl: sanitizeOptionalHttpUrl(
                    req.body.advertisementRedirectUrl || event.advertisementBanner?.redirectUrl || "",
                    "Advertisement redirect URL"
                )
            }
        }
    } else if (req.body.advertisementBanner) {
        if (typeof req.body.advertisementBanner === "string") {
            try {
                const parsed = JSON.parse(req.body.advertisementBanner)
                event.advertisementBanner = {
                    url: parsed.url || req.body.advertisementBanner,
                    public_id: parsed.public_id || "",
                    redirectUrl: sanitizeOptionalHttpUrl(
                        parsed.redirectUrl || req.body.advertisementRedirectUrl || event.advertisementBanner?.redirectUrl || "",
                        "Advertisement redirect URL"
                    )
                }
            } catch {
                if (req.body.advertisementBanner.startsWith("http")) {
                    event.advertisementBanner = {
                        url: req.body.advertisementBanner,
                        public_id: "",
                        redirectUrl: sanitizeOptionalHttpUrl(
                            req.body.advertisementRedirectUrl || event.advertisementBanner?.redirectUrl || "",
                            "Advertisement redirect URL"
                        )
                    }
                }
            }
        } else if (typeof req.body.advertisementBanner === "object" && req.body.advertisementBanner?.url) {
            event.advertisementBanner = {
                url: req.body.advertisementBanner.url,
                public_id: req.body.advertisementBanner.public_id || "",
                redirectUrl: sanitizeOptionalHttpUrl(
                    req.body.advertisementBanner.redirectUrl || req.body.advertisementRedirectUrl || event.advertisementBanner?.redirectUrl || "",
                    "Advertisement redirect URL"
                )
            }
        }
    }

    const paymentQrLocalPath = req.files?.paymentQrCode?.[0]?.path
    if (paymentQrLocalPath) {
        const uploadedQr = await uploadOnCloudinary(paymentQrLocalPath, "eventhub/payment_qrs")
        if (uploadedQr?.url) {
            if (event.paymentQrCode?.public_id) {
                await deletFromCloudinary(event.paymentQrCode.public_id).catch(() => {})
            }
            event.paymentQrCode = { url: uploadedQr.url, public_id: uploadedQr.public_id }
        }
    } else if (req.body.removePaymentQrCode === "true") {
        if (event.paymentQrCode?.public_id) {
            await deletFromCloudinary(event.paymentQrCode.public_id).catch(() => {})
        }
        event.paymentQrCode = { url: "", public_id: "" }
    }

    const demoLocalPath = req.files?.demoDocument?.[0]?.path || req.files?.demoPpt?.[0]?.path
    if (demoLocalPath) {
        const demoFile = req.files?.demoDocument?.[0] || req.files?.demoPpt?.[0]
        const maxSizeMB = event.submissionSettings?.maxSizeMB || 15
        const maxBytes = maxSizeMB * 1024 * 1024

        if (demoFile.size > maxBytes) {
            if (fs.existsSync(demoLocalPath)) fs.unlinkSync(demoLocalPath)
            throw new ApiError(400, `Demo PPT size exceeds the allowed limit of ${maxSizeMB} MB`)
        }

        const uploadedDemo = await uploadOnCloudinary(demoLocalPath, "eventhub/demo_documents")
        if (uploadedDemo?.url) {
            if (event.submissionSettings?.demoDocument?.public_id) {
                await deletFromCloudinary(event.submissionSettings.demoDocument.public_id)
            }
            if (!event.submissionSettings) {
                event.submissionSettings = {}
            }
            event.submissionSettings.demoDocument = {
                url: uploadedDemo.url,
                public_id: uploadedDemo.public_id,
                originalName: demoFile.originalname || ""
            }
        }
    }

    const rulebookFile = req.files?.rulebookDocument?.[0]
    if (rulebookFile?.path) {
        if (rulebookFile.mimetype !== "application/pdf") {
            if (fs.existsSync(rulebookFile.path)) fs.unlinkSync(rulebookFile.path)
            throw new ApiError(400, "Rulebook must be a PDF file")
        }
        if (rulebookFile.size > 5 * 1024 * 1024) {
            if (fs.existsSync(rulebookFile.path)) fs.unlinkSync(rulebookFile.path)
            throw new ApiError(400, "Rulebook PDF size must not exceed 5 MB")
        }
        const uploadedRulebook = await uploadOnCloudinary(rulebookFile.path, "eventhub/rulebooks")
        if (uploadedRulebook?.url) {
            if (event.rulebookDocument?.public_id) {
                await deletFromCloudinary(event.rulebookDocument.public_id).catch(() => {})
            }
            event.rulebookDocument = {
                url: uploadedRulebook.url,
                public_id: uploadedRulebook.public_id,
                originalName: rulebookFile.originalname || "rulebook.pdf"
            }
        }
    } else if (req.body.removeRulebookDocument === "true") {
        if (event.rulebookDocument?.public_id) {
            await deletFromCloudinary(event.rulebookDocument.public_id).catch(() => {})
        }
        event.rulebookDocument = { url: "", public_id: "", originalName: "" }
    }

    const updatableFields = [
        "title",
        "description",
        "category",
        "otherCategoryDetails",
        "department",
        "venue",
        "startDate",
        "endDate",
        "registrationEndDate",
        "participationType",
        "registrationFee",
        "paymentUpiId",
        "paymentCollectionMode",
        "eligibility",
        "maxParticipants",
        "rules",
        "termsAndConditions",
        "status",
        "isPublished"
    ]

    for (const field of updatableFields) {
        if (req.body[field] !== undefined) {
            if (field === "maxParticipants") {
                const cap = Number(req.body.maxParticipants)
                if (!Number.isInteger(cap) || cap < 1 || cap > 100000) {
                    throw new ApiError(400, "maxParticipants must be a whole number between 1 and 100000")
                }
                event.maxParticipants = cap
            } else if (field === "registrationFee") {
                const fee = Number(req.body.registrationFee)
                if (!Number.isFinite(fee) || fee < 0 || fee > 1000000) {
                    throw new ApiError(400, "registrationFee must be a finite number between 0 and 1000000")
                }
                event.registrationFee = Math.round(fee * 100) / 100
                event.commissionRatePercent = resolveCommissionPercent(event.registrationFee)
            } else if (field === "paymentCollectionMode") {
                const mode = String(req.body.paymentCollectionMode || "").trim()
                if (!["manual_upi", "razorpay"].includes(mode)) {
                    throw new ApiError(400, "paymentCollectionMode must be 'manual_upi' or 'razorpay'")
                }
                event.paymentCollectionMode = mode
            } else if (field === "rules" && typeof req.body.rules === "string") {
                try {
                    event.rules = JSON.parse(req.body.rules)
                } catch {
                    event.rules = req.body.rules.split("\n").map(r => r.trim()).filter(Boolean)
                }
            } else if (field === "paymentUpiId") {
                const nextUpi = String(req.body.paymentUpiId || "").trim()
                const wouldWipeUpi =
                    Boolean(event.paymentUpiId) &&
                    !nextUpi &&
                    req.body.clearPaymentUpi !== "true" &&
                    req.body.paymentUpiDirty !== "true"
                if (!wouldWipeUpi) {
                    event.paymentUpiId = nextUpi
                }
            } else {
                event[field] = req.body[field]
            }
        }
    }

    if (req.body.submissionSettings !== undefined) {
        const nextSettings = normalizeSubmissionSettings(
            req.body.submissionSettings,
            event.submissionSettings,
            event.registrationFee
        )
        if (event.submissionSettings?.demoDocument?.url && !nextSettings.demoDocument?.url) {
            nextSettings.demoDocument = event.submissionSettings.demoDocument
        }
        event.submissionSettings = nextSettings
        if (req.body.registrationFee === undefined && nextSettings.initialRegistrationFee !== event.registrationFee) {
            event.registrationFee = nextSettings.initialRegistrationFee
        } else {
            event.submissionSettings.initialRegistrationFee = event.registrationFee
        }
        event.markModified("submissionSettings")
    } else if (req.body.registrationFee !== undefined && event.submissionSettings) {
        event.submissionSettings.initialRegistrationFee = event.registrationFee
        event.markModified("submissionSettings")
    }

    if (req.body.formConfiguration !== undefined) {
        event.formConfiguration = normalizeFormConfiguration(req.body.formConfiguration, event.formConfiguration)
        event.markModified("formConfiguration")
    }

    if (req.body.organiserNote !== undefined) {
        if (!event.submissionSettings) {
            event.submissionSettings = {}
        }
        event.submissionSettings.organiserNote = req.body.organiserNote.trim()
    }

    if (req.body.budget !== undefined) {
        let parsedBudget = req.body.budget
        if (typeof parsedBudget === "string") {
            try {
                parsedBudget = JSON.parse(parsedBudget)
            } catch {
                parsedBudget = { totalAllocated: Number(parsedBudget) || 0, totalSpent: 0, categories: [] }
            }
        }
        if (typeof parsedBudget === "object" && parsedBudget !== null) {
            const totalAllocated = Math.max(0, Number.isFinite(Number(parsedBudget.totalAllocated)) ? Number(parsedBudget.totalAllocated) : 0)
            const totalSpent = event.budget?.totalSpent || 0
            const existingCatSpent = new Map(
                (event.budget?.categories || []).map(c => [c.name, c.spentAmount || 0])
            )
            const categories = Array.isArray(parsedBudget.categories)
                ? parsedBudget.categories
                    .filter(c => c && c.name)
                    .map(c => ({
                        name: String(c.name).trim(),
                        allocatedAmount: Math.max(0, Number.isFinite(Number(c.allocatedAmount ?? c.allocated)) ? Number(c.allocatedAmount ?? c.allocated) : 0),
                        spentAmount: existingCatSpent.get(String(c.name).trim()) || 0,
                        otherCategoryDetails: String(c.otherCategoryDetails || "")
                    }))
                : []

            // Guard against stale/public-serialized edit forms silently wiping an existing budget to 0
            const wouldSilentlyWipe =
                (event.budget?.totalAllocated || 0) > 0 &&
                totalAllocated === 0 &&
                categories.length === 0 &&
                req.body.clearBudget !== "true" &&
                req.body.budgetDirty !== "true"

            if (!wouldSilentlyWipe) {
                event.budget = {
                    totalAllocated,
                    totalSpent,
                    categories
                }
                event.markModified("budget")
            }
        }
    }

    if (req.body.certificate !== undefined) {
        const parsedCert = parseMaybeJson(req.body.certificate, {}) || {}
        const validTypes = ["Participation", "Merit", "Appreciation", "None"]
        const isProvided = parsedCert.isProvided !== undefined
            ? Boolean(parsedCert.isProvided)
            : Boolean(event.certificate?.isProvided ?? true)
        const certType = validTypes.includes(parsedCert.type)
            ? parsedCert.type
            : (event.certificate?.type || (isProvided ? "Participation" : "None"))
        event.certificate = { isProvided, type: certType }
        event.markModified("certificate")
    }

    if (req.body.isAiChatEnabled !== undefined) {
        event.isAiChatEnabled = req.body.isAiChatEnabled === true || req.body.isAiChatEnabled === "true" || req.body.isAiChatEnabled === 1
    }

    const wasPassGenerationEnabled = event.isPassGenerationEnabled !== false
    if (req.body.isPassGenerationEnabled !== undefined) {
        event.isPassGenerationEnabled = req.body.isPassGenerationEnabled === true || req.body.isPassGenerationEnabled === "true" || req.body.isPassGenerationEnabled === 1
    }

    if (req.body.isMealDistributionEnabled !== undefined) {
        event.isMealDistributionEnabled = req.body.isMealDistributionEnabled === true || req.body.isMealDistributionEnabled === "true" || req.body.isMealDistributionEnabled === 1
    }

    if (req.body.foodSlots !== undefined) {
        event.foodSlots = normalizeFoodSlots(req.body.foodSlots, event.foodSlots)
    }

    if (req.body.customQuestions !== undefined) {
        event.customQuestions = normalizeCustomQuestions(req.body.customQuestions, event.customQuestions)
    }

    if (req.body.prizes !== undefined) {
        event.prizes = normalizePrizes(req.body.prizes)
        event.markModified("prizes")
    }

    const updatedHasMonetaryPrize = (event.prizes?.totalPool || 0) > 0 ||
        (event.prizes?.tiers || []).some(t => Number(t.amount) > 0)
    if (req.body.collectWinnerBankDetails !== undefined) {
        const wantBank = req.body.collectWinnerBankDetails === true || req.body.collectWinnerBankDetails === "true" || req.body.collectWinnerBankDetails === 1
        event.collectWinnerBankDetails = updatedHasMonetaryPrize && wantBank
    } else if (!updatedHasMonetaryPrize) {
        event.collectWinnerBankDetails = false
    }

    if (!["Cancelled", "Deleted", "Draft"].includes(event.status)) {
        event.status = computeEffectiveEventStatus({
            status: "Upcoming",
            startDate: event.startDate,
            endDate: event.endDate
        })
    }

    await event.save()
    await deleteCache(`event:${event._id}`)
    await deleteCache(`event:pub:${event._id}`)
    await deleteCache(`events:${event.collegename}`)
    invalidateEventsL1Cache()
    await deleteCachePattern("events:*")
    invalidateEventRagCache(event._id).catch(() => {})
    invalidateCollegeAnalyticsCaches(event.collegename, event._id).catch(() => {})
    syncEventToVectorStore(event).catch(err => console.error("AI Sync Error on updateEvent:", err.message))

    let responseMessage = "Event updated successfully"
    if (!wasPassGenerationEnabled && event.isPassGenerationEnabled === true) {
        const backfill = await backfillMissingEventHallPasses(event, {
            sendEmails: true,
            trigger: "reg-pass-enabled"
        }).catch(() => ({ totalEligible: 0, qrGeneratedCount: 0, emailedCount: 0 }))
        if (backfill.totalEligible > 0) {
            responseMessage = `Event updated successfully. QR Hall Passes generated & emailed for ${backfill.totalEligible} confirmed team${backfill.totalEligible === 1 ? "" : "s"}.`
        }
    }

    return res.status(200).json(
        new ApiResponse(200, event, responseMessage)
    )
})

export const toggleRulesVisibility = asyncHandler(async (req, res) => {
    const { id } = req.params
    if (!mongoose.isValidObjectId(id)) {
        throw new ApiError(400, "Invalid event ID")
    }
    const event = await Event.findById(id)

    if (!event) {
        throw new ApiError(404, "Event not found")
    }

    if (event.createdBy.toString() !== req.user._id.toString() && req.user.role !== "admin") {
        throw new ApiError(403, "You do not have permission to modify this event")
    }

    event.rulesVisible = !event.rulesVisible
    if (!["Cancelled", "Deleted", "Draft"].includes(event.status)) {
        event.status = computeEffectiveEventStatus({
            status: "Upcoming",
            startDate: event.startDate,
            endDate: event.endDate
        })
    }

    await event.save()

    await deleteCache(`event:${event._id}`)

    return res.status(200).json(
        new ApiResponse(200, { rulesVisible: event.rulesVisible }, "Rules visibility toggled successfully")
    )
})

export const inviteCoordinator = asyncHandler(async (req, res) => {
    const { id } = req.params
    const studentEmail = req.body.studentEmail || req.body.email

    if (!studentEmail) {
        throw new ApiError(400, "Student email is required")
    }

    const event = await findEventSafely(id)
    if (!event) {
        throw new ApiError(404, "Event not found")
    }

    if (event.createdBy && event.createdBy.toString() !== req.user._id?.toString() && req.user.role !== "admin") {
        throw new ApiError(403, "Only the event organiser can invite coordinators")
    }

    if (typeof studentEmail !== "string" || !studentEmail.trim()) {
        throw new ApiError(400, "A valid student email address is required")
    }
    const student = await User.findOne({ email: studentEmail.toLowerCase().trim() })
    if (!student) {
        throw new ApiError(404, "Student with this email does not exist")
    }

    if (!isSameCollege(student.collegename, event.collegename)) {
        throw new ApiError(400, "Student must belong to the same college as the event")
    }

    const roleTrack = req.body.roleTrack || req.body.role || "Event Coordinator"
    const canReviewSubmissions = Boolean(req.body.canReviewSubmissions)

    const existingInvite = await Coordinator.findOne({
        userId: student._id,
        eventId: event._id,
        invitationStatus: { $in: ["pending", "accepted"] }
    })

    if (existingInvite) {
        throw new ApiError(409, `Student already has an active coordinator role for this event`)
    }

    const rawInvitationCode = generateInvitationCode()
    const hashedCode = hashToken(rawInvitationCode)
    const expiry = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000)

    const invite = await Coordinator.create({
        userId: student._id,
        organiserId: req.user._id,
        eventId: event._id,
        collegename: event.collegename,
        roleTrack,
        canReviewSubmissions,
        invitationCode: hashedCode,
        invitationExpiry: expiry,
        invitationStatus: "accepted",
        acceptedAt: new Date()
    })

    if (!event.coordinators.some(c => c.toString() === student._id.toString())) {
        event.coordinators.push(student._id)
        if (!["Cancelled", "Deleted", "Draft"].includes(event.status)) {
        event.status = computeEffectiveEventStatus({
            status: "Upcoming",
            startDate: event.startDate,
            endDate: event.endDate
        })
    }

    await event.save()
    }

    await deleteCache(`event:${event._id}`)
    await deleteCache(`event:pub:${event._id}`)
    invalidateEventsL1Cache()
    await deleteCachePattern("events:*")
    if (event.collegename) {
        await deleteCache(`events:${event.collegename}`)
    }

    return res.status(201).json(
        new ApiResponse(
            201,
            {
                invitationId: invite._id,
                student: {
                    _id: student._id,
                    name: student.name,
                    email: student.email,
                    department: student.department || ""
                },
                roleTrack,
                canReviewSubmissions,
                status: "accepted",
                expiry
            },
            "Coordinator appointed successfully"
        )
    )
})

export const getEventCoordinators = asyncHandler(async (req, res) => {
    const { id } = req.params

    const event = await findEventSafely(id)
    if (!event) {
        throw new ApiError(404, "Event not found")
    }

    await assertEventAccess(event, req.user, {
        allowCollegeStaff: true,
        errorMessage: "Access denied: Insufficient permissions to view event coordinators"
    })

    const coordinators = await Coordinator.find({ eventId: event._id })
        .populate("userId", "name email phonenumber department collegename profilePicture")
        .sort({ createdAt: -1 })

    return res.status(200).json(
        new ApiResponse(200, coordinators, "Event coordinators fetched successfully")
    )
})

export const removeCoordinator = asyncHandler(async (req, res) => {
    const { id, coordinatorId } = req.params
    if (!mongoose.isValidObjectId(coordinatorId)) {
        throw new ApiError(400, "Invalid coordinator ID")
    }

    const event = await findEventSafely(id)
    if (!event) {
        throw new ApiError(404, "Event not found")
    }

    if (event.createdBy && event.createdBy.toString() !== req.user._id?.toString() && req.user.role !== "admin") {
        throw new ApiError(403, "Only the event organiser can remove coordinators")
    }

    const deletedCoordinator = await Coordinator.findOneAndDelete({
        eventId: event._id,
        $or: [{ _id: coordinatorId }, { userId: coordinatorId }]
    })

    const idsToRemove = new Set([String(coordinatorId)])
    if (deletedCoordinator?._id) idsToRemove.add(String(deletedCoordinator._id))
    if (deletedCoordinator?.userId) idsToRemove.add(String(deletedCoordinator.userId))

    if (event.coordinators && Array.isArray(event.coordinators)) {
        event.coordinators = event.coordinators.filter(
            c => c && !idsToRemove.has(c.toString())
        )
        if (!["Cancelled", "Deleted", "Draft"].includes(event.status)) {
        event.status = computeEffectiveEventStatus({
            status: "Upcoming",
            startDate: event.startDate,
            endDate: event.endDate
        })
    }

    await event.save()
    }

    await deleteCache(`event:${event._id}`)
    await deleteCache(`event:pub:${event._id}`)
    invalidateEventsL1Cache()
    await deleteCachePattern("events:*")
    if (event.collegename) {
        await deleteCache(`events:${event.collegename}`)
    }

    return res.status(200).json(
        new ApiResponse(200, {}, "Coordinator removed successfully")
    )
})

export const updateCoordinatorPermissions = asyncHandler(async (req, res) => {
    const { id, coordinatorId } = req.params
    const { canReviewSubmissions } = req.body

    if (!mongoose.isValidObjectId(coordinatorId)) {
        throw new ApiError(400, "Invalid coordinator ID")
    }
    if (typeof canReviewSubmissions !== "boolean") {
        throw new ApiError(400, "canReviewSubmissions boolean value is required")
    }

    const event = await findEventSafely(id)
    if (!event) {
        throw new ApiError(404, "Event not found")
    }

    const isCreator = event.createdBy && event.createdBy.toString() === req.user._id?.toString()
    if (!isCreator && req.user.role !== "admin") {
        throw new ApiError(403, "Only the event organiser can grant or revoke PPT review access")
    }

    const coordinator = await Coordinator.findOneAndUpdate(
        {
            eventId: event._id,
            invitationStatus: "accepted",
            $or: [{ _id: coordinatorId }, { userId: coordinatorId }]
        },
        { $set: { canReviewSubmissions } },
        { new: true }
    ).populate("userId", "name email phonenumber department collegename profilePicture")

    if (!coordinator) {
        throw new ApiError(404, "Coordinator not found for this event")
    }

    return res.status(200).json(
        new ApiResponse(
            200,
            coordinator,
            `PPT review access ${canReviewSubmissions ? "granted to" : "revoked from"} coordinator`
        )
    )
})

export const getEventMentors = asyncHandler(async (req, res) => {
    const { id } = req.params
    if (!mongoose.isValidObjectId(id)) {
        throw new ApiError(400, "Invalid event ID")
    }
    const event = await Event.findById(id)
        .select("mentors status isPublished isArchived createdBy")
        .populate("mentors.userId", "name department profilePicture")
        .lean()

    if (!event || event.status === "Deleted") {
        throw new ApiError(404, "Event not found")
    }

    const actor = req.user || req.optionalUser || null
    const actorId = actor?._id ? String(actor._id) : ""
    const isPrivileged = Boolean(
        actor &&
        (actor.role === "admin" ||
            (event.createdBy && String(event.createdBy) === actorId) ||
            (await Coordinator.exists({ eventId: event._id, userId: actorId, invitationStatus: "accepted" })))
    )
    const isPubliclyVisible =
        event.isPublished === true &&
        event.isArchived !== true &&
        !["Draft", "Deleted"].includes(event.status)

    if (!isPubliclyVisible && !isPrivileged) {
        throw new ApiError(404, "Event not found")
    }

    const safeMentors = (event.mentors || []).map((m) => {
        if (!m || typeof m !== "object") return m
        const { email: _mEmail, assignedBy: _assignedBy, ...rest } = m
        return rest
    })

    return res.status(200).json(
        new ApiResponse(200, safeMentors, "Event mentors fetched successfully")
    )
})

export const assignMentor = asyncHandler(async (req, res) => {
    const { id } = req.params
    const { name, email, department, expertise } = req.body

    const normalizedEmail = (email || "").toLowerCase().trim()
    if (!normalizedEmail || !normalizedEmail.includes("@")) {
        throw new ApiError(400, "A valid mentor email address is required")
    }

    const event = await findEventSafely(id)
    if (!event) {
        throw new ApiError(404, "Event not found")
    }

    const { allowed, roleLabel } = await canManageEventMentors(event, req.user)
    if (!allowed) {
        throw new ApiError(403, "Only organiser or appointed event coordinators can assign mentors")
    }

    if (!Array.isArray(event.mentors)) {
        event.mentors = []
    }

    if (event.mentors.some(m => m.email?.toLowerCase() === normalizedEmail)) {
        throw new ApiError(409, `${normalizedEmail} is already assigned as a mentor for this event`)
    }

    const matchedUser = await User.findOne({ email: normalizedEmail }).select("name email department profilePicture")
    const mentorName = (name || "").trim() || matchedUser?.name || normalizedEmail.split("@")[0]

    event.mentors.push({
        userId: matchedUser?._id || null,
        name: mentorName,
        email: normalizedEmail,
        department: (department || "").trim() || matchedUser?.department || "",
        expertise: (expertise || "").trim() || "Project & Track Mentor",
        assignedBy: req.user._id,
        assignedByRole: roleLabel,
        assignedAt: new Date()
    })

    event.markModified("mentors")
    if (!["Cancelled", "Deleted", "Draft"].includes(event.status)) {
        event.status = computeEffectiveEventStatus({
            status: "Upcoming",
            startDate: event.startDate,
            endDate: event.endDate
        })
    }

    await event.save()

    await deleteCache(`event:${event._id}`)
    await deleteCache(`event:pub:${event._id}`)
    invalidateEventsL1Cache()
    await deleteCachePattern("events:*")
    if (event.collegename) {
        await deleteCache(`events:${event.collegename}`)
    }

    const populatedEvent = await Event.findById(event._id)
        .select("mentors")
        .populate("mentors.userId", "name email department profilePicture")

    return res.status(201).json(
        new ApiResponse(201, populatedEvent?.mentors || event.mentors, "Mentor assigned successfully")
    )
})

export const removeMentor = asyncHandler(async (req, res) => {
    const { id, mentorId } = req.params

    const event = await findEventSafely(id)
    if (!event) {
        throw new ApiError(404, "Event not found")
    }

    const { allowed } = await canManageEventMentors(event, req.user)
    if (!allowed) {
        throw new ApiError(403, "Only organiser or appointed event coordinators can remove mentors")
    }

    event.mentors = (event.mentors || []).filter(
        m => m && m._id?.toString() !== mentorId && m.email?.toLowerCase() !== mentorId.toLowerCase()
    )

    event.markModified("mentors")
    if (!["Cancelled", "Deleted", "Draft"].includes(event.status)) {
        event.status = computeEffectiveEventStatus({
            status: "Upcoming",
            startDate: event.startDate,
            endDate: event.endDate
        })
    }

    await event.save()

    await deleteCache(`event:${event._id}`)
    await deleteCache(`event:pub:${event._id}`)
    invalidateEventsL1Cache()
    await deleteCachePattern("events:*")
    if (event.collegename) {
        await deleteCache(`events:${event.collegename}`)
    }

    return res.status(200).json(
        new ApiResponse(200, event.mentors, "Mentor removed successfully")
    )
})

export const exportEventData = asyncHandler(async (req, res) => {
    const { id } = req.params
    if (!mongoose.isValidObjectId(id)) {
        throw new ApiError(400, "Invalid event ID")
    }
    const event = await Event.findById(id)
        .populate("createdBy", "name email department")
        .populate("coordinators", "name email phonenumber department")
        .lean()

    if (!event) {
        throw new ApiError(404, "Event not found")
    }

    await assertEventAccess(event, req.user, {
        allowCollegeStaff: true,
        errorMessage: "You do not have permission to export this event's data"
    })

    const enrichedEvent = enrichEventRegistrationState(event)
    let totalTeamsCount = 0
    let confirmedTeamsCount = 0
    let checkedInTeamsCount = 0
    let totalParticipants = 0
    const formattedTeams = []

    const teamCursor = Team.find({ eventId: id })
        .select("teamName registrationNumber registrationStatus paymentStatus submissionStatus domainTrack transactionId amountPaid detailsUnlocked checkedIn checkedInAt leaderId members customAnswers createdAt")
        .populate("leaderId", "name firstname lastname email phonenumber department collegename usn collegeId")
        .sort({ createdAt: 1 })
        .lean()
        .cursor({ batchSize: 200 })

    for await (const t of teamCursor) {
        totalTeamsCount += 1
        if (t.registrationStatus === "confirmed") confirmedTeamsCount += 1
        if (t.checkedIn) checkedInTeamsCount += 1
        totalParticipants += (Array.isArray(t.members) && t.members.length > 0 ? t.members.length : 1)

        const isLocked = t.detailsUnlocked === false
        formattedTeams.push({
            teamId: String(t._id),
            teamName: t.teamName || "Individual Entry",
            registrationNumber: t.registrationNumber || "",
            registrationStatus: t.registrationStatus || "",
            paymentStatus: t.paymentStatus || "",
            submissionStatus: t.submissionStatus || "not_required",
            domainTrack: t.domainTrack || "",
            transactionId: t.transactionId || "",
            amountPaid: Number(t.amountPaid || event.registrationFee || 0),
            detailsUnlocked: !isLocked,
            checkedIn: Boolean(t.checkedIn),
            checkedInAt: t.checkedInAt || null,
            leaderName: isLocked
                ? "Locked (Recharge wallet to unlock)"
                : t.leaderId?.name ||
                  `${t.leaderId?.firstname || ""} ${t.leaderId?.lastname || ""}`.trim() ||
                  t.members?.[0]?.name ||
                  "",
            leaderUsn: isLocked
                ? ""
                : (t.leaderId?.usn || t.leaderId?.collegeId || t.members?.[0]?.collegeId || t.members?.[0]?.usn || ""),
            leaderEmail: isLocked ? "" : (t.leaderId?.email || t.members?.[0]?.email || ""),
            leaderPhone: isLocked
                ? ""
                : (t.leaderId?.phonenumber || t.members?.[0]?.phonenumber || t.members?.[0]?.phone || ""),
            department: isLocked ? "" : (t.leaderId?.department || t.members?.[0]?.department || ""),
            customAnswers: isLocked ? [] : (Array.isArray(t.customAnswers) ? t.customAnswers : []),
            members: isLocked
                ? []
                : Array.isArray(t.members)
                    ? t.members.map((m) => ({
                        name: m.name || "",
                        email: m.email || "",
                        usn: m.usn || m.collegeId || "",
                        department: m.department || "",
                        phone: m.phonenumber || m.phone || ""
                    }))
                    : [],
            createdAt: t.createdAt || null
        })
    }

    let totalExpenses = 0
    let approvedExpenses = 0
    const formattedExpenses = []

    const expenseCursor = Expense.find({ eventId: id })
        .select("title description category requestedAmount amount approvedAmount approvalStatus status paymentStatus coordinatorId rejectionReason notes remarks createdAt")
        .populate("coordinatorId", "name email role")
        .sort({ createdAt: 1 })
        .lean()
        .cursor({ batchSize: 200 })

    for await (const ex of expenseCursor) {
        totalExpenses += (Number(ex.requestedAmount ?? ex.amount) || 0)
        if ((ex.approvalStatus || ex.status) === "approved") {
            approvedExpenses += (Number(ex.approvedAmount ?? ex.requestedAmount ?? ex.amount) || 0)
        }
        formattedExpenses.push({
            expenseId: String(ex._id),
            title: ex.title || ex.description || ex.category || "Expense",
            category: ex.category || "Other",
            amount: Number(ex.requestedAmount ?? ex.amount ?? 0),
            approvedAmount: Number(ex.approvedAmount ?? 0),
            status: ex.approvalStatus || ex.status || "pending",
            paymentStatus: ex.paymentStatus || "pending",
            submittedBy: ex.coordinatorId?.name || ex.coordinatorId?.email || "",
            notes: ex.rejectionReason || ex.notes || ex.remarks || "",
            createdAt: ex.createdAt || null
        })
    }

    return res.status(200).json(
        new ApiResponse(
            200,
            {
                exportedAt: new Date().toISOString(),
                event: {
                    id: String(enrichedEvent._id),
                    title: enrichedEvent.title,
                    category: enrichedEvent.category,
                    department: enrichedEvent.department,
                    collegename: enrichedEvent.collegename,
                    venue: enrichedEvent.venue,
                    status: enrichedEvent.status,
                    registrationStatus: enrichedEvent.registrationStatus,
                    startDate: enrichedEvent.startDate,
                    endDate: enrichedEvent.endDate,
                    registrationStartDate: enrichedEvent.registrationStartDate,
                    registrationEndDate: enrichedEvent.registrationEndDate,
                    participationType: enrichedEvent.participationType,
                    teamSize: enrichedEvent.teamSize,
                    maxParticipants: enrichedEvent.maxParticipants,
                    registrationFee: enrichedEvent.registrationFee || 0,
                    prizes: enrichedEvent.prizes || {},
                    description: enrichedEvent.description || "",
                    rules: enrichedEvent.rules || []
                },
                summary: {
                    totalTeams: totalTeamsCount,
                    confirmedTeams: confirmedTeamsCount,
                    checkedInTeams: checkedInTeamsCount,
                    totalParticipants,
                    estimatedRevenue: confirmedTeamsCount * Number(event.registrationFee || 0),
                    totalExpenses,
                    approvedExpenses
                },
                teams: formattedTeams,
                expenses: formattedExpenses
            },
            "Event export data generated successfully"
        )
    )
})

export const deleteEvent = asyncHandler(async (req, res) => {
    const { id } = req.params
    if (!mongoose.isValidObjectId(id)) {
        throw new ApiError(400, "Invalid event ID")
    }
    const event = await Event.findById(id)

    if (!event) {
        throw new ApiError(404, "Event not found")
    }

    const isCreator = event.createdBy?.toString() === req.user._id?.toString()
    const isAdmin = req.user.role === "admin"

    if (!isCreator && !isAdmin) {
        throw new ApiError(403, "You do not have permission to delete this event")
    }

    const now = new Date()
    const purgeAt = new Date(now.getTime() + 3 * 24 * 60 * 60 * 1000)
    const reason = String(req.body?.reason || "Deleted by organiser").trim()

    event.isDeleted = true
    event.deletedAt = now
    event.deletedBy = req.user._id
    event.deleteReason = reason
    event.purgeAt = purgeAt
    await event.save({ validateBeforeSave: false })

    const cascadePatch = {
        $set: {
            isDeleted: true,
            deletedAt: now,
            deletedBy: req.user._id,
            deleteReason: "Parent event deleted",
            purgeAt
        }
    }

    await Promise.all([
        Team.updateMany({ eventId: id, isDeleted: { $ne: true } }, cascadePatch).setOptions({ withDeleted: true }),
        Expense.updateMany({ eventId: id, isDeleted: { $ne: true } }, cascadePatch).setOptions({ withDeleted: true }),
        Coordinator.updateMany({ eventId: id, isDeleted: { $ne: true } }, cascadePatch).setOptions({ withDeleted: true })
    ])

    await Promise.all([
        deleteCache(`event:${id}`),
        deleteCache(`event:pub:${id}`),
        deleteCache(`events:${event.collegename}`),
        invalidateEventsL1Cache(),
        deleteCachePattern("events:*"),
        invalidateAdminCacheByPrefix("admin:cache:mgmt:")
    ])
    invalidateEventRagCache(id).catch(() => {})
    invalidateCollegeAnalyticsCaches(event.collegename, id).catch(() => {})

    return res.status(200).json(
        new ApiResponse(
            200,
            {
                id: String(event._id),
                deletedAt: now.toISOString(),
                purgeAt: purgeAt.toISOString(),
                retentionDays: 3
            },
            "Event & team registrations moved to Trash (recoverable by Admin for 3 days)"
        )
    )
})

export const warmEventCheckInCache = async (event) => {
    const confirmedTeams = await Team.find({
        eventId: event._id,
        registrationStatus: "confirmed"
    })
        .populate("leaderId", "name email phonenumber department")
        .lean()

    const TTL = 86400
    const teamsHashKey = `event:${event._id}:teams`
    const checkedInSetKey = `event:${event._id}:checked_in`
    const pendingSetKey = `event:${event._id}:pending_checkin`
    const lookupKey = `event:${event._id}:lookup`
    const metaKey = `event:${event._id}:meta`
    const mealEnabledKey = `event:${event._id}:meal:enabled`

    const foodSlotsList = Array.isArray(event.foodSlots) ? event.foodSlots : []
    const slotIds = new Set(foodSlotsList.map((s) => s.slotId).filter(Boolean))
    for (const team of confirmedTeams) {
        if (Array.isArray(team.mealClaims)) {
            for (const claim of team.mealClaims) {
                if (claim?.slotId) slotIds.add(claim.slotId)
            }
        }
    }

    const keysToReset = [
        teamsHashKey,
        checkedInSetKey,
        pendingSetKey,
        lookupKey,
        metaKey,
        ...Array.from(slotIds).map((sid) => `event:${event._id}:meal:${sid}:claimed`)
    ]
    await Promise.all(keysToReset.map((k) => redisClient.del(k)))

    let checkedInCount = 0
    let pendingCount = 0
    const mealClaimsBySlot = {}

    if (confirmedTeams.length > 0) {
        const hashPayload = {}
        const lookupPayload = {}
        const checkedInIds = []
        const pendingIds = []

        for (const team of confirmedTeams) {
            const regNo = team.registrationNumber || team._id.toString()
            const teamMealClaims = Array.isArray(team.mealClaims) ? team.mealClaims : []
            for (const claim of teamMealClaims) {
                if (claim?.slotId) {
                    if (!mealClaimsBySlot[claim.slotId]) mealClaimsBySlot[claim.slotId] = []
                    const mKey = (claim.memberKey || "team").toLowerCase().trim()
                    mealClaimsBySlot[claim.slotId].push(`${regNo}::${mKey}`)
                }
            }

            const teamSnapshot = {
                teamId: team._id.toString(),
                teamName: team.teamName,
                registrationNumber: regNo,
                leaderName: team.leaderId?.name || "",
                leaderEmail: team.leaderId?.email || "",
                leaderPhone: team.leaderId?.phonenumber || "",
                leaderDepartment: team.leaderId?.department || "",
                memberCount: team.members?.length || 1,
                members: (team.members || []).map(m => ({
                    name: m.name,
                    email: m.email,
                    phonenumber: m.phonenumber,
                    collegeId: m.collegeId || "",
                    department: m.department
                })),
                paymentMethod: team.paymentMethod,
                amountPaid: team.amountPaid,
                paymentStatus: team.paymentStatus,
                submissionStatus: team.submissionStatus,
                finalPayment: {
                    amount: team.finalPayment?.amount || 0,
                    status: team.finalPayment?.status || "not_required"
                },
                mealClaims: teamMealClaims.map((c) => ({
                    slotId: c.slotId,
                    slotName: c.slotName,
                    memberKey: (c.memberKey || "").toLowerCase().trim(),
                    memberName: c.memberName || "",
                    claimedAt: c.claimedAt || null
                })),
                checkedIn: !!team.checkedIn,
                checkedInAt: team.checkedInAt || null
            }

            hashPayload[regNo] = JSON.stringify(teamSnapshot)
            lookupPayload[team._id.toString()] = regNo

            if (team.teamName) {
                lookupPayload[team.teamName.toLowerCase().trim()] = regNo
            }
            if (team.leaderId?.phonenumber) {
                lookupPayload[team.leaderId.phonenumber.trim()] = regNo
            }

            if (team.checkedIn) {
                checkedInIds.push(regNo)
                checkedInCount++
            } else {
                pendingIds.push(regNo)
                pendingCount++
            }
        }

        const redisOps = [
            redisClient.hSet(teamsHashKey, hashPayload),
            redisClient.hSet(lookupKey, lookupPayload)
        ]

        if (checkedInIds.length > 0) {
            redisOps.push(redisClient.sAdd(checkedInSetKey, checkedInIds))
        }
        if (pendingIds.length > 0) {
            redisOps.push(redisClient.sAdd(pendingSetKey, pendingIds))
        }
        for (const [sid, regList] of Object.entries(mealClaimsBySlot)) {
            if (regList.length > 0) {
                redisOps.push(redisClient.sAdd(`event:${event._id}:meal:${sid}:claimed`, regList))
            }
        }

        await Promise.all(redisOps)
    }

    const serializedSlots = foodSlotsList.map((s) => ({
        slotId: s.slotId,
        name: s.name,
        startTime: s.startTime || "",
        endTime: s.endTime || "",
        isActive: s.isActive !== false
    }))

    const metaData = {
        eventId: event._id.toString(),
        eventTitle: event.title,
        collegename: event.collegename || "",
        createdBy: event.createdBy ? event.createdBy.toString() : "",
        isMealDistributionEnabled: event.isMealDistributionEnabled !== false ? "1" : "0",
        foodSlots: JSON.stringify(serializedSlots),
        loadedAt: new Date().toISOString(),
        totalConfirmed: String(confirmedTeams.length),
        checkedInCount: String(checkedInCount),
        pendingCount: String(pendingCount),
        status: "ready"
    }

    const finalizeOps = [
        redisClient.hSet(metaKey, metaData),
        redisClient.set(mealEnabledKey, event.isMealDistributionEnabled !== false ? "1" : "0", { EX: TTL }),
        redisClient.expire(teamsHashKey, TTL),
        redisClient.expire(checkedInSetKey, TTL),
        redisClient.expire(pendingSetKey, TTL),
        redisClient.expire(lookupKey, TTL),
        redisClient.expire(metaKey, TTL),
        ...serializedSlots.map((slot) =>
            redisClient.set(
                `event:${event._id}:meal:${slot.slotId}:active`,
                slot.isActive ? "1" : "0",
                { EX: TTL }
            )
        ),
        ...Object.keys(mealClaimsBySlot).map((sid) =>
            redisClient.expire(`event:${event._id}:meal:${sid}:claimed`, TTL)
        )
    ]

    await Promise.all(finalizeOps)

    return {
        eventId: event._id,
        eventTitle: event.title,
        totalConfirmed: confirmedTeams.length,
        checkedInCount,
        pendingCount,
        mealSlotsLoaded: serializedSlots.length,
        cacheTTLSeconds: TTL,
        loadedAt: metaData.loadedAt
    }
}

export const loadEventDataToRedis = asyncHandler(async (req, res) => {
    const { id } = req.params
    if (!mongoose.isValidObjectId(id)) {
        throw new ApiError(400, "Invalid event ID")
    }

    const event = await Event.findById(id)
    if (!event) {
        throw new ApiError(404, "Event not found")
    }

    if (event.collegename !== req.user.collegename?.toLowerCase().trim()) {
        throw new ApiError(403, "Access denied: Event belongs to another institution")
    }

    const isCreator = event.createdBy.toString() === req.user._id.toString()
    const isStaffOrAdmin = req.user.role === "admin"
    const isCoordinator =
        isCreator || isStaffOrAdmin
            ? false
            : Boolean(
                await Coordinator.exists({
                    eventId: event._id,
                    userId: req.user._id,
                    invitationStatus: "accepted"
                })
            )

    if (!isCreator && !isCoordinator && !isStaffOrAdmin) {
        throw new ApiError(403, "Only the event organiser or coordinator can pre-warm event data")
    }

    const summary = await warmEventCheckInCache(event)

    return res.status(200).json(
        new ApiResponse(200, summary, "Event data successfully locked and pre-warmed into Redis")
    )
})

export const getEventDayData = asyncHandler(async (req, res) => {
    const { id } = req.params
    if (!mongoose.isValidObjectId(id)) {
        throw new ApiError(400, "Invalid event ID")
    }
    const event = await Event.findById(id)
    if (!event) {
        throw new ApiError(404, "Event not found")
    }

    await assertEventAccess(event, req.user, {
        allowCollegeStaff: true,
        errorMessage: "Access denied: Insufficient permissions to view event day operations"
    })

    const metaKey = `event:${event._id}:meta`
    const meta = await redisClient.hGetAll(metaKey)

    if (!meta || !meta.eventId) {
        throw new ApiError(404, "Event data is not loaded in Redis yet. Please click 'Ready for Event' first.")
    }

    const checkedInCount = await redisClient.sCard(`event:${event._id}:checked_in`)
    const pendingCount = await redisClient.sCard(`event:${event._id}:pending_checkin`)

    return res.status(200).json(
        new ApiResponse(200, {
            ...meta,
            checkedInCount,
            pendingCount
        }, "Event day data fetched from Redis")
    )
})

export const uploadEventDocument = asyncHandler(async (req, res) => {
    const { id } = req.params
    const event = await findEventSafely(id)
    if (!event) {
        throw new ApiError(404, "Event not found")
    }

    await assertEventAccess(event, req.user, {
        allowCollegeStaff: true,
        errorMessage: "Only event coordinators or authorized organiser can upload AI documents"
    })

    const file = req.file
    if (!file) {
        throw new ApiError(400, "Please upload a PDF document (field name: 'document')")
    }

    try {
        const result = await uploadPdfToVectorStore(file.path, event._id, event.title, event.collegename)
        return res.status(200).json(
            new ApiResponse(200, result, "Document uploaded and vectorized successfully into Qdrant Cloud")
        )
    } finally {
        if (fs.existsSync(file.path)) {
            fs.unlinkSync(file.path)
        }
    }
})

export const syncEventToAi = asyncHandler(async (req, res) => {
    const { id } = req.params
    const event = await findEventSafely(id)
    if (!event) {
        throw new ApiError(404, "Event not found")
    }

    await assertEventAccess(event, req.user, {
        allowCollegeStaff: true,
        errorMessage: "Only event coordinators or authorized organiser can sync AI data"
    })

    await invalidateEventRagCache(event._id).catch(() => {})
    const result = await syncEventToVectorStore(event)
    return res.status(200).json(
        new ApiResponse(200, result, "Event metadata and rules successfully synced into Qdrant Cloud")
    )
})