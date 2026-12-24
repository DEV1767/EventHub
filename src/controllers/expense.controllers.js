import mongoose from "mongoose"
import Expense from "../models/expense.models.js"
import Event from "../models/event.models.js"
import Coordinator from "../models/coordinator.models.js"
import User from "../models/user.models.js"
import { ApiError, ApiResponse } from "../utils/apiHandler.js"
import asyncHandler from "../utils/asyncHandler.js"
import { uploadOnCloudinary, deletFromCloudinary, getSignedCloudinaryDownloadUrl } from "../utils/cloudinary.js"
import { qstashClient } from "../config/qstash.js"
import { timed } from "../utils/requestContext.js"
import { encryptAccountNumber, decryptAccountNumber } from "../utils/crypto.js"
import { findEventSafely } from "./ai.controllers.js"
import { isSameCollege } from "../utils/accessControl.js"
import { deleteCache, deleteCachePattern } from "../utils/redis.helpers.js"
import { invalidateCollegeAnalyticsCaches } from "./analytics.controllers.js"
import { analyzeBillCorrectness } from "../utils/aiClient.js"

const parseSettlementDetails = async (
    reqUserId,
    { payoutMethod, useSavedBankDetails, coordinatorUpiId, coordinatorBankDetails }
) => {
    const emptyBank = {
        accountHolderName: "",
        accountNumber: "",
        accountNumberLast4: "",
        ifscCode: "",
        bankName: ""
    }
    const mode = String(payoutMethod || "").trim().toLowerCase()
    const wantsSavedBank = useSavedBankDetails === true || useSavedBankDetails === "true"

    // Helper: validate & encrypt raw bank input
    const parseRawBank = (rawInput) => {
        let rawBank = rawInput
        if (typeof rawBank === "string") {
            try {
                rawBank = JSON.parse(rawBank)
            } catch {
                rawBank = {}
            }
        }
        const holder = (rawBank?.accountHolderName || "").trim()
        const rawAcct = String(rawBank?.accountNumber || "").replace(/\s+/g, "").trim()
        const ifsc = String(rawBank?.ifscCode || "").trim().toUpperCase()
        const bName = (rawBank?.bankName || "").trim()

        if (!rawAcct && !ifsc && !holder) {
            return { hasAny: false, bank: emptyBank }
        }
        if (holder.length < 2) {
            throw new ApiError(400, "Account holder name is required for bank settlement")
        }
        if (!/^[0-9]{9,18}$/.test(rawAcct)) {
            throw new ApiError(400, "Bank account number must be 9-18 digits for settlement")
        }
        if (!/^[A-Z]{4}0[A-Z0-9]{6}$/.test(ifsc)) {
            throw new ApiError(400, "Valid 11-character IFSC code (e.g., SBIN0001234) is required for settlement")
        }
        return {
            hasAny: true,
            bank: {
                accountHolderName: holder,
                accountNumber: encryptAccountNumber(rawAcct),
                accountNumberLast4: rawAcct.slice(-4),
                ifscCode: ifsc,
                bankName: bName
            }
        }
    }

    // Explicit UPI mode: ignore bank fields completely & save UPI ID to profile
    if (mode === "upi") {
        const trimmedUpi = String(coordinatorUpiId || "").trim()
        if (!trimmedUpi || !trimmedUpi.includes("@") || /\s/.test(trimmedUpi) || trimmedUpi.length < 4 || trimmedUpi.length > 100) {
            throw new ApiError(400, "Please provide a valid receiving UPI ID (e.g., yourname@okaxis)")
        }
        if (reqUserId) {
            await User.findByIdAndUpdate(reqUserId, { savedPayoutUpiId: trimmedUpi }).catch(() => {})
        }
        return { trimmedUpi, parsedCoordBank: emptyBank }
    }

    // Explicit Bank mode: ignore UPI field completely; reuse or save encrypted bank details
    if (mode === "bank") {
        if (wantsSavedBank) {
            const userWithBank = await User.findById(reqUserId).select("+savedPayoutBank.accountNumber")
            const sb = userWithBank?.savedPayoutBank
            if (!sb?.accountNumber || !sb?.accountHolderName || !sb?.ifscCode) {
                throw new ApiError(400, "No saved bank account found on your profile. Please enter your bank details.")
            }
            return {
                trimmedUpi: "",
                parsedCoordBank: {
                    accountHolderName: sb.accountHolderName,
                    accountNumber: sb.accountNumber,
                    accountNumberLast4: sb.accountNumberLast4 || "",
                    ifscCode: sb.ifscCode,
                    bankName: sb.bankName || ""
                }
            }
        }

        const { hasAny, bank } = parseRawBank(coordinatorBankDetails)
        if (!hasAny) {
            throw new ApiError(400, "Please enter your bank account holder name, account number, and IFSC code")
        }
        if (reqUserId) {
            await User.findByIdAndUpdate(reqUserId, { savedPayoutBank: bank }).catch(() => {})
        }
        return { trimmedUpi: "", parsedCoordBank: bank }
    }

    // Legacy fallback (when payoutMethod is not provided)
    let parsedCoordBank = emptyBank
    let hasValidCoordBank = false
    if (wantsSavedBank && reqUserId) {
        const userWithBank = await User.findById(reqUserId).select("+savedPayoutBank.accountNumber")
        const sb = userWithBank?.savedPayoutBank
        if (sb?.accountNumber && sb?.accountHolderName && sb?.ifscCode) {
            parsedCoordBank = {
                accountHolderName: sb.accountHolderName,
                accountNumber: sb.accountNumber,
                accountNumberLast4: sb.accountNumberLast4 || "",
                ifscCode: sb.ifscCode,
                bankName: sb.bankName || ""
            }
            hasValidCoordBank = true
        }
    } else if (coordinatorBankDetails) {
        const { hasAny, bank } = parseRawBank(coordinatorBankDetails)
        if (hasAny) {
            parsedCoordBank = bank
            hasValidCoordBank = true
            if (reqUserId) {
                await User.findByIdAndUpdate(reqUserId, { savedPayoutBank: bank }).catch(() => {})
            }
        }
    }

    const trimmedUpi = coordinatorUpiId?.trim() || ""
    if (trimmedUpi && reqUserId) {
        await User.findByIdAndUpdate(reqUserId, { savedPayoutUpiId: trimmedUpi }).catch(() => {})
    }
    if (!trimmedUpi && !hasValidCoordBank) {
        throw new ApiError(400, "Provide a valid receiving UPI ID or bank account + IFSC code for settlement")
    }
    return { trimmedUpi, parsedCoordBank }
}

/**
 * Return safe masked saved payout details (UPI ID + last 4 digits of encrypted bank account)
 * for the currently authenticated user. NEVER returns the raw bank account number.
 */
