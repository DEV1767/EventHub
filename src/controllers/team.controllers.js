import crypto from "crypto"
import mongoose from "mongoose"
import Team from "../models/team.models.js"
import Event from "../models/event.models.js"
import User from "../models/user.models.js"
import Coordinator from "../models/coordinator.models.js"
import WalletTransaction from "../models/walletTransaction.models.js"
import { ApiError, ApiResponse } from "../utils/apiHandler.js"
import asyncHandler from "../utils/asyncHandler.js"
import { uploadOnCloudinary, deletFromCloudinary } from "../utils/cloudinary.js"
import { dispatchNotificationWithFallback, sendDirectEmail } from "../utils/email.js"
import { buildSubmissionShortlistedEmailHtml } from "../utils/emailTemplates.js"
import {
    dispatchTeamRegistrationEmail,
    buildHallPassAttachments,
    sendTeamHallPassDirect,
    isTeamEligibleForHallPass
} from "../services/hallPassEmail.service.js"
import { warmEventCheckInCache } from "./event.controllers.js"
import redisClient from "../config/redis.js"
import { invalidateAuthUserCache } from "../middlewares/auth.middleware.js"
import { generateRegistrationQR, verifyQrPayload } from "../utils/qr.js"
import { encryptAccountNumber, decryptAccountNumber } from "../utils/crypto.js"
import { findEventSafely } from "./ai.controllers.js"
import { invalidateCollegeAnalyticsCaches } from "./analytics.controllers.js"
import { isSameCollege, assertPptReviewAccess, assertEventAccess } from "../utils/accessControl.js"
import { sanitizeOptionalHttpUrl, sanitizeOptionalGoogleDriveUrl } from "../utils/safeUrl.js"
import { escapeRegex } from "../middlewares/sanitize.middleware.js"
import {
    createRazorpayOrder,
    fetchRazorpayOrder,
    verifyRazorpayPaymentSignature
} from "../utils/razorpay.js"
import {
    DEFAULT_FREE_TEAM_LIMIT,
    ENABLE_TEAM_QUOTA_LOCK,
    calculateTeamPlatformFee,
    isUserSubscriptionActive,
    resolveCommissionPercent
} from "../utils/commission.js"
import { getOpsSnapshot } from "../services/opsConfig.service.js"

export const createTeamRazorpayOrder = asyncHandler(async (req, res) => {
    const { eventId } = req.params
    const event = await findEventSafely(eventId)
    if (!event) {
        throw new ApiError(404, "Event not found")
    }

    if (
        ["Cancelled", "Completed", "Draft", "Deleted"].includes(event.status) ||
        event.isPublished !== true ||
        event.isArchived === true ||
        event.registrationStatus === "Closed"
    ) {
        throw new ApiError(400, "Registration is closed for this event")
    }

    const now = new Date()
    if (event.registrationEndDate && now > new Date(event.registrationEndDate)) {
        throw new ApiError(400, "Registration deadline for this event has passed")
    }
    if (event.registrationStartDate && now < new Date(event.registrationStartDate)) {
        throw new ApiError(400, "Registration has not started yet")
    }
    if (event.registeredCount >= event.maxParticipants) {
        throw new ApiError(400, "Event registration capacity has been reached")
    }

    const existingTeam = await Team.findOne({ eventId, leaderId: req.user._id })
    if (existingTeam) {
        throw new ApiError(409, "You have already registered for this event")
    }

    const isCoordinatorBlocked =
        (Array.isArray(event.coordinators) && event.coordinators.some(c => c && c.toString() === req.user._id.toString())) ||
        await Coordinator.exists({
            eventId: event._id,
            userId: req.user._id,
            invitationStatus: { $in: ["accepted", "pending"] }
        })
    if (isCoordinatorBlocked) {
        throw new ApiError(403, "Coordinators assigned to this event cannot participate or create a registration order for it.")
    }

    const effectiveFee = Number(event.registrationFee) > 0
        ? Number(event.registrationFee)
        : (Number(event.submissionSettings?.initialRegistrationFee) || 0)

    if (effectiveFee <= 0) {
        throw new ApiError(400, "This event does not require a registration fee")
    }

    if (event.paymentCollectionMode !== "razorpay") {
        throw new ApiError(400, "This event uses Manual UPI Screenshot verification rather than Razorpay")
    }

    const order = await createRazorpayOrder({
        amountRupees: effectiveFee,
        receipt: `reg_${String(eventId).slice(-8)}_${Date.now()}`,
        notes: {
            type: "team_registration",
            eventId: String(eventId),
            userId: String(req.user._id),
            amountRupees: String(effectiveFee)
        }
    })

    return res.status(200).json(
        new ApiResponse(
            200,
            {
                ...order,
                eventTitle: event.title,
                prefill: {
                    name: req.user.name || "",
                    email: req.user.email || "",
                    contact: req.user.phonenumber || ""
                }
            },
            "Razorpay registration order created"
        )
    )
})