export const getMySavedPayoutDetails = asyncHandler(async (req, res) => {
    const userDoc = await User.findById(req.user._id)
        .select("savedPayoutUpiId savedPayoutBank.accountHolderName savedPayoutBank.accountNumberLast4 savedPayoutBank.ifscCode savedPayoutBank.bankName +savedPayoutBank.accountNumber")
        .lean()

    const sb = userDoc?.savedPayoutBank
    const hasSavedBank = Boolean(sb?.accountNumber && sb?.accountHolderName && sb?.ifscCode)

    return res.status(200).json(
        new ApiResponse(
            200,
            {
                upiId: userDoc?.savedPayoutUpiId || "",
                bankDetails: hasSavedBank
                    ? {
                        hasSavedBank: true,
                        accountHolderName: sb.accountHolderName,
                        accountNumberLast4: sb.accountNumberLast4 || "",
                        ifscCode: sb.ifscCode,
                        bankName: sb.bankName || ""
                    }
                    : {
                        hasSavedBank: false,
                        accountHolderName: "",
                        accountNumberLast4: "",
                        ifscCode: "",
                        bankName: ""
                    }
            },
            "Saved payout details fetched"
        )
    )
})

const resolveBillFetchUrl = (bill = {}, { attachment = false } = {}) => {
    const rawUrl = String(bill?.url || "")
    const publicId = String(bill?.public_id || "")
    if (!rawUrl) return ""
    const isCloudinary = /^https?:\/\/res\.cloudinary\.com\//i.test(rawUrl)
    const isPdf = bill?.fileType === "pdf" || /\.pdf($|\?)/i.test(rawUrl)
    if (isCloudinary && publicId && isPdf) {
        return getSignedCloudinaryDownloadUrl({
            url: rawUrl,
            publicId,
            format: "pdf",
            attachment
        }) || rawUrl
    }
    return rawUrl
}

const fetchBillBufferFromStorage = async (bill = {}) => {
    const rawUrl = String(bill?.url || "")
    if (!rawUrl) {
        throw new Error("Bill URL is missing")
    }
    const isPdf = bill?.fileType === "pdf" || /\.pdf($|\?)/i.test(rawUrl)
    const primaryUrl = resolveBillFetchUrl(bill, { attachment: false })
    let upstream = await fetch(primaryUrl, { method: "GET" })
    if (!upstream.ok && bill?.public_id && /^https?:\/\/res\.cloudinary\.com\//i.test(rawUrl)) {
        const fallbackUrl = resolveBillFetchUrl(bill, { attachment: true })
        upstream = await fetch(fallbackUrl, { method: "GET" })
    }
    if (!upstream.ok) {
        throw new Error(`Unable to fetch bill from storage (HTTP ${upstream.status})`)
    }
    const contentLength = Number(upstream.headers.get("content-length") || 0)
    if (contentLength > 10 * 1024 * 1024) {
        throw new Error("Bill document exceeds size limit")
    }
    const buffer = Buffer.from(await upstream.arrayBuffer())
    if (buffer.length > 10 * 1024 * 1024) {
        throw new Error("Bill document exceeds size limit")
    }
    const upstreamType = upstream.headers.get("content-type") || ""
    const contentType = isPdf
        ? "application/pdf"
        : (upstreamType.startsWith("image/") ? upstreamType : "application/octet-stream")
    const ext = isPdf ? "pdf" : (contentType.split("/")[1] || "bin")
    return { buffer, contentType, ext, isPdf }
}

const dispatchExpenseOcr = async (expense) => {
    try {
        if (process.env.QSTASH_TOKEN && process.env.APP_URL) {
            await timed("qstash", () => qstashClient.publishJSON({
                url: `${process.env.APP_URL}/api/v1/webhooks/ocr-process`,
                body: {
                    expenseId: expense._id,
                    eventId: expense.eventId,
                    billUrl: resolveBillFetchUrl(expense.bill, { attachment: false }),
                    fileType: expense.bill.fileType,
                    requestedAmount: expense.requestedAmount
                }
            }))
        } else {
            setImmediate(() => {
                processExpenseOcrRecord(expense._id).catch((err) => {
                    console.error("Background auto-OCR failed:", err?.message || err)
                })
            })
        }
    } catch (queueErr) {
        console.error("OCR queue dispatch failed, falling back to direct background OCR:", queueErr?.message)
        setImmediate(() => {
            processExpenseOcrRecord(expense._id).catch((err) => {
                console.error("Background auto-OCR failed:", err?.message || err)
            })
        })
    }
}

export const submitPurchaseRequest = asyncHandler(async (req, res) => {
    const { eventId } = req.params
    const {
        title,
        category,
        otherCategoryDetails,
        estimatedAmount,
        requestedAmount,
        note
    } = req.body

    const event = await findEventSafely(eventId)
    if (!event) {
        throw new ApiError(404, "Event not found")
    }

    const isCreator = event.createdBy && event.createdBy.toString() === req.user._id?.toString()
    const isAdmin = req.user.role === "admin"
    const isCoordinator = (isCreator || isAdmin)
        ? false
        : Boolean(await Coordinator.exists({
            eventId: event._id,
            userId: req.user._id,
            invitationStatus: "accepted"
        }))

    if (!isCreator && !isCoordinator && !isAdmin) {
        throw new ApiError(403, "Only appointed event coordinators or the event organiser can submit purchase requests")
    }

    const isEnded =
        ["Completed", "Cancelled"].includes(event.status) ||
        event.registrationStatus === "Closed" ||
        Boolean(event.endDate && Date.now() > new Date(event.endDate).getTime())
    if (isEnded && !isCreator && !isAdmin) {
        throw new ApiError(403, "This event has concluded. Coordinator purchase requests are closed.")
    }

    const parsedAmount = Number(estimatedAmount !== undefined ? estimatedAmount : requestedAmount)
    if (!title || !String(title).trim() || !Number.isFinite(parsedAmount) || parsedAmount <= 0 || parsedAmount > 10_000_000) {
        throw new ApiError(400, "Item title and a positive estimated amount (up to 10,000,000) are required")
    }
    const cleanAmount = Math.round(parsedAmount * 100) / 100
    const categoryDoc = event.budget?.categories?.find(c => c.name === category)

    const requestRecord = await Expense.create({
        eventId: event._id,
        coordinatorId: req.user._id,
        organiserId: event.createdBy,
        collegename: event.collegename,
        title: String(title).trim().slice(0, 120),
        category: category || "Other",
        otherCategoryDetails: typeof otherCategoryDetails === "string" ? otherCategoryDetails.trim().slice(0, 200) : "",
        categoryId: categoryDoc?._id,
        assignedApproverRole: "organiser",
        requestedAmount: cleanAmount,
        requestStage: "pre_approval",
        preApprovalStatus: "pending",
        preApprovalNote: typeof note === "string" ? note.trim().slice(0, 600) : "",
        approvalStatus: "pending",
        paymentStatus: "not_paid",
        aiProcessingStatus: "pending"
    })

    return res.status(201).json(
        new ApiResponse(201, requestRecord, "Purchase approval request sent to the event organiser")
    )
})

export const decidePreApprovalRequest = asyncHandler(async (req, res) => {
    const { expenseId } = req.params
    if (!mongoose.isValidObjectId(expenseId)) {
        throw new ApiError(400, "Invalid request ID")
    }
    const { action, rejectionReason } = req.body
    if (!["approve", "reject"].includes(action)) {
        throw new ApiError(400, "Action must be either 'approve' or 'reject'")
    }

    const expense = await Expense.findById(expenseId)
    if (!expense || expense.isDeleted) {
        throw new ApiError(404, "Purchase request not found")
    }
    if (expense.requestStage !== "pre_approval") {
        throw new ApiError(400, "Bill has already been submitted for this expense")
    }
    if (expense.preApprovalStatus !== "pending") {
        throw new ApiError(400, `Purchase request has already been ${expense.preApprovalStatus}`)
    }

    const isAdmin = req.user.role === "admin"
    const isAssignedOrganiser = req.user.role === "organiser" && expense.organiserId?.toString() === req.user._id.toString()
    if (!isAssignedOrganiser && !isAdmin) {
        throw new ApiError(403, "Only the event organiser or admin can approve or reject purchase requests")
    }
    if (expense.coordinatorId?.toString() === req.user._id.toString()) {
        throw new ApiError(403, "Separation of duties: You cannot approve or reject your own purchase request")
    }

    if (action === "reject") {
        const cleanReason = typeof rejectionReason === "string" ? rejectionReason.trim() : ""
        if (cleanReason.length < 3) {
            throw new ApiError(400, "Please provide a clear rejection reason (at least 3 characters)")
        }
        const safeReason = cleanReason.slice(0, 500)
        const updated = await Expense.findOneAndUpdate(
            {
                _id: expenseId,
                isDeleted: { $ne: true },
                requestStage: "pre_approval",
                preApprovalStatus: "pending"
            },
            {
                $set: {
                    preApprovalStatus: "rejected",
                    preApprovalRejectionReason: safeReason,
                    rejectionReason: safeReason,
                    approvalStatus: "rejected",
                    preApprovedBy: req.user._id,
                    preApprovedAt: new Date()
                }
            },
            { new: true }
        )
        if (!updated) {
            throw new ApiError(409, "Purchase request has already been processed")
        }
        return res.status(200).json(new ApiResponse(200, updated, "Purchase request rejected"))
    }

    const updated = await Expense.findOneAndUpdate(
        {
            _id: expenseId,
            isDeleted: { $ne: true },
            requestStage: "pre_approval",
            preApprovalStatus: "pending"
        },
        {
            $set: {
                preApprovalStatus: "approved",
                preApprovalRejectionReason: "",
                preApprovedBy: req.user._id,
                preApprovedAt: new Date()
            }
        },
        { new: true }
    )
    if (!updated) {
        throw new ApiError(409, "Purchase request has already been processed")
    }

    return res.status(200).json(
        new ApiResponse(200, updated, "Purchase request approved. Coordinator can now upload the bill.")
    )
})

export const uploadBillForApprovedRequest = asyncHandler(async (req, res) => {
    const { expenseId } = req.params
    if (!mongoose.isValidObjectId(expenseId)) {
        throw new ApiError(400, "Invalid expense ID")
    }
    const { requestedAmount, payoutMethod, useSavedBankDetails, coordinatorUpiId, coordinatorBankDetails } = req.body

    const expense = await Expense.findById(expenseId)
    if (!expense || expense.isDeleted) {
        throw new ApiError(404, "Purchase request not found")
    }

    const isOwner = expense.coordinatorId?.toString() === req.user._id.toString()
    const isAdmin = req.user.role === "admin"
    const isAssignedOrganiser = req.user.role === "organiser" && expense.organiserId?.toString() === req.user._id.toString()
    if (!isOwner && !isAssignedOrganiser && !isAdmin) {
        throw new ApiError(403, "Only the requesting coordinator or event organiser can upload the bill")
    }

    if (expense.requestStage !== "pre_approval" || expense.preApprovalStatus !== "approved") {
        throw new ApiError(400, "Bill upload is only unlocked after the organiser approves the purchase request")
    }

    const event = await Event.findById(expense.eventId).select("collegename status registrationStatus endDate").lean()
    if (!event || event.status === "Deleted") {
        throw new ApiError(404, "Associated event not found")
    }
    const isEnded =
        ["Completed", "Cancelled"].includes(event.status) ||
        event.registrationStatus === "Closed" ||
        Boolean(event.endDate && Date.now() > new Date(event.endDate).getTime())
    if (isEnded && !isAssignedOrganiser && !isAdmin) {
        throw new ApiError(403, "This event has concluded. Coordinator bill uploads are closed.")
    }

    const billPath = req.file?.path || req.files?.bill?.[0]?.path
    if (!billPath) {
        throw new ApiError(400, "Bill receipt (PDF or clear image, max 2 MB) is required")
    }

    const parsedAmount = Number(requestedAmount !== undefined ? requestedAmount : expense.requestedAmount)
    if (!Number.isFinite(parsedAmount) || parsedAmount <= 0 || parsedAmount > 10_000_000) {
        throw new ApiError(400, "Provide a valid positive billed amount (up to 10,000,000)")
    }
    const cleanAmount = Math.round(parsedAmount * 100) / 100

    const { trimmedUpi, parsedCoordBank } = await parseSettlementDetails(req.user._id, {
        payoutMethod,
        useSavedBankDetails,
        coordinatorUpiId,
        coordinatorBankDetails
    })

    const isPdf = req.file?.mimetype === "application/pdf" || billPath.toLowerCase().endsWith(".pdf")
    const uploadRes = await uploadOnCloudinary(billPath, "eventhub/bills")
    if (!uploadRes?.url) {
        throw new ApiError(500, "Failed to upload bill receipt")
    }

    const updatedExpense = await Expense.findOneAndUpdate(
        {
            _id: expenseId,
            isDeleted: { $ne: true },
            requestStage: "pre_approval",
            preApprovalStatus: "approved"
        },
        {
            $set: {
                bill: {
                    url: uploadRes.url,
                    public_id: uploadRes.public_id,
                    fileType: isPdf ? "pdf" : "image"
                },
                requestedAmount: cleanAmount,
                coordinatorUpiId: trimmedUpi,
                coordinatorBankDetails: parsedCoordBank,
                requestStage: "claim_submitted",
                approvalStatus: "pending",
                rejectionReason: "",
                aiProcessingStatus: "pending",
                paymentStatus: "not_paid"
            }
        },
        { new: true }
    )
    if (!updatedExpense) {
        // Concurrent upload won the race — clean up orphaned Cloudinary file
        await deletFromCloudinary(uploadRes.public_id, isPdf ? "raw" : "image").catch(() => {})
        throw new ApiError(409, "A bill has already been uploaded for this purchase request")
    }

    await dispatchExpenseOcr(updatedExpense)

    await Promise.all([
        deleteCache(`analytics:event:${updatedExpense.eventId}`),
        invalidateCollegeAnalyticsCaches(event?.collegename || updatedExpense.collegename, updatedExpense.eventId)
    ]).catch(() => {})

    return res.status(200).json(
        new ApiResponse(200, updatedExpense, "Bill uploaded successfully and queued for automatic verification")
    )
})