export const registerTeam = asyncHandler(async (req, res) => {
    const { eventId } = req.params
    const { teamName, members, paymentMethod, transactionId, domainTrack = "", projectConcept = "" } = req.body

    const event = await findEventSafely(eventId)
    if (!event) {
        throw new ApiError(404, "Event not found")
    }

    if (
        ["Cancelled", "Completed", "Draft", "Deleted"].includes(event.status) ||
        event.isPublished !== true ||
        event.isArchived === true ||
        event.registrationStatus === "Closed"
    ) {
        throw new ApiError(400, "Registration is closed for this event")
    }

    const now = new Date()
    if (event.registrationEndDate && now > new Date(event.registrationEndDate)) {
        throw new ApiError(400, "Registration deadline for this event has passed")
    }

    if (event.registrationStartDate && now < new Date(event.registrationStartDate)) {
        throw new ApiError(400, "Registration has not started yet")
    }

    if (event.registeredCount >= event.maxParticipants) {
        throw new ApiError(400, "Event registration capacity has been reached")
    }

    let parsedMembers = []
    if (members) {
        if (typeof members === "string") {
            try {
                parsedMembers = JSON.parse(members)
            } catch {
                throw new ApiError(400, "Invalid members payload")
            }
        } else if (Array.isArray(members)) {
            parsedMembers = members
        }
    }

    const leaderMember = {
        userId: req.user._id,
        name: req.user.name,
        email: req.user.email,
        phonenumber: req.user.phonenumber,
        collegeId: req.user.collegeId || req.user.usn || "",
        department: req.user.department || ""
    }

    const seenEmails = new Set([String(req.user.email || "").toLowerCase()])
    const dedupedMembers = []
    for (const m of parsedMembers) {
        if (!m || typeof m !== "object") continue
        const email = String(m.email || "").trim().toLowerCase()
        if (!email || seenEmails.has(email)) continue
        seenEmails.add(email)
        dedupedMembers.push({
            name: String(m.name || "").trim(),
            email,
            phonenumber: String(m.phonenumber || "").trim(),
            collegeId: String(m.collegeId || m.usn || "").trim().toUpperCase(),
            department: String(m.department || "").trim().toUpperCase()
        })
    }

    const [existingUsers, activeCoordinators, existingTeam] = await Promise.all([
        dedupedMembers.length > 0
            ? User.find({ email: { $in: dedupedMembers.map(m => m.email) } }).select("_id email").lean()
            : Promise.resolve([]),
        Coordinator.find({
            eventId: event._id,
            invitationStatus: { $in: ["accepted", "pending"] }
        })
            .select("userId")
            .lean(),
        Team.findOne({
            eventId,
            $or: [
                { leaderId: req.user._id },
                { teamName: teamName?.trim() || req.user.name }
            ]
        }).select("_id").lean()
    ])

    if (dedupedMembers.length > 0) {
        const userIdByEmail = new Map(existingUsers.map(u => [String(u.email || "").toLowerCase().trim(), u._id]))
        dedupedMembers.forEach(m => {
            const matchedId = userIdByEmail.get(m.email)
            if (matchedId) {
                m.userId = matchedId
            }
        })
    }

    const allMembers = [leaderMember, ...dedupedMembers]
    const totalTeamSize = allMembers.length

    const coordinatorIdSet = new Set(
        (Array.isArray(event.coordinators) ? event.coordinators : [])
            .filter(Boolean)
            .map((id) => id.toString())
    )
    for (const c of activeCoordinators) {
        if (c?.userId) coordinatorIdSet.add(c.userId.toString())
    }

    if (coordinatorIdSet.has(req.user._id.toString())) {
        throw new ApiError(403, "Coordinators assigned to this event cannot participate or register a team for it.")
    }

    const coordinatorMember = dedupedMembers.find(
        (m) => m.userId && coordinatorIdSet.has(m.userId.toString())
    )
    if (coordinatorMember) {
        throw new ApiError(
            403,
            `${coordinatorMember.email} is an assigned coordinator for this event and cannot participate as a team member.`
        )
    }

    if (event.participationType === "Team") {
        if (totalTeamSize < event.teamSize.min) {
            throw new ApiError(400, `Team must have at least ${event.teamSize.min} members`)
        }
        if (totalTeamSize > event.teamSize.max) {
            throw new ApiError(400, `Team cannot exceed ${event.teamSize.max} members`)
        }
    } else if (event.participationType === "Individual") {
        if (totalTeamSize > 1) {
            throw new ApiError(400, "This is an individual participation event")
        }
    }

    if (existingTeam) {
        throw new ApiError(409, "You have already registered for this event or team name is taken")
    }

    let leaderIdCard = {
        url: req.user.idCard?.url || "",
        public_id: req.user.idCard?.public_id || ""
    }

    const leaderIdCardPath = req.files?.leaderIdCard?.[0]?.path || req.files?.idCard?.[0]?.path
    if (!leaderIdCard.url && !leaderIdCardPath) {
        throw new ApiError(400, "Team leader's college ID card is required. Please upload your ID card in your profile or attach it here.")
    }

    let resolvedDomainTrack = ""
    const tracksList = Array.isArray(event.formConfiguration?.tracks)
        ? event.formConfiguration.tracks.map(t => String(t || "").trim()).filter(Boolean)
        : []
    if (event.formConfiguration?.collectDomainTrack && tracksList.length > 0) {
        const requestedTrack = String(domainTrack || "").trim()
        const matchedTrack = tracksList.find(t => t.toLowerCase() === requestedTrack.toLowerCase())
        if (!matchedTrack) {
            throw new ApiError(400, "Please select a valid Track / Domain configured for this event")
        }
        resolvedDomainTrack = matchedTrack
    }

    let resolvedProjectConcept = ""
    if (event.formConfiguration?.collectProjectConcept) {
        resolvedProjectConcept = String(projectConcept || "").trim()
        if (event.formConfiguration.requireProjectConcept && !resolvedProjectConcept) {
            throw new ApiError(400, "Project Concept / Idea summary is required for this event")
        }
    }

    let submissionDocument = { url: "", public_id: "", originalName: "", submittedAt: undefined }
    if (req.files?.submissionDocument?.[0] || req.file?.fieldname === "submissionDocument") {
        throw new ApiError(400, "Direct PPT/PDF file upload is disabled. Submit a Google Drive link with view access.")
    }
    const rawDriveUrl = req.body?.submissionDriveUrl || req.body?.driveUrl || ""

    let customAnswers = []
    if (req.body.customAnswers) {
        try {
            customAnswers = typeof req.body.customAnswers === "string" ? JSON.parse(req.body.customAnswers) : req.body.customAnswers
        } catch {
            customAnswers = []
        }
    }

    const eventHasPrize = (event.prizes?.totalPool || 0) > 0 ||
        (event.prizes?.tiers || []).some(t => Number(t.amount) > 0)
    let winnerBankDetailsPayload = {
        accountHolderName: "",
        accountNumber: "",
        accountNumberLast4: "",
        ifscCode: "",
        bankName: ""
    }
    if (event.collectWinnerBankDetails && eventHasPrize) {
        let rawBank = req.body.winnerBankDetails
        if (typeof rawBank === "string") {
            try {
                rawBank = JSON.parse(rawBank)
            } catch {
                rawBank = {}
            }
        }
        if (rawBank?.useSavedBank === true) {
            const userWithBank = await User.findById(req.user._id).select("+savedPayoutBank.accountNumber")
            const sb = userWithBank?.savedPayoutBank
            if (!sb?.accountNumber || !sb?.accountHolderName || !sb?.ifscCode) {
                throw new ApiError(400, "No saved payout bank account found on your profile. Please enter your bank details.")
            }
            winnerBankDetailsPayload = {
                accountHolderName: sb.accountHolderName,
                accountNumber: sb.accountNumber,
                accountNumberLast4: sb.accountNumberLast4 || "",
                ifscCode: sb.ifscCode,
                bankName: sb.bankName || ""
            }
        } else {
            const holder = (rawBank?.accountHolderName || "").trim()
            const rawAcct = String(rawBank?.accountNumber || "").replace(/\s+/g, "").trim()
            const ifsc = String(rawBank?.ifscCode || "").trim().toUpperCase()
            const bName = (rawBank?.bankName || "").trim()

            if (holder.length < 2) {
                throw new ApiError(400, "Account holder name is required for prize payout")
            }
            if (!/^[0-9]{9,18}$/.test(rawAcct)) {
                throw new ApiError(400, "A valid bank account number (9-18 digits) is required for prize payout")
            }
            if (!/^[A-Z]{4}0[A-Z0-9]{6}$/.test(ifsc)) {
                throw new ApiError(400, "A valid 11-character IFSC code (e.g., SBIN0001234) is required for prize payout")
            }

            winnerBankDetailsPayload = {
                accountHolderName: holder,
                accountNumber: encryptAccountNumber(rawAcct),
                accountNumberLast4: rawAcct.slice(-4),
                ifscCode: ifsc,
                bankName: bName
            }

            if (rawBank?.saveToProfile !== false) {
                try {
                    await User.findByIdAndUpdate(req.user._id, { savedPayoutBank: winnerBankDetailsPayload })
                } catch (_) {}
            }
        }
    }

    const initialRegistrationFee = Number(event.registrationFee) > 0
        ? Number(event.registrationFee)
        : (Number(event.submissionSettings?.initialRegistrationFee) || 0)
    let submissionStatus = "not_required"
    let submissionDriveUrl = ""
    let effectiveFee = initialRegistrationFee
    let paymentStatus = effectiveFee > 0 ? "pending" : "not_required"
    let registrationStatus = effectiveFee > 0 ? "pending" : "confirmed"
    let amountPaid = 0
    let paymentScreenshot = { url: "", public_id: "" }

    if (event.submissionSettings?.isRequired) {
        registrationStatus = "pending"
        if (effectiveFee > 0) {
            // Paid initial registration: PPT Google Drive link unlocks only after payment verification
            submissionStatus = "awaiting_payment"
        } else {
            submissionDriveUrl = sanitizeOptionalGoogleDriveUrl(
                rawDriveUrl,
                "Google Drive presentation link"
            )
            if (!submissionDriveUrl) {
                throw new ApiError(400, "Google Drive presentation link is required for this event")
            }
            submissionDocument = {
                url: submissionDriveUrl,
                public_id: "",
                originalName: "Google Drive Presentation Link",
                submittedAt: new Date()
            }
            submissionStatus = "pending"
        }
    }

    let resolvedPaymentMethod = "free"
    let resolvedTransactionId = undefined
    let manualScreenshotPath = ""

    if (effectiveFee > 0) {
        amountPaid = effectiveFee
        const eventMode = event.paymentCollectionMode || "manual_upi"

        if (eventMode === "razorpay" || paymentMethod === "razorpay") {
            if (eventMode !== "razorpay") {
                throw new ApiError(400, "This event requires a verified manual UPI payment proof")
            }
            const rzpOrderId = String(req.body.razorpayOrderId || "").trim()
            const rzpPaymentId = String(req.body.razorpayPaymentId || "").trim()
            const rzpSignature = String(req.body.razorpaySignature || "").trim()

            if (!rzpOrderId || !rzpPaymentId || !rzpSignature) {
                throw new ApiError(400, "Razorpay payment confirmation (orderId, paymentId, signature) is required")
            }

            if (!verifyRazorpayPaymentSignature({
                orderId: rzpOrderId,
                paymentId: rzpPaymentId,
                signature: rzpSignature
            })) {
                throw new ApiError(400, "Invalid Razorpay payment signature")
            }

            const [existingTx, rzpOrder] = await Promise.all([
                Team.exists({ transactionId: rzpPaymentId }),
                fetchRazorpayOrder(rzpOrderId)
            ])
            if (existingTx) {
                throw new ApiError(409, "This Razorpay payment has already been used for a registration")
            }

            const orderNotesEvent = String(rzpOrder?.notes?.eventId || "").trim()
            const orderNotesUser = String(rzpOrder?.notes?.userId || "").trim()
            const orderNotesType = String(rzpOrder?.notes?.type || "").trim()
            const paidOrderRupees = Number(rzpOrder?.amount || 0) / 100
            if (!orderNotesEvent || orderNotesEvent !== String(eventId)) {
                throw new ApiError(400, "Razorpay order does not match this event")
            }
            if (!orderNotesUser || orderNotesUser !== String(req.user._id)) {
                throw new ApiError(403, "Razorpay order does not belong to your account")
            }
            if (orderNotesType && orderNotesType !== "team_registration") {
                throw new ApiError(400, "Razorpay order type is invalid for team registration")
            }
            if (paidOrderRupees + 0.01 < effectiveFee) {
                throw new ApiError(400, "Razorpay paid amount is less than the registration fee")
            }

            resolvedPaymentMethod = "razorpay"
            resolvedTransactionId = rzpPaymentId
            paymentStatus = "verified"
            registrationStatus = event.submissionSettings?.isRequired ? "pending" : "confirmed"
            if (event.submissionSettings?.isRequired) {
                submissionDriveUrl = sanitizeOptionalGoogleDriveUrl(
                    rawDriveUrl,
                    "Google Drive presentation link"
                )
                if (submissionDriveUrl) {
                    submissionDocument = {
                        url: submissionDriveUrl,
                        public_id: "",
                        originalName: "Google Drive Presentation Link",
                        submittedAt: new Date()
                    }
                    submissionStatus = "pending"
                } else {
                    submissionStatus = "pending"
                }
            }
        } else {
            if (paymentMethod !== "manual_upi") {
                throw new ApiError(400, "This event requires a verified manual UPI payment proof")
            }

            if (!transactionId || !/^\d{12}$/.test(transactionId.trim())) {
                throw new ApiError(400, "Manual UPI payment requires a valid 12-digit numeric transaction reference (UTR)")
            }

            const cleanTxnId = transactionId.trim()
            const existingTx = await Team.exists({
                $or: [
                    { transactionId: cleanTxnId, paymentStatus: { $ne: "rejected" } },
                    { "finalPayment.transactionId": cleanTxnId, "finalPayment.status": { $ne: "rejected" } }
                ]
            })
            if (existingTx) {
                throw new ApiError(409, "This UTR / transaction ID is not valid — it has already been used for another registration.")
            }

            manualScreenshotPath = req.files?.paymentScreenshot?.[0]?.path || req.file?.path || ""
            if (!manualScreenshotPath) {
                throw new ApiError(400, "Payment proof screenshot is required for manual UPI verification")
            }

            resolvedPaymentMethod = "manual_upi"
            resolvedTransactionId = transactionId.trim()
            paymentStatus = "pending"
            registrationStatus = "pending"
        }
    }

    const uploadedPublicIds = []
    let leaderIdCardUpdatedFromUpload = false
    if (leaderIdCardPath || manualScreenshotPath) {
        const [leaderIdCardUpload, screenshotUpload] = await Promise.all([
            leaderIdCardPath ? uploadOnCloudinary(leaderIdCardPath, "eventhub/id_cards") : Promise.resolve(null),
            manualScreenshotPath ? uploadOnCloudinary(manualScreenshotPath, "eventhub/payments") : Promise.resolve(null)
        ])

        if (leaderIdCardUpload?.url) {
            leaderIdCard = {
                url: leaderIdCardUpload.url,
                public_id: leaderIdCardUpload.public_id
            }
            if (leaderIdCardUpload.public_id) uploadedPublicIds.push(leaderIdCardUpload.public_id)
            leaderIdCardUpdatedFromUpload = true
        }
        if (!leaderIdCard.url) {
            if (screenshotUpload?.public_id) deletFromCloudinary(screenshotUpload.public_id).catch(() => {})
            throw new ApiError(500, "Failed to upload team leader's college ID card")
        }

        if (manualScreenshotPath) {
            if (!screenshotUpload?.url) {
                for (const pubId of uploadedPublicIds) deletFromCloudinary(pubId).catch(() => {})
                throw new ApiError(500, "Failed to upload payment receipt screenshot")
            }
            paymentScreenshot = {
                url: screenshotUpload.url,
                public_id: screenshotUpload.public_id
            }
            if (screenshotUpload.public_id) uploadedPublicIds.push(screenshotUpload.public_id)
        }
    }

    const randSuffix = crypto.randomBytes(3).toString("hex").toUpperCase()
    const regNumber = `REG-${Date.now().toString().slice(-6)}-${randSuffix}`

    const reservedEvent = await Event.findOneAndUpdate(
        { _id: eventId, $expr: { $lt: ["$registeredCount", "$maxParticipants"] } },
        { $inc: { registeredCount: 1 } },
        { new: true }
    )
    if (!reservedEvent) {
        for (const pubId of uploadedPublicIds) deletFromCloudinary(pubId).catch(() => {})
        throw new ApiError(400, "Event registration capacity has been reached")
    }

    const teamId = new mongoose.Types.ObjectId()
    let team
    let qrCode = ""
    try {
        if (isTeamEligibleForHallPass({ registrationStatus, submissionStatus, finalPayment: { status: "not_required" } }, event)) {
            qrCode = await generateRegistrationQR(teamId, regNumber, eventId)
        }
        team = await Team.create({
            _id: teamId,
            eventId,
            teamName: teamName?.trim() || `${req.user.name}'s Team`,
            domainTrack: resolvedDomainTrack,
            projectConcept: resolvedProjectConcept,
            leaderId: req.user._id,
            leaderIdCard,
            collegename: req.user.collegename,
            members: allMembers,
            paymentMethod: resolvedPaymentMethod,
            amountPaid,
            transactionId: resolvedTransactionId,
            paymentScreenshot,
            paymentStatus,
            registrationStatus,
            registrationNumber: regNumber,
            qrCode,
            submissionDocument,
            submissionDriveUrl,
            customAnswers,
            submissionStatus,
            winnerBankDetails: winnerBankDetailsPayload
        })

        // Quota & Wallet Auto-Deduct beyond freeTeamLimit (first 15 teams free, or admin-configurable)
        try {
            if (!ENABLE_TEAM_QUOTA_LOCK || event.isSubscriptionFree) {
                // Quota lock disabled for testing or admin exempted this event from fees
            } else {
                const opsSnap = await getOpsSnapshot().catch(() => null)
                const billingCfg = opsSnap?.billing || null
                const eventOwner = await User.findById(event.createdBy)
                    .select("walletBalance subscription")
                    .lean()

                if (!isUserSubscriptionActive(eventOwner)) {
                    const ownerCustomFree = eventOwner?.subscription?.customFreeTeamLimit
                    const freeLimit =
                        ownerCustomFree !== null && ownerCustomFree !== undefined && Number.isFinite(Number(ownerCustomFree))
                            ? Number(ownerCustomFree)
                            : Number(event.freeTeamLimit ?? billingCfg?.defaultFreeTeamLimit ?? DEFAULT_FREE_TEAM_LIMIT)

                    const commissionRate = resolveCommissionPercent(effectiveFee, billingCfg)
                    const platformFee = calculateTeamPlatformFee(effectiveFee, commissionRate, billingCfg)
                    if (platformFee > 0) {
                        const activeCount = typeof Team.countDocuments === "function"
                            ? await Team.countDocuments({
                                eventId,
                                registrationStatus: { $ne: "rejected" },
                                paymentStatus: { $ne: "rejected" }
                            })
                            : Number(reservedEvent.registeredCount || 1)

                        if (activeCount > freeLimit) {
                            const debitedOwner = await User.findOneAndUpdate(
                                { _id: event.createdBy, walletBalance: { $gte: platformFee } },
                                { $inc: { walletBalance: -platformFee } },
                                { new: true }
                            ).select("walletBalance")

                            if (debitedOwner) {
                                const newBalance = Math.round(Number(debitedOwner.walletBalance || 0) * 100) / 100
                                await Promise.all([
                                    Team.updateOne(
                                        { _id: team._id },
                                        { $set: { detailsUnlocked: true, platformFeeCharged: platformFee } }
                                    ),
                                    Event.updateOne({ _id: eventId }, { $inc: { unlockedTeamQuota: 1 } }),
                                    WalletTransaction.create({
                                        userId: event.createdBy,
                                        type: "debit",
                                        amount: platformFee,
                                        balanceAfter: newBalance,
                                        paymentMethod: "wallet",
                                        eventId,
                                        teamId: team._id,
                                        description: `${commissionRate}% team fee for "${team.teamName}" (${event.title})`,
                                        status: "completed"
                                    })
                                ])
                                team.detailsUnlocked = true
                                team.platformFeeCharged = platformFee
                            } else {
                                await Team.updateOne(
                                    { _id: team._id },
                                    { $set: { detailsUnlocked: false, platformFeeCharged: platformFee } }
                                )
                                team.detailsUnlocked = false
                                team.platformFeeCharged = platformFee
                            }
                        }
                    }
                }
            }
        } catch (walletErr) {
            console.warn("Wallet auto-deduct check skipped:", walletErr?.message)
        }
    } catch (createErr) {
        await Event.findOneAndUpdate(
            { _id: eventId, registeredCount: { $gt: 0 } },
            { $inc: { registeredCount: -1 } }
        )
        if (team?._id) {
            await Team.deleteOne({ _id: team._id }).catch(() => {})
        }
        for (const pubId of uploadedPublicIds) {
            deletFromCloudinary(pubId).catch(() => {})
        }
        throw createErr
    }

    if (leaderIdCardUpdatedFromUpload) {
        User.findByIdAndUpdate(req.user._id, { idCard: leaderIdCard })
            .then(() => invalidateAuthUserCache(req.user._id))
            .catch(() => {})
    }

    await team.populate("eventId", "title venue startDate endDate banner registrationFee paymentUpiId paymentQrCode paymentCollectionMode submissionSettings formConfiguration status isPassGenerationEnabled isMealDistributionEnabled")

    if (redisClient.isOpen) {
        Promise.all([
            redisClient.incr(`teams:ver:${eventId}`),
            invalidateCollegeAnalyticsCaches(event.collegename, eventId)
        ]).catch(() => {})
    }

    await dispatchTeamRegistrationEmail({
        team,
        event,
        leaderEmail: req.user.email,
        leaderName: req.user.name,
        deduplicationPrefix: "reg-create"
    })

    return res.status(201).json(
        new ApiResponse(201, team, "Team registered successfully")
    )
})