export const submitExpenseClaim = asyncHandler(async (req, res) => {
    const { eventId } = req.params
    const {
        title,
        category,
        otherCategoryDetails,
        requestedAmount,
        assignedApproverRole,
        payoutMethod,
        useSavedBankDetails,
        coordinatorUpiId,
        coordinatorBankDetails
    } = req.body

    const event = await findEventSafely(eventId)
    if (!event) {
        throw new ApiError(404, "Event not found")
    }

    const isCreator = event.createdBy && event.createdBy.toString() === req.user._id?.toString()
    const isAdmin = req.user.role === "admin"
    const isCoordinator = (isCreator || isAdmin)
        ? false
        : Boolean(await Coordinator.exists({
            eventId: event._id,
            userId: req.user._id,
            invitationStatus: "accepted"
        }))

    if (!isCreator && !isCoordinator && !isAdmin) {
        throw new ApiError(403, "Only appointed event coordinators or the event organiser can file expense claims")
    }

    if (isCoordinator && !isCreator && !isAdmin) {
        throw new ApiError(403, "Please submit a purchase approval request first. Once the organiser approves it, you can upload the bill.")
    }

    const isEnded =
        ["Completed", "Cancelled"].includes(event.status) ||
        event.registrationStatus === "Closed" ||
        Boolean(event.endDate && Date.now() > new Date(event.endDate).getTime())
    if (isEnded && !isCreator && !isAdmin) {
        throw new ApiError(403, "This event has concluded. Coordinator filing access has expired; only organisers can manage event accounts.")
    }

    const parsedRequestedAmount = Number(requestedAmount)
    if (!title || !Number.isFinite(parsedRequestedAmount) || parsedRequestedAmount <= 0 || parsedRequestedAmount > 10_000_000) {
        throw new ApiError(400, "Title and a finite positive requested amount (up to 10,000,000) are required")
    }
    const cleanRequestedAmount = Math.round(parsedRequestedAmount * 100) / 100

    const billPath = req.file?.path || req.files?.bill?.[0]?.path
    if (!billPath) {
        throw new ApiError(400, "Bill receipt (PDF or clear image, max 2 MB) is required")
    }

    const isPdf = req.file?.mimetype === "application/pdf" || billPath.toLowerCase().endsWith(".pdf")
    const uploadRes = await uploadOnCloudinary(billPath, "eventhub/bills")
    if (!uploadRes?.url) {
        throw new ApiError(500, "Failed to upload bill receipt")
    }

    const { trimmedUpi, parsedCoordBank } = await parseSettlementDetails(req.user._id, {
        payoutMethod,
        useSavedBankDetails,
        coordinatorUpiId,
        coordinatorBankDetails
    })

    const categoryDoc = event.budget?.categories?.find(c => c.name === category)

    const expense = await Expense.create({
        eventId,
        coordinatorId: req.user._id,
        organiserId: event.createdBy,
        collegename: event.collegename,
        title: title.trim(),
        category: category || "Other",
        otherCategoryDetails: otherCategoryDetails || "",
        categoryId: categoryDoc?._id,
        assignedApproverRole: "organiser",
        requestedAmount: cleanRequestedAmount,
        coordinatorUpiId: trimmedUpi,
        coordinatorBankDetails: parsedCoordBank,
        bill: {
            url: uploadRes.url,
            public_id: uploadRes.public_id,
            fileType: isPdf ? "pdf" : "image"
        },
        requestStage: "claim_submitted",
        preApprovalStatus: "approved",
        aiProcessingStatus: "pending",
        approvalStatus: "pending",
        paymentStatus: "not_paid"
    })

    await dispatchExpenseOcr(expense)

    await Promise.all([
        deleteCache(`analytics:event:${eventId}`),
        invalidateCollegeAnalyticsCaches(event.collegename, eventId)
    ]).catch(() => {})

    return res.status(201).json(
        new ApiResponse(201, expense, "Expense claim submitted and queued for OCR processing")
    )
})

export const updateExpenseOcrData = asyncHandler(async (req, res) => {
    const { expenseId } = req.params
    if (!mongoose.isValidObjectId(expenseId)) {
        throw new ApiError(400, "Invalid expense ID")
    }
    const { invoiceDetails, aiConfidence, billAnalysis, status = "completed" } = req.body

    const expense = await Expense.findById(expenseId)
    if (!expense) {
        throw new ApiError(404, "Expense claim not found")
    }

    expense.aiProcessingStatus = status
    if (aiConfidence !== undefined && Number.isFinite(Number(aiConfidence))) {
        expense.aiConfidence = Math.max(0, Math.min(1, Number(aiConfidence)))
    } else if (billAnalysis && Number.isFinite(Number(billAnalysis.correctnessScore))) {
        expense.aiConfidence = Math.max(0, Math.min(1, Number(billAnalysis.correctnessScore) / 100))
    }

    if (billAnalysis && typeof billAnalysis === "object") {
        expense.billAnalysis = {
            correctnessScore: Math.max(0, Math.min(100, Number(billAnalysis.correctnessScore) || 0)),
            rawScore: Math.max(0, Math.min(100, Number(billAnalysis.rawScore) || 0)),
            penaltyPoints: Number(billAnalysis.penaltyPoints) || 0,
            confidenceLevel: billAnalysis.confidenceLevel || "UNREADABLE",
            summary: billAnalysis.summary || "",
            hasWarnings: Boolean(billAnalysis.hasWarnings),
            checks: Array.isArray(billAnalysis.checks) ? billAnalysis.checks : [],
            penalties: Array.isArray(billAnalysis.penalties) ? billAnalysis.penalties : [],
            duplicateCheck: billAnalysis.duplicateCheck || undefined,
            amountCheck: billAnalysis.amountCheck || undefined,
            gstin: billAnalysis.gstin || null,
            phone: billAnalysis.phone || null,
            sourceType: billAnalysis.sourceType || "",
            ocrTimeSeconds: Number(billAnalysis.ocrTimeSeconds) || 0,
            extractedText: billAnalysis.extractedText || ""
        }
    }

    if (invoiceDetails) {
        expense.invoiceDetails = {
            vendorName: invoiceDetails.vendorName || "",
            invoiceNumber: invoiceDetails.invoiceNumber || "",
            invoiceDate: invoiceDetails.invoiceDate ? new Date(invoiceDetails.invoiceDate) : undefined,
            items: invoiceDetails.items || [],
            subtotal: Number(invoiceDetails.subtotal) || 0,
            gst: Number(invoiceDetails.gst) || 0,
            totalAmount: Number(invoiceDetails.totalAmount) || 0,
            currency: invoiceDetails.currency || "INR"
        }
    }

    await expense.save()

    return res.status(200).json(
        new ApiResponse(200, expense, "OCR data processed and stored successfully")
    )
})