export const getMyRegistrations = asyncHandler(async (req, res) => {
    const cleanEmail = String(req.user.email || "").toLowerCase().trim()
    const registrations = await Team.find({
        $or: [
            { leaderId: req.user._id },
            { "members.userId": req.user._id },
            ...(cleanEmail ? [{ "members.email": cleanEmail }] : [])
        ]
    })
        .populate("eventId", "title venue startDate endDate banner registrationFee paymentUpiId paymentQrCode paymentCollectionMode submissionSettings formConfiguration status isPassGenerationEnabled isMealDistributionEnabled")
        .sort({ createdAt: -1 })
        .lean()

    const orphanedIds = []
    const activeRegistrations = []
    const memberBackfillIds = []
    const missingQrTargets = []

    for (const reg of registrations) {
        if (!reg.eventId) {
            orphanedIds.push(reg._id)
            continue
        }
        if (reg.eventId.status === "Deleted") {
            continue
        }

        if (cleanEmail && Array.isArray(reg.members)) {
            let memberMatched = false
            for (const m of reg.members) {
                if (m && m.email === cleanEmail && !m.userId) {
                    m.userId = req.user._id
                    memberMatched = true
                }
            }
            if (memberMatched) {
                memberBackfillIds.push(reg._id)
            }
        }

        if (isTeamEligibleForHallPass(reg, reg.eventId) && !reg.qrCode) {
            missingQrTargets.push(reg)
        }

        activeRegistrations.push(reg)
    }

    if (missingQrTargets.length > 0) {
        const qrUpdates = await Promise.all(
            missingQrTargets.map(async (reg) => {
                const regNo = reg.registrationNumber || reg._id.toString()
                const qr = await generateRegistrationQR(reg._id, regNo, reg.eventId._id || reg.eventId)
                reg.qrCode = qr
                return {
                    updateOne: {
                        filter: { _id: reg._id },
                        update: { $set: { qrCode: qr } }
                    }
                }
            })
        )
        Team.bulkWrite(qrUpdates).catch(() => {})
    }

    if (memberBackfillIds.length > 0 && cleanEmail) {
        Team.updateMany(
            { _id: { $in: memberBackfillIds }, "members.email": cleanEmail },
            { $set: { "members.$[m].userId": req.user._id } },
            { arrayFilters: [{ "m.email": cleanEmail, "m.userId": null }] }
        ).catch(() => {})
    }

    if (orphanedIds.length > 0) {
        Team.deleteMany({ _id: { $in: orphanedIds } }).catch(() => {})
    }

    return res.status(200).json(
        new ApiResponse(200, activeRegistrations, "Registrations fetched successfully")
    )
})

export const getEventTeams = asyncHandler(async (req, res) => {
    const { eventId } = req.params
    const { paymentStatus, registrationStatus, checkedIn, search } = req.query

    const event = mongoose.isValidObjectId(eventId)
        ? await Event.findById(eventId).select("createdBy status").lean()
        : null
    if (!event || event.status === "Deleted") {
        throw new ApiError(404, "Event not found")
    }

    const isCreator = event.createdBy?.toString() === req.user._id.toString()
    const isAdmin = req.user.role === "admin"
    const isCoordinator = (isCreator || isAdmin)
        ? false
        : await Coordinator.exists({
            eventId,
            userId: req.user._id,
            invitationStatus: "accepted"
        })

    if (!isCreator && !isCoordinator && !isAdmin) {
        throw new ApiError(403, "Access denied: You are not authorized to view this event's registrations")
    }

    const hasFilters = Boolean(
        (typeof paymentStatus === "string" && paymentStatus.trim()) ||
        (typeof registrationStatus === "string" && registrationStatus.trim()) ||
        checkedIn !== undefined ||
        (typeof search === "string" && search.trim())
    )

    const rawPage = req.query.page
    const rawLimit = req.query.limit
    const usePagination = rawPage !== undefined || rawLimit !== undefined
    const page = Math.max(1, Number.parseInt(rawPage, 10) || 1)
    const limit = Math.min(200, Math.max(1, Number.parseInt(rawLimit, 10) || 50))
    const skip = (page - 1) * limit

    let teamsCacheKey = ""
    if (!hasFilters && redisClient.isOpen) {
        try {
            const ver = (await redisClient.get(`teams:ver:${eventId}`)) || "0"
            teamsCacheKey = `teams:list:${eventId}:v${ver}:${usePagination ? `${page}:${limit}` : "all"}`
            const cachedRaw = await redisClient.get(teamsCacheKey)
            if (cachedRaw) {
                const cachedObj = JSON.parse(cachedRaw)
                if (usePagination) {
                    res.setHeader("X-Total-Count", String(cachedObj.totalTeams))
                    res.setHeader("X-Page", String(page))
                    res.setHeader("X-Total-Pages", String(Math.ceil(cachedObj.totalTeams / limit)))
                } else {
                    res.setHeader("X-Total-Count", String(cachedObj.teams.length))
                }
                const liveSnap = await getOpsSnapshot().catch(() => null)
                const liveResendLimit = Math.max(1, Number(liveSnap?.billing?.hallPassResendLimit || 3))
                const teamsWithLimit = cachedObj.teams.map((t) => ({
                    ...t,
                    hallPassResendLimit: liveResendLimit
                }))
                return res.status(200).json(
                    new ApiResponse(200, teamsWithLimit, "Event teams fetched successfully")
                )
            }
        } catch {
            teamsCacheKey = ""
        }
    }

    const filter = { eventId }
    if (typeof paymentStatus === "string" && paymentStatus.trim()) filter.paymentStatus = paymentStatus.trim()
    if (typeof registrationStatus === "string" && registrationStatus.trim()) filter.registrationStatus = registrationStatus.trim()
    if (checkedIn !== undefined) filter.checkedIn = checkedIn === "true"

    if (typeof search === "string" && search.trim()) {
        const safeSearch = escapeRegex(search)
        filter.$or = [
            { teamName: { $regex: safeSearch, $options: "i" } },
            { registrationNumber: { $regex: safeSearch, $options: "i" } },
            { transactionId: { $regex: safeSearch, $options: "i" } },
            { "members.name": { $regex: safeSearch, $options: "i" } },
            { "members.email": { $regex: safeSearch, $options: "i" } }
        ]
    }

    const skipAlreadyDone = true
    const teamsQuery = Team.find(filter)
        .populate("leaderId", "name email phonenumber collegename department idCard")
        .populate("members.userId", "name email idCard")
        .populate("verifiedBy", "name email")
        .populate("checkedInBy", "name email")
        .sort({ createdAt: -1 })
        .lean()

    let teams
    let totalTeams
    if (usePagination) {
        ;[teams, totalTeams] = await Promise.all([
            teamsQuery.skip(skip).limit(limit),
            Team.countDocuments(filter)
        ])
        res.setHeader("X-Total-Count", String(totalTeams))
        res.setHeader("X-Page", String(page))
        res.setHeader("X-Total-Pages", String(Math.ceil(totalTeams / limit)))
    } else {
        teams = await teamsQuery
        res.setHeader("X-Total-Count", String(teams.length))
    }

    const opsSnapForTeams = await getOpsSnapshot().catch(() => null)
    const liveHallPassResendLimit = Math.max(1, Number(opsSnapForTeams?.billing?.hallPassResendLimit || 3))

    // Single batched lookup to attach ID card URLs for teammates registered by email
    const emailsNeedingIdCard = new Set()
    for (const doc of teams) {
        if (ENABLE_TEAM_QUOTA_LOCK && doc.detailsUnlocked === false) continue
        if (Array.isArray(doc.members)) {
            for (const m of doc.members) {
                if (!m?.userId?.idCard?.url && m?.email) {
                    emailsNeedingIdCard.add(String(m.email).trim().toLowerCase())
                }
            }
        }
    }
    const emailIdCardMap = new Map()
    if (emailsNeedingIdCard.size > 0) {
        const matchedUsers = await User.find({
            email: { $in: Array.from(emailsNeedingIdCard) },
            "idCard.url": { $exists: true, $ne: "" }
        })
            .select("email idCard")
            .lean()
        for (const u of matchedUsers) {
            if (u?.email && u?.idCard?.url) {
                emailIdCardMap.set(String(u.email).trim().toLowerCase(), u.idCard.url)
            }
        }
    }

    const sanitizedTeams = teams.map((doc) => {
        const plain = typeof doc.toObject === "function" ? doc.toObject() : { ...doc }
        if (!ENABLE_TEAM_QUOTA_LOCK || plain.detailsUnlocked !== false) {
            const resolvedLeaderIdCardUrl =
                plain.leaderIdCard?.url || plain.leaderId?.idCard?.url || ""
            const leaderEmailLower = String(plain.leaderId?.email || "").trim().toLowerCase()
            const enrichedMembers = Array.isArray(plain.members)
                ? plain.members.map((m, idx) => {
                    const mEmailLower = String(m?.email || "").trim().toLowerCase()
                    const isLead =
                        idx === 0 ||
                        String(m?.role || "").toLowerCase().includes("lead") ||
                        (leaderEmailLower && mEmailLower === leaderEmailLower)
                    const memberCardUrl =
                        m?.userId?.idCard?.url ||
                        emailIdCardMap.get(mEmailLower) ||
                        (isLead ? resolvedLeaderIdCardUrl : "")
                    return {
                        ...m,
                        idCardUrl: memberCardUrl || ""
                    }
                })
                : []
            return {
                ...plain,
                leaderIdCard: resolvedLeaderIdCardUrl
                    ? { ...(plain.leaderIdCard || {}), url: resolvedLeaderIdCardUrl }
                    : plain.leaderIdCard || { url: "", public_id: "" },
                members: enrichedMembers,
                detailsLocked: false,
                hallPassResendLimit: liveHallPassResendLimit
            }
        }
        return {
            _id: plain._id,
            id: String(plain._id),
            eventId: plain.eventId,
            teamName: plain.teamName,
            registrationNumber: plain.registrationNumber,
            collegename: plain.collegename,
            paymentMethod: plain.paymentMethod,
            amountPaid: plain.amountPaid,
            transactionId: plain.transactionId,
            paymentScreenshot: plain.paymentScreenshot,
            paymentStatus: plain.paymentStatus,
            registrationStatus: plain.registrationStatus,
            finalPayment: plain.finalPayment,
            checkedIn: plain.checkedIn,
            createdAt: plain.createdAt,
            detailsUnlocked: false,
            detailsLocked: true,
            platformFeeDue: Number(plain.platformFeeCharged || 0),
            memberCount: Array.isArray(plain.members) && plain.members.length > 0 ? plain.members.length : 1,
            members: [],
            leaderId: null,
            leaderIdCard: { url: "", public_id: "" }
        }
    })

    if (teamsCacheKey && redisClient.isOpen) {
        redisClient
            .set(
                teamsCacheKey,
                JSON.stringify({ teams: sanitizedTeams, totalTeams: usePagination ? totalTeams : sanitizedTeams.length }),
                { EX: 15 }
            )
            .catch(() => {})
    }

    return res.status(200).json(
        new ApiResponse(200, sanitizedTeams, "Event teams fetched successfully")
    )
})