export const getEventExpenses = asyncHandler(async (req, res) => {
    const { eventId } = req.params
    const { approvalStatus, category, assignedApproverRole } = req.query

    const event = mongoose.isValidObjectId(eventId)
        ? await Event.findById(eventId).select("createdBy coordinators status registrationStatus budget endDate").lean()
        : null
    if (!event || event.status === "Deleted") {
        throw new ApiError(404, "Event not found")
    }

    const isCreator = event.createdBy && event.createdBy.toString() === req.user._id?.toString()
    const isAdmin = req.user.role === "admin"
    const isCoordinator = (isCreator || isAdmin)
        ? false
        : Boolean(await Coordinator.exists({
            eventId: event._id,
            userId: req.user._id,
            invitationStatus: "accepted"
        }))

    if (!isCreator && !isCoordinator && !isAdmin) {
        throw new ApiError(403, "Access denied: Insufficient permissions to view event expenses")
    }

    const isEnded =
        ["Completed", "Cancelled"].includes(event.status) ||
        event.registrationStatus === "Closed" ||
        Boolean(event.endDate && Date.now() > new Date(event.endDate).getTime())
    if (isEnded && !isCreator && !isAdmin) {
        throw new ApiError(403, "This event has concluded. Coordinator access is revoked; only organisers can view historical expense ledgers.")
    }

    const filter = { eventId }
    if (typeof approvalStatus === "string" && approvalStatus.trim()) filter.approvalStatus = approvalStatus.trim()
    if (typeof category === "string" && category.trim()) filter.category = category.trim()
    if (typeof assignedApproverRole === "string" && assignedApproverRole.trim()) filter.assignedApproverRole = assignedApproverRole.trim()

    const rawExpenses = await Expense.find(filter)
        .select("-billAnalysis.extractedText")
        .populate("coordinatorId", "name email department phonenumber")
        .populate("approvedBy", "name email role")
        .sort({ createdAt: -1 })
        .lean()

    const expenses = rawExpenses.map(doc => {
        const ocrTotal = doc.invoiceDetails?.totalAmount || 0
        const hasOcr = doc.aiProcessingStatus === "completed" && ocrTotal > 0
        const discrepancy = hasOcr ? Math.abs(doc.requestedAmount - ocrTotal) : 0
        return {
            ...doc,
            aiAnalysis: {
                hasOcr,
                ocrTotal,
                discrepancy,
                hasDiscrepancy: discrepancy > 5,
                confidence: doc.aiConfidence || 0
            }
        }
    })

    const totalAllocated = event.budget?.totalAllocated || 0
    const totalSpent = event.budget?.totalSpent || 0
    const overallUtilization = totalAllocated > 0 ? (totalSpent / totalAllocated) * 100 : 0

    const categoryBreakdown = (event.budget?.categories || []).map(cat => {
        const util = cat.allocatedAmount > 0 ? (cat.spentAmount / cat.allocatedAmount) * 100 : 0
        return {
            name: cat.name,
            allocatedAmount: cat.allocatedAmount,
            spentAmount: cat.spentAmount,
            utilizationPercentage: Number(util.toFixed(2)),
            isWarning: util >= 90 && util < 100,
            isLocked: util >= 100
        }
    })

    return res.status(200).json(
        new ApiResponse(
            200,
            {
                budgetSummary: {
                    totalAllocated,
                    totalSpent,
                    overallUtilizationPercentage: Number(overallUtilization.toFixed(2)),
                    isOverallWarning: overallUtilization >= 90 && overallUtilization < 100,
                    isOverallLocked: overallUtilization >= 100,
                    categories: categoryBreakdown
                },
                expenses
            },
            "Event expenses and budget summary fetched successfully"
        )
    )
})

export const getApproverQueue = asyncHandler(async (req, res) => {
    const { status = "pending" } = req.query
    const userRole = req.user.role

    if (!["organiser", "admin"].includes(userRole)) {
        throw new ApiError(403, "Access denied: Only organisers can review expense queues")
    }

    const filter = {
        collegename: req.user.collegename?.toLowerCase().trim()
    }
    if (status && status !== "all") {
        filter.approvalStatus = status
    }

    if (userRole === "organiser") {
        filter.organiserId = req.user._id
    }

    const claims = await Expense.find(filter)
        .select("-billAnalysis.extractedText")
        .populate("eventId", "title venue startDate budget")
        .populate("coordinatorId", "name email department phonenumber")
        .sort({ createdAt: -1 })

    const formattedClaims = claims.map(c => {
        const item = c.toObject()
        const ocrTotal = item.invoiceDetails?.totalAmount || 0
        const hasOcr = item.aiProcessingStatus === "completed" && ocrTotal > 0
        const discrepancy = hasOcr ? Math.abs(item.requestedAmount - ocrTotal) : 0
        return {
            ...item,
            aiFraudGuard: {
                hasOcr,
                ocrExtractedTotal: ocrTotal,
                discrepancy,
                isHighRiskDiscrepancy: discrepancy > 5,
                aiConfidence: item.aiConfidence || 0
            }
        }
    })

    return res.status(200).json(
        new ApiResponse(200, formattedClaims, "Approver queue fetched successfully")
    )
})

export const approveOrRejectExpense = asyncHandler(async (req, res) => {
    const { expenseId } = req.params
    if (!mongoose.isValidObjectId(expenseId)) {
        throw new ApiError(400, "Invalid expense ID")
    }
    const { action, approvedAmount, rejectionReason } = req.body

    if (!["approve", "reject"].includes(action)) {
        throw new ApiError(400, "Action must be either 'approve' or 'reject'")
    }

    const expense = await Expense.findById(expenseId).populate("eventId")
    if (!expense) {
        throw new ApiError(404, "Expense claim not found")
    }

    if (expense.requestStage === "pre_approval") {
        throw new ApiError(400, "Use the pre-approval endpoint to approve or reject a purchase request before a bill is uploaded")
    }

    if (expense.approvalStatus !== "pending") {
        throw new ApiError(400, `Claim has already been ${expense.approvalStatus}`)
    }

    const event = expense.eventId
    const userRole = req.user.role
    const isAssignedOrganiser = userRole === "organiser" && expense.organiserId?.toString() === req.user._id.toString()
    const isAdmin = userRole === "admin"

    if (!isAssignedOrganiser && !isAdmin) {
        throw new ApiError(403, "Only the tagged organiser can approve this expense")
    }

    if (expense.coordinatorId?.toString() === req.user._id.toString()) {
        throw new ApiError(403, "Separation of duties: You cannot approve or reject your own expense claim")
    }

    if (action === "reject") {
        const cleanReason = typeof rejectionReason === "string" ? rejectionReason.trim() : ""
        if (cleanReason.length < 3) {
            throw new ApiError(400, "Please provide a clear rejection reason (at least 3 characters)")
        }
        expense.approvalStatus = "rejected"
        expense.rejectionReason = cleanReason.slice(0, 500)
        expense.approvedBy = req.user._id
        expense.approvedAt = new Date()
        await expense.save()

        return res.status(200).json(
            new ApiResponse(200, expense, "Expense claim rejected")
        )
    }

    const rawApproved = (approvedAmount !== undefined && approvedAmount !== null && approvedAmount !== "")
        ? Number(approvedAmount)
        : Number(expense.requestedAmount)

    if (!Number.isFinite(rawApproved) || rawApproved <= 0 || rawApproved > Number(expense.requestedAmount)) {
        throw new ApiError(400, "Approved amount must be finite, greater than 0, and cannot exceed requested amount")
    }
    const finalAmount = Math.round(rawApproved * 100) / 100

    const catIndex = (event?.budget?.categories || []).findIndex(c => c.name === expense.category)
    const hasMatchingCategory = catIndex >= 0
    const totalBudgetExpr = {
        $lte: [
            { $add: [{ $ifNull: ["$budget.totalSpent", 0] }, finalAmount] },
            { $ifNull: ["$budget.totalAllocated", 0] }
        ]
    }
    const eventMatchFilter = {
        _id: event._id,
        $expr: totalBudgetExpr
    }
    let budgetUpdate = { $inc: { "budget.totalSpent": finalAmount } }

    if (hasMatchingCategory) {
        eventMatchFilter["budget.categories"] = {
            $elemMatch: {
                name: expense.category
            }
        }
        eventMatchFilter.$expr = {
            $and: [
                totalBudgetExpr,
                {
                    $let: {
                        vars: {
                            matchedCat: {
                                $arrayElemAt: [
                                    {
                                        $filter: {
                                            input: { $ifNull: ["$budget.categories", []] },
                                            as: "cat",
                                            cond: { $eq: ["$$cat.name", expense.category] }
                                        }
                                    },
                                    0
                                ]
                            }
                        },
                        in: {
                            $lte: [
                                { $add: [{ $ifNull: ["$$matchedCat.spentAmount", 0] }, finalAmount] },
                                { $ifNull: ["$$matchedCat.allocatedAmount", -1] }
                            ]
                        }
                    }
                }
            ]
        }
        budgetUpdate = {
            $inc: {
                "budget.totalSpent": finalAmount,
                "budget.categories.$.spentAmount": finalAmount
            }
        }
    }

    const updatedEvent = await Event.findOneAndUpdate(
        eventMatchFilter,
        budgetUpdate,
        { new: true }
    )
    if (!updatedEvent) {
        throw new ApiError(400, "Approval exceeds event or category remaining allocated budget")
    }

    const updatedExpense = await Expense.findOneAndUpdate(
        { _id: expense._id, approvalStatus: "pending" },
        {
            $set: {
                approvalStatus: "approved",
                approvedAmount: finalAmount,
                approvedBy: req.user._id,
                approvedAt: new Date(),
                rejectionReason: ""
            }
        },
        { new: true }
    )
    if (!updatedExpense) {
        // Roll back budget reservation if expense was approved concurrently
        const rollbackInc = { "budget.totalSpent": -finalAmount }
        if (catIndex >= 0) {
            rollbackInc[`budget.categories.${catIndex}.spentAmount`] = -finalAmount
        }
        await Event.findByIdAndUpdate(event._id, { $inc: rollbackInc })
        throw new ApiError(409, "Expense claim has already been processed")
    }

    const updatedCatDoc = catIndex >= 0 ? updatedEvent.budget?.categories?.[catIndex] : null
    const catAllocated = updatedCatDoc?.allocatedAmount || 0
    const catSpent = updatedCatDoc?.spentAmount || 0
    const isCategoryWarning = catAllocated > 0 && (catSpent / catAllocated) >= 0.9

    await Promise.all([
        deleteCache(`event:${event._id}`),
        deleteCache(`events:${event.collegename}`),
        invalidateCollegeAnalyticsCaches(event.collegename, event._id),
        deleteCachePattern("events:*")
    ]).catch(() => {})

    return res.status(200).json(
        new ApiResponse(
            200,
            {
                expense: updatedExpense,
                categoryUtilization: {
                    category: expense.category,
                    allocated: catAllocated,
                    spent: catSpent,
                    isWarning: isCategoryWarning
                }
            },
            "Expense claim approved successfully"
        )
    )
})

export const settleExpensePayment = asyncHandler(async (req, res) => {
    const { expenseId } = req.params
    const { settlementTransactionId } = req.body

    if (!mongoose.isValidObjectId(expenseId)) {
        throw new ApiError(400, "Invalid expense ID")
    }
    const cleanRef = typeof settlementTransactionId === "string" ? settlementTransactionId.trim() : ""
    if (!cleanRef || !/^[A-Za-z0-9_-]{6,64}$/.test(cleanRef)) {
        throw new ApiError(400, "A valid settlement transaction reference / UTR (6-64 alphanumeric chars) is required")
    }

    if (!["organiser", "admin"].includes(req.user.role)) {
        throw new ApiError(403, "Only organiser or admin can settle expense payments")
    }

    const expense = await Expense.findById(expenseId)
    if (!expense) {
        throw new ApiError(404, "Expense claim not found")
    }

    const isAssignedOrganiser = req.user.role === "organiser" && expense.organiserId?.toString() === req.user._id.toString()
    if (req.user.role !== "admin" && !isAssignedOrganiser) {
        throw new ApiError(403, "Access denied: Only the assigned organiser or admin can settle this expense")
    }

    if (expense.coordinatorId?.toString() === req.user._id.toString()) {
        throw new ApiError(403, "Separation of duties: You cannot settle your own expense claim")
    }

    if (expense.approvalStatus !== "approved") {
        throw new ApiError(400, "Only approved expense claims can be marked as settled")
    }

    if (expense.paymentStatus === "paid") {
        throw new ApiError(400, "This expense claim has already been settled")
    }

    const existingTx = await Expense.findOne({ settlementTransactionId: cleanRef })
    if (existingTx) {
        throw new ApiError(409, "Settlement reference ID already exists in the ledger")
    }

    const settled = await Expense.findOneAndUpdate(
        {
            _id: expenseId,
            approvalStatus: "approved",
            paymentStatus: { $ne: "paid" }
        },
        {
            $set: {
                settlementTransactionId: cleanRef,
                paymentStatus: "paid",
                paidAt: new Date()
            }
        },
        { new: true }
    )
    if (!settled) {
        throw new ApiError(409, "Expense claim was already settled or modified concurrently")
    }

    return res.status(200).json(
        new ApiResponse(200, settled, "Expense payment settled successfully")
    )
})