export const verifyPayment = asyncHandler(async (req, res) => {
    const { teamId } = req.params
    const { status, rejectionReason } = req.body

    if (!["verified", "rejected"].includes(status)) {
        throw new ApiError(400, "Status must be either 'verified' or 'rejected'")
    }

    const team = await Team.findById(teamId).populate("eventId").populate("leaderId", "name email")
    if (!team) {
        throw new ApiError(404, "Team registration not found")
    }

    const event = team.eventId
    if (!event) {
        throw new ApiError(404, "Associated event not found")
    }
    if (req.user.role !== "admin" && !isSameCollege(event.collegename, req.user.collegename)) {
        throw new ApiError(403, "Access denied: Event belongs to another institution")
    }
    const isCreator = event.createdBy?.toString() === req.user._id.toString()
    const isCoordinator = await Coordinator.exists({
        eventId: event._id,
        userId: req.user._id,
        invitationStatus: "accepted"
    })
    const isAdmin = req.user.role === "admin"

    if (!isCreator && !isCoordinator && !isAdmin) {
        throw new ApiError(403, "Only the event organiser or authorized coordinator can verify payments")
    }

    if (!mongoose.isValidObjectId(teamId)) {
        throw new ApiError(400, "Invalid team ID")
    }
    const previousStatus = team.paymentStatus
    if (previousStatus === "not_required") {
        throw new ApiError(400, "No payment verification is required for this registration")
    }
    if (previousStatus === status) {
        throw new ApiError(400, `Payment is already ${status}`)
    }

    let capacityClaimed = false
    let capacityReleased = false
    if (status === "verified" && previousStatus === "rejected") {
        const claimedEvent = await Event.findOneAndUpdate(
            {
                _id: event._id,
                $or: [
                    { maxParticipants: { $lte: 0 } },
                    { maxParticipants: null },
                    { $expr: { $lt: ["$registeredCount", "$maxParticipants"] } }
                ]
            },
            { $inc: { registeredCount: 1 } },
            { new: true }
        )
        if (!claimedEvent) {
            throw new ApiError(400, "Event has reached maximum participant capacity; cannot re-verify rejected registration")
        }
        capacityClaimed = true
    } else if (status === "rejected" && previousStatus !== "rejected") {
        await Event.findOneAndUpdate(
            { _id: event._id, registeredCount: { $gt: 0 } },
            { $inc: { registeredCount: -1 } }
        )
        capacityReleased = true
    }

    const updateSet = {
        paymentStatus: status,
        verifiedBy: req.user._id,
        verifiedAt: new Date()
    }

    if (status === "verified") {
        updateSet.rejectionReason = ""
        if (event.submissionSettings?.isRequired) {
            const hasSubmittedDeck = Boolean(team.submissionDriveUrl || team.submissionDocument?.url)
            if (!hasSubmittedDeck) {
                updateSet.submissionStatus = "awaiting_submission"
                updateSet.registrationStatus = "pending"
            } else if (team.submissionStatus === "shortlisted" && (Number(event.submissionSettings?.finalParticipationFee) || 0) === 0) {
                updateSet.registrationStatus = "confirmed"
                if (!team.qrCode && isTeamEligibleForHallPass(team, event)) {
                    updateSet.qrCode = await generateRegistrationQR(team._id, team.registrationNumber, event._id)
                }
            } else {
                updateSet.registrationStatus = "pending"
            }
        } else {
            updateSet.registrationStatus = "confirmed"
            if (!team.qrCode && isTeamEligibleForHallPass(team, event)) {
                updateSet.qrCode = await generateRegistrationQR(team._id, team.registrationNumber, event._id)
            }
        }
    } else {
        updateSet.registrationStatus = "cancelled"
        updateSet.rejectionReason = rejectionReason || "Payment verification failed"
    }

    const updatedTeam = await Team.findOneAndUpdate(
        { _id: team._id, paymentStatus: previousStatus },
        { $set: updateSet },
        { new: true }
    ).populate("leaderId", "name email")

    if (!updatedTeam) {
        // Roll back capacity adjustment if a concurrent transition won
        if (capacityClaimed) {
            await Event.findOneAndUpdate(
                { _id: event._id, registeredCount: { $gt: 0 } },
                { $inc: { registeredCount: -1 } }
            ).catch(() => {})
        } else if (capacityReleased) {
            await Event.findOneAndUpdate(
                { _id: event._id },
                { $inc: { registeredCount: 1 } }
            ).catch(() => {})
        }
        throw new ApiError(409, "Payment status was modified concurrently; please refresh and retry")
    }

    Object.assign(team, updatedTeam.toObject())

    if (redisClient.isOpen) {
        Promise.all([
            redisClient.incr(`teams:ver:${event._id}`),
            invalidateCollegeAnalyticsCaches(event.collegename, event._id)
        ]).catch(() => {})
    }

    if (team.registrationStatus === "confirmed" && team.leaderId?.email) {
        await dispatchTeamRegistrationEmail({
            team,
            event,
            leaderEmail: team.leaderId.email,
            leaderName: team.leaderId.name,
            deduplicationPrefix: "reg-verify-pay"
        }).catch(() => {})
    }

    return res.status(200).json(
        new ApiResponse(200, team, `Payment successfully ${status}`)
    )
})

export const checkInTeam = asyncHandler(async (req, res) => {
    const { teamId } = req.params
    if (!mongoose.isValidObjectId(teamId)) {
        throw new ApiError(400, "Invalid team ID")
    }

    const team = await Team.findById(teamId).populate("eventId").populate("leaderId", "name email")
    if (!team) {
        throw new ApiError(404, "Team registration not found")
    }

    if (team.registrationStatus !== "confirmed") {
        throw new ApiError(400, "Cannot check in a team whose registration is not confirmed")
    }

    const event = team.eventId
    if (!event) {
        throw new ApiError(404, "Associated event not found")
    }
    if (req.user.role !== "admin" && !isSameCollege(event.collegename, req.user.collegename)) {
        throw new ApiError(403, "Access denied: Event belongs to another institution")
    }
    const isCreator = event.createdBy?.toString() === req.user._id.toString()
    const isCoordinator = await Coordinator.exists({
        eventId: event._id,
        userId: req.user._id,
        invitationStatus: "accepted"
    })
    const isAdmin = req.user.role === "admin"

    if (!isCreator && !isCoordinator && !isAdmin) {
        throw new ApiError(403, "Only the event organiser or authorized coordinator can perform check-in")
    }

    team.checkedIn = true
    team.checkedInAt = new Date()
    team.checkedInBy = req.user._id

    await team.save()

    const regNo = team.registrationNumber || team._id.toString()
    try {
        await Promise.all([
            redisClient.sRem(`event:${event._id}:pending_checkin`, regNo),
            redisClient.sAdd(`event:${event._id}:checked_in`, regNo)
        ])
        const rawTeam = await redisClient.hGet(`event:${event._id}:teams`, regNo)
        if (rawTeam) {
            const parsed = JSON.parse(rawTeam)
            parsed.checkedIn = true
            parsed.checkedInAt = team.checkedInAt
            await redisClient.hSet(`event:${event._id}:teams`, regNo, JSON.stringify(parsed))
        }
    } catch {
    }

    return res.status(200).json(
        new ApiResponse(200, team, "Team checked in successfully")
    )
})

export const reviewTeamSubmission = asyncHandler(async (req, res) => {
    const { teamId } = req.params
    if (!mongoose.isValidObjectId(teamId)) {
        throw new ApiError(400, "Invalid team ID")
    }
    const { status, feedback, sendEmail = false } = req.body

    if (!["shortlisted", "rejected", "pending"].includes(status)) {
        throw new ApiError(400, "Review status must be 'shortlisted', 'rejected', or 'pending'")
    }

    const team = await Team.findById(teamId).populate("eventId leaderId")
    if (!team) {
        throw new ApiError(404, "Team registration not found")
    }

    const event = team.eventId
    await assertPptReviewAccess(event, req.user)

    if (!event?.submissionSettings?.isRequired) {
        throw new ApiError(400, "PPT submission is not required for this event")
    }

    if (status === "shortlisted") {
        const initialFee = Number(event.registrationFee || event.submissionSettings?.initialRegistrationFee || 0)
        if (initialFee > 0 && team.paymentStatus !== "verified") {
            throw new ApiError(400, "Verify the team's initial registration payment before shortlisting")
        }
        if (!team.submissionDriveUrl && !team.submissionDocument?.url) {
            throw new ApiError(400, "Team has not submitted a Google Drive PPT link yet")
        }
    }

    const existingEmailSentAt = team.submissionReview?.emailSentAt
    const existingEmailSentBy = team.submissionReview?.emailSentBy
    const existingEmailSentCount = Number(
        team.submissionReview?.emailSentCount ?? (existingEmailSentAt ? 1 : 0)
    )

    team.submissionStatus = status
    team.submissionReview = {
        feedback: feedback?.trim() || "",
        reviewedBy: req.user._id,
        reviewedAt: new Date(),
        ...(existingEmailSentAt && { emailSentAt: existingEmailSentAt }),
        ...(existingEmailSentBy && { emailSentBy: existingEmailSentBy }),
        emailSentCount: existingEmailSentCount
    }

    const finalFee = event.submissionSettings?.finalParticipationFee || 0

    if (status === "shortlisted") {
        if (finalFee > 0) {
            if (team.finalPayment?.status !== "verified") {
                team.finalPayment.status = "pending"
                team.finalPayment.amount = finalFee
                team.registrationStatus = "pending"
            } else {
                team.registrationStatus = "confirmed"
                if (!team.qrCode && isTeamEligibleForHallPass(team, event)) {
                    const regNo = team.registrationNumber || team._id.toString()
                    team.qrCode = await generateRegistrationQR(team._id, regNo, event._id)
                }
            }
        } else if (team.paymentStatus === "not_required" || team.paymentStatus === "verified") {
            team.registrationStatus = "confirmed"
            if (!team.qrCode && isTeamEligibleForHallPass(team, event)) {
                const regNo = team.registrationNumber || team._id.toString()
                team.qrCode = await generateRegistrationQR(team._id, regNo, event._id)
            }
        }

        if (sendEmail && team.leaderId?.email && existingEmailSentCount < 3) {
            const isConfirmedPass = team.registrationStatus === "confirmed"
            const passEnabled = isTeamEligibleForHallPass(team, event)
            const regNo = team.registrationNumber || team._id.toString()
            const attachments = passEnabled
                ? await buildHallPassAttachments({
                    teamId: String(team._id),
                    eventId: String(event._id),
                    registrationNumber: regNo,
                    qrDataUrl: team.qrCode || ""
                })
                : []
            const emailRes = await sendDirectEmail({
                to: team.leaderId.email,
                subject: isConfirmedPass
                    ? (passEnabled
                        ? `Shortlisted & Confirmed — Hall Pass: ${event.title} (${regNo})`
                        : `Shortlisted & Confirmed: ${event.title} (${regNo})`)
                    : `Shortlisted for Final Round: ${event.title}`,
                telemetry: {
                    type: "SUBMISSION_SHORTLISTED",
                    requestId: req.requestId || "",
                    refType: "registration",
                    refId: String(team._id)
                },
                html: buildSubmissionShortlistedEmailHtml({
                    userName: team.leaderId.name || "Team Leader",
                    eventTitle: event.title,
                    teamName: team.teamName,
                    feedback: feedback?.trim() || "",
                    finalFee,
                    registrationNumber: regNo,
                    teamId: String(team._id),
                    eventId: String(event._id),
                    isConfirmed: isConfirmedPass,
                    passEnabled
                }),
                attachments
            })
            if (emailRes?.success) {
                team.submissionReview.emailSentAt = new Date()
                team.submissionReview.emailSentBy = req.user._id
                team.submissionReview.emailSentCount = existingEmailSentCount + 1
            }
        }
    } else if (status === "rejected") {
        team.registrationStatus = "cancelled"
    } else {
        team.registrationStatus = "pending"
    }

    await team.save()

    if (!sendEmail && team.registrationStatus === "confirmed" && team.leaderId?.email) {
        await dispatchTeamRegistrationEmail({
            team,
            event,
            leaderEmail: team.leaderId.email,
            leaderName: team.leaderId.name,
            deduplicationPrefix: "reg-shortlist-confirm"
        }).catch(() => {})
    }

    return res.status(200).json(
        new ApiResponse(200, team, `Team submission marked as ${status}`)
    )
})