export const getExpenseById = asyncHandler(async (req, res) => {
    const { expenseId } = req.params
    if (!mongoose.isValidObjectId(expenseId)) {
        throw new ApiError(400, "Invalid expense ID")
    }
    const expense = await Expense.findById(expenseId)
        .populate("coordinatorId", "name email department phonenumber")
        .populate("eventId", "title venue startDate budget")
        .populate("approvedBy", "name email role")

    if (!expense) {
        throw new ApiError(404, "Expense claim not found")
    }

    const isOwner = expense.coordinatorId?._id?.toString() === req.user._id.toString()
    const isAssignedOrganiser = req.user.role === "organiser" && expense.organiserId?.toString() === req.user._id.toString()
    if (req.user.role !== "admin" && !isOwner && !isAssignedOrganiser) {
        throw new ApiError(403, "Access denied: Insufficient permissions to view this expense")
    }

    const ocrTotal = expense.invoiceDetails?.totalAmount || 0
    const hasOcr = expense.aiProcessingStatus === "completed" && ocrTotal > 0
    const discrepancy = hasOcr ? Math.abs(expense.requestedAmount - ocrTotal) : 0

    const responseData = {
        ...expense.toObject(),
        aiAnalysis: {
            hasOcr,
            ocrTotal,
            discrepancy,
            hasDiscrepancy: discrepancy > 5,
            confidence: expense.aiConfidence || 0
        }
    }

    return res.status(200).json(
        new ApiResponse(200, responseData, "Expense details fetched successfully")
    )
})

export const getExpenseSettlementBankDetails = asyncHandler(async (req, res) => {
    const { expenseId } = req.params
    if (!mongoose.Types.ObjectId.isValid(expenseId)) {
        throw new ApiError(400, "Invalid expense ID")
    }

    const expense = await Expense.findById(expenseId).select("+coordinatorBankDetails.accountNumber")
    if (!expense) {
        throw new ApiError(404, "Expense claim not found")
    }

    const expenseCollege = (expense.collegename || "").trim().toLowerCase()
    const userCollege = (req.user.collegename || "").trim().toLowerCase()
    const isAdmin = req.user.role === "admin"
    const isCoordinatorOwner = expense.coordinatorId?.toString() === req.user._id.toString()
    const isAssignedOrganiser = req.user.role === "organiser" && expense.organiserId?.toString() === req.user._id.toString()

    if (!isAdmin && !isCoordinatorOwner && !isAssignedOrganiser) {
        throw new ApiError(403, "Access denied: Insufficient permissions to view coordinator settlement bank details")
    }

    const cb = expense.coordinatorBankDetails
    if (!cb || (!cb.accountNumber && !cb.ifscCode)) {
        throw new ApiError(404, "No bank account details attached to this expense claim")
    }

    const accountNumber = cb.accountNumber ? decryptAccountNumber(cb.accountNumber) : ""

    return res.status(200).json(
        new ApiResponse(200, {
            accountHolderName: cb.accountHolderName || "",
            accountNumber,
            accountNumberLast4: cb.accountNumberLast4 || accountNumber.slice(-4),
            ifscCode: cb.ifscCode || "",
            bankName: cb.bankName || ""
        }, "Coordinator settlement bank details retrieved")
    )
})

export const processExpenseOcrRecord = async (expenseId, { force = false } = {}) => {
    const baseFilter = {
        _id: expenseId,
        isDeleted: { $ne: true },
        "bill.url": { $exists: true, $nin: ["", null] }
    }
    const filter = force
        ? baseFilter
        : { ...baseFilter, aiProcessingStatus: { $in: ["pending", "failed"] } }

    const expense = await Expense.findOneAndUpdate(
        filter,
        { $set: { aiProcessingStatus: "processing" } },
        { new: true }
    )
    if (!expense) {
        return null
    }

    try {
        const { buffer, contentType, ext } = await fetchBillBufferFromStorage(expense.bill)
        const result = await analyzeBillCorrectness({
            fileBuffer: buffer,
            fileName: `bill-${expense._id}.${ext}`,
            mimeType: contentType,
            eventId: expense.eventId,
            expenseId: expense._id,
            requestedAmount: expense.requestedAmount
        })

        const details = result.invoice_details || {}
        expense.aiProcessingStatus = "completed"
        expense.aiConfidence = Math.max(
            0,
            Math.min(1, Number(result.ai_confidence ?? ((result.correctness_score || 0) / 100)))
        )
        expense.invoiceDetails = {
            vendorName: details.vendorName || "",
            invoiceNumber: details.invoiceNumber || "",
            invoiceDate: details.invoiceDate ? new Date(details.invoiceDate) : undefined,
            items: Array.isArray(details.items) ? details.items : [],
            subtotal: Number(details.subtotal) || 0,
            gst: Number(details.gst) || 0,
            totalAmount: Number(details.totalAmount) || 0,
            currency: details.currency || "INR"
        }
        expense.billAnalysis = {
            correctnessScore: Math.max(0, Math.min(100, Number(result.correctness_score) || 0)),
            rawScore: Math.max(0, Math.min(100, Number(result.raw_score) || 0)),
            penaltyPoints: Number(result.penalty_points) || 0,
            confidenceLevel: result.confidence_level || "UNREADABLE",
            summary: result.summary || "",
            hasWarnings: Boolean(result.has_warnings),
            checks: Array.isArray(result.checks)
                ? result.checks.map((c) => ({
                    key: c.key,
                    label: c.label,
                    points: c.points,
                    maxPoints: c.max_points,
                    status: c.status,
                    detail: c.detail
                }))
                : [],
            penalties: Array.isArray(result.penalties) ? result.penalties : [],
            duplicateCheck: result.duplicate_check
                ? {
                    potentialDuplicate: Boolean(result.duplicate_check.potential_duplicate),
                    matchPercentage: Number(result.duplicate_check.match_percentage) || 0,
                    sharedBillId: result.duplicate_check.shared_bill_id || null,
                    matchedExpenseId: result.duplicate_check.matched_expense_id || null,
                    reason: result.duplicate_check.reason || ""
                }
                : undefined,
            amountCheck: result.amount_check
                ? {
                    requestedAmount: Number(result.amount_check.requested_amount) || 0,
                    extractedAmount: Number(result.amount_check.extracted_amount) || 0,
                    discrepancy: Number(result.amount_check.discrepancy) || 0,
                    matches: Boolean(result.amount_check.matches)
                }
                : undefined,
            gstin: result.gstin || null,
            phone: result.phone || null,
            sourceType: result.source_type || "",
            ocrTimeSeconds: Number(result.ocr_time_seconds) || 0,
            extractedText: result.extracted_text || ""
        }
        await expense.save()
        return expense
    } catch (err) {
        expense.aiProcessingStatus = "failed"
        await expense.save().catch(() => {})
        throw err
    }
}