export const sendShortlistEmails = asyncHandler(async (req, res) => {
    const MAX_SHORTLIST_EMAILS_PER_TEAM = 3
    const { eventId } = req.params
    const { teamIds, sendAllShortlisted = false, customMessage = "", resendAlreadySent = false } = req.body

    const event = await findEventSafely(eventId)
    if (!event) {
        throw new ApiError(404, "Event not found")
    }

    await assertPptReviewAccess(event, req.user)

    if (!event?.submissionSettings?.isRequired) {
        throw new ApiError(400, "PPT shortlist confirmation emails are only available for events where PPT submission is required")
    }

    const query = {
        eventId: event._id,
        submissionStatus: "shortlisted"
    }

    if (!sendAllShortlisted) {
        if (!Array.isArray(teamIds) || teamIds.length === 0) {
            throw new ApiError(400, "Select at least one shortlisted team to send confirmation emails")
        }
        const validIds = teamIds.filter((id) => mongoose.Types.ObjectId.isValid(id))
        if (validIds.length === 0) {
            throw new ApiError(400, "No valid team IDs provided")
        }
        query._id = { $in: validIds }
    }

    const teams = await Team.find(query).populate("leaderId", "name email")
    if (teams.length === 0) {
        throw new ApiError(404, "No matching shortlisted teams found for this event")
    }

    const finalFee = event.submissionSettings?.finalParticipationFee || 0
    const trimmedCustomMsg = typeof customMessage === "string" ? customMessage.trim() : ""

    let sentCount = 0
    let skippedCount = 0
    let limitReachedCount = 0
    let failedCount = 0
    const failedTeams = []
    const updatedTeamIds = []
    const updatedCounts = {}

    for (const team of teams) {
        const currentSentCount = Number(
            team.submissionReview?.emailSentCount ?? (team.submissionReview?.emailSentAt ? 1 : 0)
        )
        if (currentSentCount >= MAX_SHORTLIST_EMAILS_PER_TEAM) {
            limitReachedCount++
            failedTeams.push({
                teamId: team._id,
                teamName: team.teamName,
                reason: `Max email limit reached (${MAX_SHORTLIST_EMAILS_PER_TEAM}/${MAX_SHORTLIST_EMAILS_PER_TEAM})`
            })
            continue
        }
        if (!resendAlreadySent && team.submissionReview?.emailSentAt) {
            skippedCount++
            continue
        }

        const leaderEmail = team.leaderId?.email
        if (!leaderEmail) {
            failedCount++
            failedTeams.push({ teamId: team._id, teamName: team.teamName, reason: "Team leader email missing" })
            continue
        }

        const effectiveFeedback = trimmedCustomMsg || team.submissionReview?.feedback || ""
        const isConfirmedPass = team.registrationStatus === "confirmed"
        const passEnabled = isTeamEligibleForHallPass(team, event)
        const regNo = team.registrationNumber || team._id.toString()
        if (passEnabled && !team.qrCode) {
            team.qrCode = await generateRegistrationQR(team._id, regNo, event._id)
        }
        const attachments = passEnabled
            ? await buildHallPassAttachments({
                teamId: String(team._id),
                eventId: String(event._id),
                registrationNumber: regNo,
                qrDataUrl: team.qrCode || ""
            })
            : []
        const emailResult = await sendDirectEmail({
            to: leaderEmail,
            subject: isConfirmedPass
                ? (passEnabled
                    ? `Shortlisted & Confirmed — Hall Pass: ${event.title} (${regNo})`
                    : `Shortlisted & Confirmed: ${event.title} (${regNo})`)
                : `Shortlisted for Final Round: ${event.title}`,
            telemetry: {
                type: "SUBMISSION_SHORTLISTED",
                requestId: req.requestId || "",
                refType: "registration",
                refId: String(team._id)
            },
            html: buildSubmissionShortlistedEmailHtml({
                userName: team.leaderId?.name || "Team Leader",
                eventTitle: event.title,
                teamName: team.teamName,
                feedback: effectiveFeedback,
                finalFee,
                registrationNumber: regNo,
                teamId: String(team._id),
                eventId: String(event._id),
                isConfirmed: isConfirmedPass,
                passEnabled
            }),
            attachments
        })

        if (emailResult?.success) {
            const nextCount = currentSentCount + 1
            team.submissionReview = {
                ...(team.submissionReview?.toObject ? team.submissionReview.toObject() : team.submissionReview || {}),
                emailSentAt: new Date(),
                emailSentBy: req.user._id,
                emailSentCount: nextCount
            }
            await team.save()
            sentCount++
            updatedTeamIds.push(team._id)
            updatedCounts[String(team._id)] = nextCount
        } else {
            failedCount++
            failedTeams.push({
                teamId: team._id,
                teamName: team.teamName,
                reason: emailResult?.error || "Email delivery failed"
            })
        }
    }

    return res.status(200).json(
        new ApiResponse(
            200,
            {
                totalMatched: teams.length,
                sentCount,
                skippedCount,
                limitReachedCount,
                maxEmailsPerTeam: MAX_SHORTLIST_EMAILS_PER_TEAM,
                failedCount,
                failedTeams,
                updatedTeamIds,
                updatedCounts
            },
            sentCount > 0
                ? `Sent shortlist confirmation email to ${sentCount} team leader${sentCount === 1 ? "" : "s"}${limitReachedCount > 0 ? ` (${limitReachedCount} skipped — 3/3 limit reached)` : ""}`
                : limitReachedCount > 0
                    ? `Selected team(s) already reached the max limit of ${MAX_SHORTLIST_EMAILS_PER_TEAM} confirmation emails`
                    : skippedCount > 0
                        ? "Selected teams were already notified"
                        : "Failed to send confirmation emails"
        )
    )
})

export const submitTeamPresentation = asyncHandler(async (req, res) => {
    const { teamId } = req.params
    if (!mongoose.isValidObjectId(teamId)) {
        throw new ApiError(400, "Invalid team ID")
    }
    const rawDriveUrl = req.body?.submissionDriveUrl || req.body?.driveUrl || ""

    const team = await Team.findById(teamId).populate("eventId", "title venue startDate endDate banner registrationFee paymentUpiId paymentQrCode paymentCollectionMode submissionSettings formConfiguration status")
    if (!team) {
        throw new ApiError(404, "Team registration not found")
    }

    const isLeader = team.leaderId?.toString() === req.user._id.toString()
    const isMember = (team.members || []).some(
        m => (m.userId && m.userId.toString() === req.user._id.toString()) || m.email === req.user.email
    )
    if (!isLeader && !isMember) {
        throw new ApiError(403, "Only team members can submit the presentation link")
    }

    const event = team.eventId
    if (!event?.submissionSettings?.isRequired) {
        throw new ApiError(400, "PPT submission is not enabled for this event")
    }

    const initialFee = Number(event.registrationFee || event.submissionSettings?.initialRegistrationFee || 0)
    if (initialFee > 0 && team.paymentStatus !== "verified") {
        throw new ApiError(400, "Google Drive PPT submission unlocks only after your registration payment is verified")
    }

    if (team.registrationStatus === "cancelled") {
        throw new ApiError(400, "Cannot submit PPT for a cancelled registration")
    }
    if (team.submissionStatus === "shortlisted") {
        throw new ApiError(400, "Your submission has already been shortlisted")
    }

    const cleanDriveUrl = sanitizeOptionalGoogleDriveUrl(rawDriveUrl, "Google Drive presentation link")
    if (!cleanDriveUrl) {
        throw new ApiError(400, "Please provide a valid Google Drive presentation URL")
    }

    team.submissionDriveUrl = cleanDriveUrl
    team.submissionDocument = {
        url: cleanDriveUrl,
        public_id: "",
        originalName: "Google Drive Presentation Link",
        submittedAt: new Date()
    }
    team.submissionStatus = "pending"
    await team.save()

    return res.status(200).json(
        new ApiResponse(200, team, "Google Drive presentation link submitted successfully")
    )
})

export const submitFinalPayment = asyncHandler(async (req, res) => {
    const { teamId } = req.params
    const { transactionId } = req.body

    if (!mongoose.isValidObjectId(teamId)) {
        throw new ApiError(400, "Invalid team ID")
    }
    const team = await Team.findById(teamId).populate("eventId").populate("leaderId", "name email")
    if (!team) {
        throw new ApiError(404, "Team registration not found")
    }

    const leaderIdStr = (team.leaderId?._id || team.leaderId)?.toString()
    if (!leaderIdStr || leaderIdStr !== req.user._id.toString()) {
        throw new ApiError(403, "Only the team leader can submit final participation payment")
    }

    if (team.submissionStatus !== "shortlisted") {
        throw new ApiError(400, "Only shortlisted teams are eligible to submit final participation fee")
    }

    if (!["verified", "not_required"].includes(team.paymentStatus)) {
        throw new ApiError(400, "Initial registration payment must be verified before submitting final payment")
    }

    const hasSubmittedFinalProof = Boolean(
        team.finalPayment?.transactionId || team.finalPayment?.paymentScreenshot?.url
    )
    if (team.finalPayment?.status === "verified") {
        throw new ApiError(400, "Final participation payment is already verified")
    }
    if (team.finalPayment?.status === "pending" && hasSubmittedFinalProof) {
        throw new ApiError(400, "Final participation payment proof is already submitted and pending verification")
    }

    if (typeof transactionId !== "string" || !/^\d{12}$/.test(transactionId.trim())) {
        throw new ApiError(400, "A valid 12-digit numeric transaction reference (UTR) is required")
    }

    const cleanTxnId = transactionId.trim()
    const matchesOwnInitialUtr =
        team.transactionId === cleanTxnId && team.paymentStatus !== "rejected"
    const duplicateTxn = matchesOwnInitialUtr || await Team.exists({
        _id: { $ne: team._id },
        $or: [
            { transactionId: cleanTxnId, paymentStatus: { $ne: "rejected" } },
            { "finalPayment.transactionId": cleanTxnId, "finalPayment.status": { $ne: "rejected" } }
        ]
    })
    if (duplicateTxn) {
        throw new ApiError(409, "This UTR / transaction ID is not valid — it has already been used for a previous payment or registration.")
    }

    const screenshotPath = req.file?.path
    if (!screenshotPath) {
        throw new ApiError(400, "Payment proof screenshot is required")
    }

    const uploadRes = await uploadOnCloudinary(screenshotPath, "eventhub/payments")
    if (!uploadRes?.url) {
        throw new ApiError(500, "Failed to upload payment proof screenshot")
    }

    team.finalPayment.transactionId = transactionId.trim()
    team.finalPayment.paymentScreenshot = {
        url: uploadRes.url,
        public_id: uploadRes.public_id
    }
    team.finalPayment.status = "pending"

    await team.save()

    return res.status(200).json(
        new ApiResponse(200, team, "Final participation payment submitted successfully and is pending verification")
    )
})