export const runExpenseOcrNow = asyncHandler(async (req, res) => {
    const { expenseId } = req.params
    if (!mongoose.isValidObjectId(expenseId)) {
        throw new ApiError(400, "Invalid expense ID")
    }

    const existing = await Expense.findById(expenseId)
    if (!existing || existing.isDeleted) {
        throw new ApiError(404, "Expense claim not found")
    }

    const isAdmin = req.user.role === "admin"
    const isAssignedOrganiser =
        ["organiser", "admin"].includes(req.user.role) &&
        existing.organiserId?.toString() === req.user._id.toString()
    if (!isAdmin && !isAssignedOrganiser) {
        throw new ApiError(403, "Only the assigned organiser or admin can run OCR on this expense")
    }

    if (!existing.bill?.url) {
        throw new ApiError(400, "No bill document attached to this expense claim")
    }

    try {
        const updated = await processExpenseOcrRecord(existing._id, { force: true })
        return res.status(200).json(
            new ApiResponse(200, updated, "Bill correctness OCR completed")
        )
    } catch (err) {
        console.error("Manual expense OCR failed:", err?.message || err)
        throw new ApiError(502, "This image/file is not in an extractable format. Please upload a clear PDF (max 2 MB) or verify manually.")
    }
})

/**
 * Authenticated proxy to view/download an expense bill PDF (or legacy image receipt).
 * Uses Cloudinary signed download URLs because direct CDN PDF delivery may be ACL-restricted.
 * GET /api/v1/expenses/:expenseId/bill
 */
export const getExpenseBillDocument = asyncHandler(async (req, res) => {
    const { expenseId } = req.params
    if (!mongoose.isValidObjectId(expenseId)) {
        throw new ApiError(400, "Invalid expense ID")
    }

    const expense = await Expense.findById(expenseId)
        .select("title bill coordinatorId organiserId isDeleted")
        .lean()

    if (!expense || expense.isDeleted) {
        throw new ApiError(404, "Expense claim not found")
    }

    const userId = String(req.user._id)
    const isAdmin = req.user.role === "admin"
    const isOwner = String(expense.coordinatorId || "") === userId
    const isAssignedOrganiser =
        req.user.role === "organiser" &&
        String(expense.organiserId || "") === userId

    if (!isAdmin && !isOwner && !isAssignedOrganiser) {
        throw new ApiError(403, "Access denied: Insufficient permissions to view this bill")
    }

    const bill = expense.bill
    if (!bill?.url) {
        throw new ApiError(404, "No bill document attached to this expense claim")
    }

    const isPdf = bill.fileType === "pdf" || /\.pdf($|\?)/i.test(bill.url)
    const wantsDownload = req.query.download === "1" || req.query.download === "true"

    const safeTitle = String(expense.title || "receipt")
        .replace(/[\r\n"\\/]+/g, "_")
        .replace(/[^A-Za-z0-9._() -]/g, "_")
        .trim()
        .slice(0, 60) || "receipt"

    const primaryUrl = resolveBillFetchUrl(bill, { attachment: false })
    let upstream = await fetch(primaryUrl, { method: "GET" })
    if (!upstream.ok && bill.public_id && /^https?:\/\/res\.cloudinary\.com\//i.test(bill.url)) {
        // Fallback to signed attachment URL if inline signed URL is rejected
        const fallbackUrl = resolveBillFetchUrl(bill, { attachment: true })
        upstream = await fetch(fallbackUrl, { method: "GET" })
    }
    if (!upstream.ok) {
        throw new ApiError(502, "Unable to retrieve bill document from storage")
    }

    const contentLength = Number(upstream.headers.get("content-length") || 0)
    if (contentLength > 10 * 1024 * 1024) {
        throw new ApiError(413, "Bill document exceeds size limit")
    }

    const buffer = Buffer.from(await upstream.arrayBuffer())
    if (buffer.length > 10 * 1024 * 1024) {
        throw new ApiError(413, "Bill document exceeds size limit")
    }

    const upstreamType = upstream.headers.get("content-type") || ""
    const contentType = isPdf
        ? "application/pdf"
        : (upstreamType.startsWith("image/") ? upstreamType : "application/octet-stream")
    const ext = isPdf ? "pdf" : (contentType.split("/")[1] || "bin")
    const filename = safeTitle.toLowerCase().endsWith(`.${ext}`) ? safeTitle : `${safeTitle}.${ext}`

    res.setHeader("Content-Type", contentType)
    res.setHeader("Content-Disposition", `${wantsDownload ? "attachment" : "inline"}; filename="${filename}"`)
    res.setHeader("X-Content-Type-Options", "nosniff")
    res.setHeader("Cache-Control", "private, max-age=300")
    return res.status(200).send(buffer)
})

/**
 * Permanently delete a REJECTED purchase request or rejected expense claim from MongoDB.
 * Allowed ONLY for the requesting coordinator, assigned event organiser, or admin.
 * Approved / pending / reimbursed records can never be deleted.
 */
export const deleteRejectedExpense = asyncHandler(async (req, res) => {
    const { expenseId } = req.params
    if (!mongoose.isValidObjectId(expenseId)) {
        throw new ApiError(400, "Invalid expense ID")
    }

    const expense = await Expense.findById(expenseId)
    if (!expense || expense.isDeleted) {
        throw new ApiError(404, "Expense claim not found")
    }

    const userId = String(req.user._id)
    const isAdmin = req.user.role === "admin"
    const isCoordinatorOwner = String(expense.coordinatorId || "") === userId
    const isAssignedOrganiser =
        req.user.role === "organiser" &&
        String(expense.organiserId || "") === userId

    if (!isAdmin && !isCoordinatorOwner && !isAssignedOrganiser) {
        throw new ApiError(403, "Only the requesting coordinator, assigned organiser, or admin can delete this claim")
    }

    const isRejected =
        expense.approvalStatus === "rejected" ||
        expense.preApprovalStatus === "rejected"
    if (!isRejected) {
        throw new ApiError(400, "Only rejected purchase requests or rejected expense claims can be deleted")
    }

    const publicId = expense.bill?.public_id
    const resourceType = expense.bill?.fileType === "pdf" ? "raw" : "image"

    // Hard delete from MongoDB database
    await Expense.deleteOne({ _id: expense._id })

    if (publicId) {
        await deletFromCloudinary(publicId, resourceType).catch(() => {})
    }

    return res.status(200).json(
        new ApiResponse(200, { deletedId: String(expense._id) }, "Rejected claim permanently deleted")
    )
})