export const verifyFinalPayment = asyncHandler(async (req, res) => {
    const { teamId } = req.params
    const { status } = req.body

    if (!mongoose.isValidObjectId(teamId)) {
        throw new ApiError(400, "Invalid team ID")
    }
    if (!["verified", "rejected"].includes(status)) {
        throw new ApiError(400, "Status must be either 'verified' or 'rejected'")
    }

    const team = await Team.findById(teamId).populate("eventId").populate("leaderId", "name email")
    if (!team) {
        throw new ApiError(404, "Team registration not found")
    }

    const event = team.eventId
    if (!event) {
        throw new ApiError(404, "Associated event not found")
    }
    if (req.user.role !== "admin" && !isSameCollege(event.collegename, req.user.collegename)) {
        throw new ApiError(403, "Access denied: Event belongs to another institution")
    }
    const isCreator = event.createdBy?.toString() === req.user._id.toString()
    const isCoordinator = await Coordinator.exists({
        eventId: event._id,
        userId: req.user._id,
        invitationStatus: "accepted"
    })
    const isAdmin = req.user.role === "admin"

    if (!isCreator && !isCoordinator && !isAdmin) {
        throw new ApiError(403, "Only the event organiser or coordinator can verify final payments")
    }

    if (team.submissionStatus !== "shortlisted") {
        throw new ApiError(400, "Only shortlisted teams can have final payments verified")
    }
    if (!["verified", "not_required"].includes(team.paymentStatus)) {
        throw new ApiError(400, "Initial registration payment must be verified first")
    }
    if (team.finalPayment?.status !== "pending") {
        throw new ApiError(400, `Cannot transition final payment from status: ${team.finalPayment?.status || "none"}`)
    }
    if (team.registrationStatus === "cancelled") {
        throw new ApiError(400, "Cannot verify final payment for a cancelled registration")
    }

    const setPayload = {
        "finalPayment.status": status,
        "finalPayment.verifiedBy": req.user._id,
        "finalPayment.verifiedAt": new Date()
    }
    if (status === "verified") {
        setPayload.registrationStatus = "confirmed"
        if (!team.qrCode && isTeamEligibleForHallPass(team, event)) {
            setPayload.qrCode = await generateRegistrationQR(team._id, team.registrationNumber, team.eventId._id || team.eventId)
        }
    }

    const updatedTeam = await Team.findOneAndUpdate(
        {
            _id: team._id,
            "finalPayment.status": "pending",
            submissionStatus: "shortlisted",
            registrationStatus: { $ne: "cancelled" }
        },
        { $set: setPayload },
        { new: true }
    ).populate("leaderId", "name email")

    if (!updatedTeam) {
        throw new ApiError(409, "Final payment status was modified concurrently; please refresh")
    }
    Object.assign(team, updatedTeam.toObject())

    if (redisClient.isOpen) {
        Promise.all([
            redisClient.incr(`teams:ver:${event._id}`),
            invalidateCollegeAnalyticsCaches(event.collegename, event._id)
        ]).catch(() => {})
    }

    if (team.registrationStatus === "confirmed" && team.leaderId?.email) {
        await dispatchTeamRegistrationEmail({
            team,
            event,
            leaderEmail: team.leaderId.email,
            leaderName: team.leaderId.name,
            deduplicationPrefix: "reg-final-pay"
        }).catch(() => {})
    }

    return res.status(200).json(
        new ApiResponse(200, team, `Final payment has been ${status}`)
    )
})

export const getTeamQrPass = asyncHandler(async (req, res) => {
    const { teamId } = req.params
    if (!mongoose.isValidObjectId(teamId)) {
        throw new ApiError(400, "Invalid team ID")
    }

    const team = await Team.findById(teamId)
        .populate("eventId", "title venue startDate endDate banner collegename createdBy isPassGenerationEnabled submissionSettings")
        .populate("leaderId", "name email phonenumber department")

    if (!team) {
        throw new ApiError(404, "Team registration not found")
    }

    const isLeader = team.leaderId?._id?.toString() === req.user._id.toString()
    const isMember = (team.members || []).some(
        m => (m.userId && m.userId.toString() === req.user._id.toString()) || m.email === req.user.email
    )
    const isCreator = team.eventId?.createdBy?.toString() === req.user._id.toString()
    const isCoordinator = await Coordinator.exists({
        eventId: team.eventId?._id,
        userId: req.user._id,
        invitationStatus: "accepted"
    })
    const isAdmin = req.user.role === "admin"

    if (!isLeader && !isMember && !isCreator && !isCoordinator && !isAdmin) {
        throw new ApiError(403, "Access denied: You are not a member of this team")
    }

    if (team.eventId?.isPassGenerationEnabled === false) {
        throw new ApiError(400, "QR Hall Pass generation is disabled for this event by the organizer")
    }

    if (team.eventId?.submissionSettings?.isRequired && team.submissionStatus !== "shortlisted") {
        throw new ApiError(400, "QR Hall Pass is only available after the team is shortlisted and confirmed")
    }

    if (team.registrationStatus !== "confirmed") {
        throw new ApiError(400, `QR Pass is only available for confirmed registrations. Your registration status is: ${team.registrationStatus}`)
    }

    if (!team.qrCode) {
        team.qrCode = await generateRegistrationQR(team._id, team.registrationNumber, team.eventId._id)
        await team.save()
    }

    return res.status(200).json(
        new ApiResponse(200, {
            teamId: team._id,
            teamName: team.teamName,
            registrationNumber: team.registrationNumber,
            qrCode: team.qrCode,
            event: {
                _id: team.eventId._id,
                title: team.eventId.title,
                venue: team.eventId.venue,
                startDate: team.eventId.startDate,
                endDate: team.eventId.endDate
            },
            leader: {
                name: team.leaderId?.name,
                email: team.leaderId?.email,
                phonenumber: team.leaderId?.phonenumber,
                department: team.leaderId?.department
            },
            members: team.members,
            paymentStatus: team.paymentStatus,
            checkedIn: team.checkedIn,
            checkedInAt: team.checkedInAt
        }, "Team QR pass fetched successfully")
    )
})

export const verifyQrCheckIn = asyncHandler(async (req, res) => {
    const { qrData, eventId } = req.body

    if (!qrData) {
        throw new ApiError(400, "QR data is required")
    }

    const verified = verifyQrPayload(qrData)
    if (!verified.isValid || !verified.data) {
        throw new ApiError(400, "Invalid or unverified QR code signature")
    }

    const resolvedTeamId = String(verified.data.tid).trim()
    const resolvedRegNo = String(verified.data.reg).trim()
    const resolvedEventId = String(verified.data.eid).trim()

    if (!mongoose.Types.ObjectId.isValid(resolvedTeamId) || !mongoose.Types.ObjectId.isValid(resolvedEventId) || !resolvedRegNo) {
        throw new ApiError(400, "Malformed QR code payload")
    }
    if (!eventId || typeof eventId !== "string" || !mongoose.Types.ObjectId.isValid(eventId.trim())) {
        throw new ApiError(400, "A valid eventId is required for QR check-in")
    }
    if (String(eventId).trim() !== resolvedEventId) {
        throw new ApiError(403, "QR pass does not belong to the selected event")
    }

    const userCollege = req.user.collegename?.toLowerCase().trim()
    const isStaffOrAdmin = req.user.role === "admin"

    // Fast-path: serve from pre-warmed Redis cache when available (atomic DB check-in required)
    if (resolvedEventId) {
        try {
            const teamsHashKey = `event:${resolvedEventId}:teams`
            const lookupKey = `event:${resolvedEventId}:lookup`
            const metaKey = `event:${resolvedEventId}:meta`

            const [meta, directSnap, lookedUpReg] = await Promise.all([
                redisClient.hGetAll(metaKey),
                resolvedRegNo ? redisClient.hGet(teamsHashKey, resolvedRegNo) : Promise.resolve(null),
                !resolvedRegNo && resolvedTeamId ? redisClient.hGet(lookupKey, String(resolvedTeamId)) : Promise.resolve(null)
            ])

            let rawCached = directSnap
            let cacheRegNo = resolvedRegNo
            if (!rawCached && lookedUpReg) {
                cacheRegNo = lookedUpReg
                rawCached = await redisClient.hGet(teamsHashKey, lookedUpReg)
            }

            if (meta?.eventId && meta?.collegename && rawCached) {
                if (!isStaffOrAdmin && meta.collegename !== userCollege) {
                    throw new ApiError(403, "Access denied: Event belongs to another institution")
                }

                const isCreator = meta.createdBy === req.user._id.toString()
                if (!isCreator && !isStaffOrAdmin) {
                    const isCoordinator = await Coordinator.exists({
                        eventId: resolvedEventId,
                        userId: req.user._id,
                        invitationStatus: "accepted"
                    })
                    if (!isCoordinator) {
                        throw new ApiError(403, "You do not have permission to verify check-in for this event")
                    }
                }

                const cachedTeam = JSON.parse(rawCached)
                const finalRegNo = cachedTeam.registrationNumber || cacheRegNo || cachedTeam.teamId

                if (cachedTeam.registrationStatus && cachedTeam.registrationStatus !== "confirmed") {
                    throw new ApiError(400, `Cannot check in team with registration status: ${cachedTeam.registrationStatus}`)
                }

                if (cachedTeam.checkedIn) {
                    return res.status(200).json(
                        new ApiResponse(200, {
                            alreadyCheckedIn: true,
                            teamId: cachedTeam.teamId,
                            teamName: cachedTeam.teamName,
                            registrationNumber: finalRegNo,
                            leaderName: cachedTeam.leaderName,
                            leaderPhone: cachedTeam.leaderPhone,
                            checkedInAt: cachedTeam.checkedInAt,
                            members: cachedTeam.members
                        }, "Team is already checked in")
                    )
                }

                const checkedInAt = new Date()
                const atomicChecked = await Team.findOneAndUpdate(
                    {
                        _id: cachedTeam.teamId,
                        eventId: resolvedEventId,
                        registrationStatus: "confirmed",
                        checkedIn: { $ne: true }
                    },
                    { $set: { checkedIn: true, checkedInAt, checkedInBy: req.user._id } },
                    { new: true }
                ).lean()

                if (!atomicChecked) {
                    const fresh = await Team.findOne({ _id: cachedTeam.teamId, eventId: resolvedEventId })
                        .select("registrationStatus checkedIn checkedInAt")
                        .lean()
                    if (!fresh || fresh.registrationStatus !== "confirmed") {
                        throw new ApiError(400, `Cannot check in team with registration status: ${fresh?.registrationStatus || "unknown"}`)
                    }
                    return res.status(200).json(
                        new ApiResponse(200, {
                            alreadyCheckedIn: true,
                            teamId: cachedTeam.teamId,
                            teamName: cachedTeam.teamName,
                            registrationNumber: finalRegNo,
                            leaderName: cachedTeam.leaderName,
                            leaderPhone: cachedTeam.leaderPhone,
                            checkedInAt: fresh.checkedInAt,
                            members: cachedTeam.members
                        }, "Team is already checked in")
                    )
                }

                cachedTeam.checkedIn = true
                cachedTeam.checkedInAt = checkedInAt

                await Promise.all([
                    redisClient.sRem(`event:${resolvedEventId}:pending_checkin`, finalRegNo),
                    redisClient.sAdd(`event:${resolvedEventId}:checked_in`, finalRegNo),
                    redisClient.hSet(teamsHashKey, finalRegNo, JSON.stringify(cachedTeam))
                ]).catch(() => {})

                return res.status(200).json(
                    new ApiResponse(200, {
                        alreadyCheckedIn: false,
                        checkedIn: true,
                        teamId: cachedTeam.teamId,
                        teamName: cachedTeam.teamName,
                        registrationNumber: finalRegNo,
                        leaderName: cachedTeam.leaderName,
                        leaderPhone: cachedTeam.leaderPhone,
                        checkedInAt,
                        members: cachedTeam.members
                    }, "Team successfully verified and checked in!")
                )
            }
        } catch (cacheErr) {
            if (cacheErr instanceof ApiError) throw cacheErr
        }
    }

    const query = {}
    if (resolvedTeamId) {
        query._id = resolvedTeamId
    } else if (resolvedRegNo) {
        query.registrationNumber = resolvedRegNo
    }

    if (resolvedEventId) {
        query.eventId = resolvedEventId
    }

    const team = await Team.findOne(query)
        .populate("eventId")
        .populate("leaderId", "name email phonenumber department")

    if (!team) {
        throw new ApiError(404, "Team registration not found for this QR code")
    }

    const event = team.eventId
    if (!isStaffOrAdmin && !isSameCollege(event.collegename, userCollege)) {
        throw new ApiError(403, "Access denied: Event belongs to another institution")
    }

    const isCreator = event.createdBy.toString() === req.user._id.toString()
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
        throw new ApiError(403, "You do not have permission to verify check-in for this event")
    }

    if (team.registrationStatus !== "confirmed") {
        throw new ApiError(400, `Cannot check in team with registration status: ${team.registrationStatus}`)
    }

    const regNo = team.registrationNumber || team._id.toString()

    if (team.checkedIn) {
        // Warm Redis cache in the background for subsequent scans at the gate
        warmEventCheckInCache(event).catch(() => {})
        return res.status(200).json(
            new ApiResponse(200, {
                alreadyCheckedIn: true,
                teamId: team._id,
                teamName: team.teamName,
                registrationNumber: regNo,
                leaderName: team.leaderId?.name,
                leaderPhone: team.leaderId?.phonenumber,
                checkedInAt: team.checkedInAt,
                members: team.members
            }, "Team is already checked in")
        )
    }

    const checkedInAt = new Date()
    const atomicTeam = await Team.findOneAndUpdate(
        {
            _id: team._id,
            eventId: event._id,
            registrationStatus: "confirmed",
            checkedIn: { $ne: true }
        },
        { $set: { checkedIn: true, checkedInAt, checkedInBy: req.user._id } },
        { new: true }
    )
    if (!atomicTeam) {
        return res.status(200).json(
            new ApiResponse(200, {
                alreadyCheckedIn: true,
                teamId: team._id,
                teamName: team.teamName,
                registrationNumber: regNo,
                leaderName: team.leaderId?.name,
                leaderPhone: team.leaderId?.phonenumber,
                checkedInAt: team.checkedInAt,
                members: team.members
            }, "Team is already checked in")
        )
    }
    team.checkedIn = true
    team.checkedInAt = checkedInAt
    team.checkedInBy = req.user._id

    try {
        const metaExists = await redisClient.hExists(`event:${event._id}:meta`, "eventId")
        if (!metaExists) {
            warmEventCheckInCache(event).catch(() => {})
        } else {
            const rawTeam = await redisClient.hGet(`event:${event._id}:teams`, regNo)
            const ops = [
                redisClient.sRem(`event:${event._id}:pending_checkin`, regNo),
                redisClient.sAdd(`event:${event._id}:checked_in`, regNo)
            ]
            if (rawTeam) {
                const parsed = JSON.parse(rawTeam)
                parsed.checkedIn = true
                parsed.checkedInAt = team.checkedInAt
                ops.push(redisClient.hSet(`event:${event._id}:teams`, regNo, JSON.stringify(parsed)))
            }
            await Promise.all(ops)
        }
    } catch {
    }

    return res.status(200).json(
        new ApiResponse(200, {
            alreadyCheckedIn: false,
            checkedIn: true,
            teamId: team._id,
            teamName: team.teamName,
            registrationNumber: regNo,
            leaderName: team.leaderId?.name,
            leaderPhone: team.leaderId?.phonenumber,
            checkedInAt: team.checkedInAt,
            members: team.members
        }, "Team successfully verified and checked in!")
    )
})

const buildMealMemberRoster = (members = [], mealClaims = [], slotId, leaderEmail = "", leaderName = "") => {
    const rawMembers = Array.isArray(members) && members.length > 0
        ? members
        : [{ name: leaderName || "Participant", email: leaderEmail || "member-0", department: "" }]

    const slotClaims = (Array.isArray(mealClaims) ? mealClaims : []).filter((c) => c?.slotId === slotId)
    const hasLegacyTeamClaim = slotClaims.some((c) => !c.memberKey)
    const legacyClaimTime = slotClaims.find((c) => !c.memberKey)?.claimedAt || null
    const claimByKey = new Map()
    for (const c of slotClaims) {
        if (c.memberKey) {
            claimByKey.set(c.memberKey.toLowerCase().trim(), c.claimedAt || null)
        }
    }

    return rawMembers.map((m, idx) => {
        const key = String(m.email || m.collegeId || `member-${idx}`).toLowerCase().trim()
        const claimed = hasLegacyTeamClaim || claimByKey.has(key)
        return {
            memberKey: key,
            name: m.name || `Member ${idx + 1}`,
            email: m.email || "",
            collegeId: m.collegeId || "",
            department: m.department || "",
            isLeader: idx === 0,
            claimed,
            claimedAt: claimByKey.get(key) || (hasLegacyTeamClaim ? legacyClaimTime : null)
        }
    })
}

export const claimMealPass = asyncHandler(async (req, res) => {
    const { qrData, eventId, slotId, memberKeys, action } = req.body

    if (!qrData || !slotId) {
        throw new ApiError(400, "qrData and slotId are required")
    }

    const verified = verifyQrPayload(qrData)
    if (!verified.isValid || !verified.data) {
        throw new ApiError(400, "Invalid or unverified QR code signature")
    }

    const resolvedTeamId = String(verified.data.tid).trim()
    const resolvedRegNo = String(verified.data.reg).trim()
    const resolvedEventId = String(verified.data.eid).trim()

    if (!mongoose.Types.ObjectId.isValid(resolvedTeamId) || !mongoose.Types.ObjectId.isValid(resolvedEventId) || !resolvedRegNo) {
        throw new ApiError(400, "Malformed QR code payload")
    }
    if (!eventId || typeof eventId !== "string" || !mongoose.Types.ObjectId.isValid(eventId.trim())) {
        throw new ApiError(400, "A valid eventId is required for meal pass verification")
    }
    if (String(eventId).trim() !== resolvedEventId) {
        throw new ApiError(403, "QR pass does not belong to the selected event")
    }

    const userCollege = req.user.collegename?.toLowerCase().trim()
    const isStaffOrAdmin = req.user.role?.toLowerCase() === "admin"

    const processMealAction = async ({
        targetEventId,
        targetTeamId,
        targetRegNo,
        teamName,
        leaderName,
        leaderEmail,
        members,
        mealClaims,
        slotName,
        updateRedisSnapshot
    }) => {
        const roster = buildMealMemberRoster(members, mealClaims, slotId, leaderEmail, leaderName)
        const claimedCount = roster.filter((m) => m.claimed).length
        const allClaimed = claimedCount === roster.length

        // Step 1: Preview mode (no memberKeys selected yet) -> return roster & tick status
        const requestedKeys = Array.isArray(memberKeys)
            ? memberKeys.map((k) => String(k || "").toLowerCase().trim()).filter(Boolean)
            : []

        if (action === "preview" || requestedKeys.length === 0) {
            return res.status(200).json(
                new ApiResponse(200, {
                    mode: "select_members",
                    alreadyClaimed: allClaimed,
                    claimed: false,
                    teamId: targetTeamId,
                    teamName,
                    registrationNumber: targetRegNo,
                    slotId,
                    slotName,
                    memberCount: roster.length,
                    claimedCount,
                    remainingCount: roster.length - claimedCount,
                    leaderName,
                    members: roster
                }, allClaimed
                    ? `All members of ${teamName} have already taken '${slotName}'.`
                    : `Select team members receiving '${slotName}'.`)
            )
        }

        // Step 2: Claim selected memberKeys
        const validToClaim = roster.filter((m) => !m.claimed && requestedKeys.includes(m.memberKey))
        if (validToClaim.length === 0) {
            return res.status(400).json(
                new ApiResponse(400, {
                    alreadyClaimed: true,
                    slotId,
                    slotName,
                    teamName,
                    regNo: targetRegNo,
                    members: roster
                }, `Selected member(s) have already claimed '${slotName}'.`)
            )
        }

        // Atomic MongoDB-first duplicate guard: never fail open on Redis error and never respond 200 before DB write
        const claimedAt = new Date()
        const newlyAdded = []
        const newClaimDocs = []

        for (const member of validToClaim) {
            const claimDoc = {
                slotId,
                slotName,
                memberKey: member.memberKey,
                memberName: member.name,
                claimedAt,
                claimedBy: req.user._id
            }
            const updatedTeam = await Team.findOneAndUpdate(
                {
                    _id: targetTeamId,
                    eventId: targetEventId,
                    registrationStatus: "confirmed",
                    mealClaims: {
                        $not: { $elemMatch: { slotId, memberKey: member.memberKey } }
                    }
                },
                { $push: { mealClaims: claimDoc } },
                { new: true }
            ).lean()
            if (updatedTeam) {
                newlyAdded.push(member)
                newClaimDocs.push(claimDoc)
            }
        }

        if (newlyAdded.length === 0) {
            return res.status(400).json(
                new ApiResponse(400, {
                    alreadyClaimed: true,
                    slotId,
                    slotName,
                    teamName,
                    regNo: targetRegNo,
                    members: roster
                }, `Selected member(s) have already claimed '${slotName}'.`)
            )
        }

        // Best-effort Redis cache sync AFTER durable DB write
        const redisKey = `event:${targetEventId}:meal:${slotId}:claimed`
        if (redisClient.isOpen) {
            Promise.all([
                ...newlyAdded.map((member) =>
                    redisClient.sAdd(redisKey, `${targetRegNo}::${member.memberKey}`).catch(() => {})
                ),
                updateRedisSnapshot ? updateRedisSnapshot(newClaimDocs).catch(() => {}) : Promise.resolve()
            ]).catch(() => {})
        }

        const updatedRoster = buildMealMemberRoster(
            members,
            [...(Array.isArray(mealClaims) ? mealClaims : []), ...newClaimDocs],
            slotId,
            leaderEmail,
            leaderName
        )

        return res.status(200).json(
            new ApiResponse(200, {
                mode: "claimed",
                alreadyClaimed: false,
                claimed: true,
                teamId: targetTeamId,
                teamName,
                registrationNumber: targetRegNo,
                slotId,
                slotName,
                memberCount: updatedRoster.length,
                servedNowCount: newlyAdded.length,
                claimedCount: updatedRoster.filter((m) => m.claimed).length,
                leaderName,
                members: updatedRoster,
                claimedAt
            }, `Served ${newlyAdded.length} meal plate(s) for '${slotName}'.`)
        )
    }

    // Fast-path: serve meal verification from pre-warmed Redis event & team cache
    if (resolvedEventId) {
        try {
            const teamsHashKey = `event:${resolvedEventId}:teams`
            const lookupKey = `event:${resolvedEventId}:lookup`
            const metaKey = `event:${resolvedEventId}:meta`

            const [meta, directSnap, lookedUpReg, mealEnabledFlag, slotActiveFlag] = await Promise.all([
                redisClient.hGetAll(metaKey),
                resolvedRegNo ? redisClient.hGet(teamsHashKey, resolvedRegNo) : Promise.resolve(null),
                !resolvedRegNo && resolvedTeamId ? redisClient.hGet(lookupKey, String(resolvedTeamId)) : Promise.resolve(null),
                redisClient.get(`event:${resolvedEventId}:meal:enabled`),
                redisClient.get(`event:${resolvedEventId}:meal:${slotId}:active`)
            ])

            let rawCached = directSnap
            let cacheRegNo = resolvedRegNo
            if (!rawCached && lookedUpReg) {
                cacheRegNo = lookedUpReg
                rawCached = await redisClient.hGet(teamsHashKey, lookedUpReg)
            }

            if (meta?.eventId && meta?.collegename && rawCached) {
                if (!isStaffOrAdmin && meta.collegename !== userCollege) {
                    throw new ApiError(403, "Access denied: Event belongs to another institution")
                }

                const isCreator = meta.createdBy === req.user._id.toString()
                if (!isCreator && !isStaffOrAdmin) {
                    const isCoordinator = await Coordinator.exists({
                        eventId: resolvedEventId,
                        userId: req.user._id,
                        invitationStatus: "accepted"
                    })
                    if (!isCoordinator) {
                        throw new ApiError(403, "Only the event organiser or authorized coordinator can verify meal distribution")
                    }
                }

                if (mealEnabledFlag === "0" || meta.isMealDistributionEnabled === "0") {
                    throw new ApiError(400, "Meal distribution is currently disabled for this entire event")
                }

                let cachedSlots = []
                try {
                    cachedSlots = JSON.parse(meta.foodSlots || "[]")
                } catch {
                    cachedSlots = []
                }
                const activeSlot = cachedSlots.find((s) => s.slotId === slotId)
                if (!activeSlot) {
                    throw new ApiError(400, "Invalid or unknown meal slot")
                }
                const slotName = activeSlot.name

                if (slotActiveFlag === "0" || (slotActiveFlag === null && activeSlot.isActive === false)) {
                    throw new ApiError(400, `Meal distribution for '${slotName}' is currently disabled/paused by coordinators or organiser`)
                }

                const cachedTeam = JSON.parse(rawCached)
                const finalRegNo = cachedTeam.registrationNumber || cacheRegNo || cachedTeam.teamId

                return await processMealAction({
                    targetEventId: resolvedEventId,
                    targetTeamId: cachedTeam.teamId,
                    targetRegNo: finalRegNo,
                    teamName: cachedTeam.teamName,
                    leaderName: cachedTeam.leaderName,
                    leaderEmail: cachedTeam.leaderEmail,
                    members: cachedTeam.members,
                    mealClaims: cachedTeam.mealClaims,
                    slotName,
                    updateRedisSnapshot: async (newDocs) => {
                        cachedTeam.mealClaims = [
                            ...(Array.isArray(cachedTeam.mealClaims) ? cachedTeam.mealClaims : []),
                            ...newDocs.map((d) => ({
                                slotId: d.slotId,
                                slotName: d.slotName,
                                memberKey: d.memberKey,
                                memberName: d.memberName,
                                claimedAt: d.claimedAt
                            }))
                        ]
                        await redisClient.hSet(teamsHashKey, finalRegNo, JSON.stringify(cachedTeam))
                    }
                })
            }
        } catch (cacheErr) {
            if (cacheErr instanceof ApiError) throw cacheErr
        }
    }

    const query = {}
    if (resolvedTeamId && mongoose.Types.ObjectId.isValid(resolvedTeamId)) {
        query._id = resolvedTeamId
    } else if (resolvedRegNo) {
        query.registrationNumber = resolvedRegNo
    }

    if (resolvedEventId) {
        query.eventId = resolvedEventId
    }

    const team = await Team.findOne(query).populate("eventId").populate("leaderId", "name email phonenumber")
    if (!team) {
        throw new ApiError(404, "Team registration not found for this QR pass")
    }

    const event = team.eventId
    if (!event) {
        throw new ApiError(404, "Associated event not found")
    }
    if (req.user.role !== "admin" && !isSameCollege(event.collegename, req.user.collegename)) {
        throw new ApiError(403, "Access denied: Event belongs to another institution")
    }
    const isCreator = event.createdBy?.toString() === req.user._id.toString()
    const isCoordinator =
        isCreator || isStaffOrAdmin
            ? false
            : Boolean(
                await Coordinator.exists({ eventId: event._id, userId: req.user._id, invitationStatus: "accepted" })
            )

    if (!isCreator && !isCoordinator && !isStaffOrAdmin) {
        throw new ApiError(403, "Only the event organiser or authorized coordinator can verify meal distribution")
    }

    if (event.isMealDistributionEnabled === false) {
        throw new ApiError(400, "Meal distribution is currently disabled for this entire event")
    }

    if (team.registrationStatus !== "confirmed") {
        throw new ApiError(400, `Cannot distribute meals to team with status: ${team.registrationStatus}`)
    }

    const regNo = team.registrationNumber || team._id.toString()
    const activeSlot = event.foodSlots?.find(s => s.slotId === slotId)
    if (!activeSlot) {
        throw new ApiError(400, "Invalid or unknown meal slot")
    }
    const slotName = activeSlot.name

    if (activeSlot.isActive === false) {
        throw new ApiError(400, `Meal distribution for '${slotName}' is currently disabled/paused by coordinators or organiser`)
    }

    return await processMealAction({
        targetEventId: event._id.toString(),
        targetTeamId: team._id,
        targetRegNo: regNo,
        teamName: team.teamName,
        leaderName: team.leaderId?.name,
        leaderEmail: team.leaderId?.email,
        members: team.members,
        mealClaims: team.mealClaims,
        slotName,
        updateRedisSnapshot: async () => {
            try {
                const metaExists = await redisClient.hExists(`event:${event._id}:meta`, "eventId")
                if (!metaExists) {
                    await warmEventCheckInCache(event)
                }
            } catch {
            }
        }
    })
})

export const getMealStats = asyncHandler(async (req, res) => {
    const { eventId, slotId } = req.params

    const event = await findEventSafely(eventId)
    if (!event) {
        throw new ApiError(404, "Event not found")
    }

    await assertEventAccess(event, req.user, {
        errorMessage: "You do not have permission to view meal statistics"
    })

    const redisKey = `event:${eventId}:meal:${slotId}:claimed`
    let claimedCount = 0
    try {
        claimedCount = await redisClient.sCard(redisKey)
    } catch {
        claimedCount = await Team.countDocuments({
            eventId,
            "mealClaims.slotId": slotId
        })
    }

    const slotInfo = event.foodSlots?.find(s => s.slotId === slotId)

    return res.status(200).json(
        new ApiResponse(200, {
            eventId,
            slotId,
            slotName: slotInfo ? slotInfo.name : slotId,
            claimedCount,
            startTime: slotInfo?.startTime,
            endTime: slotInfo?.endTime,
            isActive: slotInfo?.isActive ?? true
        }, "Meal distribution statistics fetched successfully")
    )
})

export const toggleMealSlot = asyncHandler(async (req, res) => {
    const { eventId, slotId } = req.params

    const event = await findEventSafely(eventId)
    if (!event) {
        throw new ApiError(404, "Event not found")
    }

    await assertEventAccess(event, req.user, {
        errorMessage: "Only the event organiser or authorized coordinator can enable/disable meal distribution"
    })

    if (!event.foodSlots || event.foodSlots.length === 0) {
        throw new ApiError(400, "No food slots configured for this event")
    }

    const slot = event.foodSlots.find(s => s.slotId === slotId)
    if (!slot) {
        throw new ApiError(404, `Meal slot '${slotId}' not found on this event`)
    }

    slot.isActive = !slot.isActive
    await event.save()

    // Sync active state to Redis for instant lookup
    try {
        await redisClient.set(`event:${eventId}:meal:${slotId}:active`, slot.isActive ? "1" : "0")
    } catch (err) {
        console.error("Redis sync error:", err)
    }

    return res.status(200).json(
        new ApiResponse(200, {
            eventId,
            slotId,
            name: slot.name,
            isActive: slot.isActive
        }, `Meal slot '${slot.name}' is now ${slot.isActive ? "enabled" : "disabled"} successfully`)
    )
})

export const toggleEventMealDistribution = asyncHandler(async (req, res) => {
    const { eventId } = req.params

    const event = await findEventSafely(eventId)
    if (!event) {
        throw new ApiError(404, "Event not found")
    }

    await assertEventAccess(event, req.user, {
        errorMessage: "Only the event organiser or authorized coordinator can toggle meal distribution"
    })

    event.isMealDistributionEnabled = !event.isMealDistributionEnabled
    await event.save()

    try {
        await redisClient.set(`event:${eventId}:meal:enabled`, event.isMealDistributionEnabled ? "1" : "0")
    } catch (err) {
        console.error("Redis sync error:", err)
    }

    return res.status(200).json(
        new ApiResponse(200, {
            eventId,
            isMealDistributionEnabled: event.isMealDistributionEnabled
        }, `Event meal distribution has been ${event.isMealDistributionEnabled ? "enabled" : "disabled"} successfully`)
    )
})

export const resendTeamHallPass = asyncHandler(async (req, res) => {
    const { teamId } = req.params
    if (!mongoose.Types.ObjectId.isValid(teamId)) {
        throw new ApiError(400, "Invalid team ID")
    }

    const team = await Team.findById(teamId)
        .populate("eventId")
        .populate("leaderId", "name email")

    if (!team) {
        throw new ApiError(404, "Team registration not found")
    }

    const event = team.eventId
    if (!event) {
        throw new ApiError(404, "Associated event not found")
    }

    await assertEventAccess(event, req.user, {
        allowCollegeStaff: true,
        errorMessage: "Only event coordinators or organiser can resend hall passes"
    })

    if (event.isPassGenerationEnabled === false) {
        throw new ApiError(400, "Hall pass QR generation is disabled for this event")
    }

    if (event.submissionSettings?.isRequired && team.submissionStatus !== "shortlisted") {
        throw new ApiError(400, "Hall pass is only available after the team is shortlisted and confirmed")
    }

    if (!isTeamEligibleForHallPass(team, event)) {
        throw new ApiError(400, "Hall pass can only be emailed for confirmed and shortlisted registrations")
    }

    const leaderEmail = String(team.leaderId?.email || team.members?.[0]?.email || "").trim()
    if (!leaderEmail) {
        throw new ApiError(400, "Team leader email address is missing")
    }

    const opsSnap = await getOpsSnapshot().catch(() => null)
    const maxResends = Math.max(1, Number(opsSnap?.billing?.hallPassResendLimit || 3))
    const currentResendCount = Number(team.hallPassResendCount || 0)
    if (currentResendCount >= maxResends) {
        throw new ApiError(
            429,
            `Hall pass resend limit reached (${currentResendCount}/${maxResends}) for this team. Ask an admin to increase the limit if needed.`
        )
    }

    const regNo = team.registrationNumber || team._id.toString()
    if (!team.qrCode) {
        team.qrCode = await generateRegistrationQR(team._id, regNo, event._id)
    }

    const sendRes = await sendTeamHallPassDirect({
        team,
        event,
        leaderEmail,
        leaderName: team.leaderId?.name || team.members?.[0]?.name || "Team Leader",
        requestId: req.requestId || ""
    })

    if (!sendRes?.success) {
        throw new ApiError(502, sendRes?.error || "Failed to resend hall pass email")
    }

    const nextResendCount = currentResendCount + 1
    team.hallPassResendCount = nextResendCount
    team.hallPassLastResentAt = new Date()
    await team.save()

    return res.status(200).json(
        new ApiResponse(
            200,
            {
                teamId: team._id,
                teamName: team.teamName,
                registrationNumber: regNo,
                sentTo: leaderEmail,
                provider: sendRes.provider || "email",
                resendCount: nextResendCount,
                resendLimit: maxResends
            },
            `Hall Pass emailed to ${leaderEmail} (${nextResendCount}/${maxResends})`
        )
    )
})

export const getTeamWinnerBankDetails = asyncHandler(async (req, res) => {
    const { teamId } = req.params
    if (!mongoose.Types.ObjectId.isValid(teamId)) {
        throw new ApiError(400, "Invalid team ID")
    }

    const team = await Team.findById(teamId)
        .select("+winnerBankDetails.accountNumber")
        .populate("eventId")
    if (!team) {
        throw new ApiError(404, "Team registration not found")
    }

    const event = team.eventId
    const eventCollege = (event?.collegename || "").trim().toLowerCase()
    const userCollege = (req.user.collegename || "").trim().toLowerCase()
    const isAdmin = req.user.role === "admin"
    const isCreator = event?.createdBy && event.createdBy.toString() === req.user._id.toString()

    if (!isAdmin && !isCreator) {
        throw new ApiError(403, "Only authorized organiser or event creator can view winner bank payout details")
    }

    const wb = team.winnerBankDetails
    if (!wb || (!wb.accountNumber && !wb.ifscCode)) {
        throw new ApiError(404, "No prize payout bank details submitted by this team")
    }

    const accountNumber = wb.accountNumber ? decryptAccountNumber(wb.accountNumber) : ""

    return res.status(200).json(
        new ApiResponse(200, {
            accountHolderName: wb.accountHolderName || "",
            accountNumber,
            accountNumberLast4: wb.accountNumberLast4 || accountNumber.slice(-4),
            ifscCode: wb.ifscCode || "",
            bankName: wb.bankName || ""
        }, "Winner bank payout details retrieved")
    )
})