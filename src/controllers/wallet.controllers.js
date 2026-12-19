import mongoose from "mongoose"
import User from "../models/user.models.js"
import Event from "../models/event.models.js"
import Team from "../models/team.models.js"
import WalletTransaction from "../models/walletTransaction.models.js"
import { ApiError, ApiResponse } from "../utils/apiHandler.js"
import asyncHandler from "../utils/asyncHandler.js"
import {
    createRazorpayOrder,
    fetchRazorpayOrder,
    getRazorpayConfig,
    verifyRazorpayPaymentSignature
} from "../utils/razorpay.js"
import {
    COMMISSION_TIER_THRESHOLD,
    DEFAULT_COMMISSION_PERCENT,
    DEFAULT_FREE_TEAM_LIMIT,
    ENABLE_TEAM_QUOTA_LOCK,
    HIGH_FEE_COMMISSION_PERCENT,
    calculateTeamPlatformFee,
    isUserSubscriptionActive
} from "../utils/commission.js"
import { getOpsSnapshot } from "../services/opsConfig.service.js"

const roundCurrency = (val) => Math.round((Number(val) || 0) * 100) / 100

export const getMyWallet = asyncHandler(async (req, res) => {
    const userId = req.user._id
    const cfg = getRazorpayConfig()

    const [user, transactions, createdEvents, opsSnap] = await Promise.all([
        User.findById(userId).select("walletBalance subscription name email role").lean(),
        WalletTransaction.find({ userId })
            .populate("eventId", "title")
            .sort({ createdAt: -1 })
            .limit(30)
            .lean(),
        Event.find({ createdBy: userId, status: { $ne: "Deleted" } })
            .select("_id title registrationFee freeTeamLimit unlockedTeamQuota commissionRatePercent isSubscriptionFree")
            .lean(),
        getOpsSnapshot().catch(() => null)
    ])

    if (!user) {
        throw new ApiError(404, "User account not found")
    }

    const billingCfg = opsSnap?.billing || {}
    const effectiveFreeLimit =
        user.subscription?.customFreeTeamLimit !== null &&
        user.subscription?.customFreeTeamLimit !== undefined &&
        Number.isFinite(Number(user.subscription.customFreeTeamLimit))
            ? Number(user.subscription.customFreeTeamLimit)
            : Number(billingCfg.defaultFreeTeamLimit ?? DEFAULT_FREE_TEAM_LIMIT)
    const lowPct = Number(billingCfg.lowFeeCommissionPercent ?? DEFAULT_COMMISSION_PERCENT)
    const highPct = Number(billingCfg.highFeeCommissionPercent ?? HIGH_FEE_COMMISSION_PERCENT)
    const thresh = Number(billingCfg.commissionThreshold ?? COMMISSION_TIER_THRESHOLD)

    const eventIds = createdEvents.map((e) => e._id)
    let lockedTeams = []
    if (ENABLE_TEAM_QUOTA_LOCK && eventIds.length > 0) {
        lockedTeams = await Team.find({
            eventId: { $in: eventIds },
            detailsUnlocked: false
        })
            .select("_id eventId amountPaid platformFeeCharged")
            .lean()
    }

    const eventById = new Map(createdEvents.map((e) => [String(e._id), e]))
    const lockedByEvent = new Map()

    for (const lt of lockedTeams) {
        const evId = String(lt.eventId)
        const ev = eventById.get(evId)
        const fee = Number(lt.platformFeeCharged) > 0
            ? Number(lt.platformFeeCharged)
            : calculateTeamPlatformFee(lt.amountPaid || ev?.registrationFee || 0)
        const cur = lockedByEvent.get(evId) || {
            eventId: evId,
            eventTitle: ev?.title || "Event",
            lockedCount: 0,
            unlockCost: 0
        }
        cur.lockedCount += 1
        cur.unlockCost = roundCurrency(cur.unlockCost + fee)
        lockedByEvent.set(evId, cur)
    }

    return res.status(200).json(
        new ApiResponse(
            200,
            {
                walletBalance: roundCurrency(user.walletBalance || 0),
                razorpayConfigured: cfg.configured,
                razorpayKeyId: cfg.configured ? cfg.keyId : "",
                freeTeamLimit: effectiveFreeLimit,
                commissionPercent: lowPct,
                highFeeCommissionPercent: highPct,
                commissionThreshold: thresh,
                commissionRuleText: `${lowPct}% (< ₹${thresh}) · ${highPct}% (₹${thresh}+)`,
                subscription: user.subscription || { plan: "pay_as_you_go", isFreeOverride: false },
                hasActiveSubscription: isUserSubscriptionActive(user),
                quotaLockEnabled: ENABLE_TEAM_QUOTA_LOCK,
                lockedEvents: Array.from(lockedByEvent.values()),
                transactions
            },
            "Wallet details fetched successfully"
        )
    )
})

export const createWalletRechargeOrder = asyncHandler(async (req, res) => {
    const amount = Number(req.body?.amount)
    if (!Number.isFinite(amount) || amount < 50 || amount > 100000) {
        throw new ApiError(400, "Recharge amount must be between ₹50 and ₹1,00,000")
    }

    const cleanAmount = roundCurrency(amount)
    const order = await createRazorpayOrder({
        amountRupees: cleanAmount,
        receipt: `wal_${String(req.user._id).slice(-8)}_${Date.now()}`,
        notes: {
            type: "wallet_recharge",
            userId: String(req.user._id),
            amountRupees: String(cleanAmount)
        }
    })

    return res.status(200).json(
        new ApiResponse(
            200,
            {
                ...order,
                prefill: {
                    name: req.user.name || "",
                    email: req.user.email || "",
                    contact: req.user.phonenumber || ""
                }
            },
            "Razorpay wallet recharge order created"
        )
    )
})

export const verifyWalletRecharge = asyncHandler(async (req, res) => {
    const {
        razorpayOrderId,
        razorpayPaymentId,
        razorpaySignature
    } = req.body

    if (!razorpayOrderId || !razorpayPaymentId || !razorpaySignature) {
        throw new ApiError(400, "razorpayOrderId, razorpayPaymentId, and razorpaySignature are required")
    }

    const isValidSig = verifyRazorpayPaymentSignature({
        orderId: razorpayOrderId,
        paymentId: razorpayPaymentId,
        signature: razorpaySignature
    })

    if (!isValidSig) {
        throw new ApiError(400, "Invalid Razorpay payment signature")
    }

    const cleanPaymentId = String(razorpayPaymentId).trim()
    const existingTx = await WalletTransaction.findOne({ razorpayPaymentId: cleanPaymentId }).lean()
    if (existingTx) {
        const currentUser = await User.findById(req.user._id).select("walletBalance").lean()
        return res.status(200).json(
            new ApiResponse(
                200,
                {
                    walletBalance: roundCurrency(currentUser?.walletBalance || 0),
                    transaction: existingTx,
                    alreadyProcessed: true
                },
                "Wallet recharge already credited"
            )
        )
    }

    const orderData = await fetchRazorpayOrder(razorpayOrderId)
    if (String(orderData?.notes?.userId || "") !== String(req.user._id)) {
        throw new ApiError(403, "Order does not belong to your account")
    }
    if (String(orderData?.notes?.type || "") !== "wallet_recharge") {
        throw new ApiError(400, "Invalid order type for wallet recharge")
    }

    const creditedAmount = roundCurrency(Number(orderData.amount || 0) / 100)
    if (creditedAmount <= 0) {
        throw new ApiError(400, "Invalid recharge amount on Razorpay order")
    }

    // Claim the unique razorpayPaymentId BEFORE incrementing walletBalance to block concurrent double-credit races
    let tx
    try {
        tx = await WalletTransaction.create({
            userId: req.user._id,
            type: "credit",
            amount: creditedAmount,
            balanceAfter: 0,
            paymentMethod: "razorpay",
            razorpayOrderId: String(razorpayOrderId).trim(),
            razorpayPaymentId: cleanPaymentId,
            description: `Wallet recharge of ₹${creditedAmount} via Razorpay`,
            status: "pending"
        })
    } catch (dupErr) {
        if (dupErr?.code === 11000) {
            const existing = await WalletTransaction.findOne({ razorpayPaymentId: cleanPaymentId }).lean()
            const currentUser = await User.findById(req.user._id).select("walletBalance").lean()
            return res.status(200).json(
                new ApiResponse(
                    200,
                    {
                        walletBalance: roundCurrency(currentUser?.walletBalance || 0),
                        transaction: existing || null,
                        alreadyProcessed: true
                    },
                    "Wallet recharge already credited"
                )
            )
        }
        throw dupErr
    }

    const updatedUser = await User.findByIdAndUpdate(
        req.user._id,
        { $inc: { walletBalance: creditedAmount } },
        { new: true }
    ).select("walletBalance")

    if (!updatedUser) {
        await WalletTransaction.deleteOne({ _id: tx._id }).catch(() => {})
        throw new ApiError(404, "User account not found")
    }

    const newBalance = roundCurrency(updatedUser.walletBalance)
    tx.balanceAfter = newBalance
    tx.status = "completed"
    await tx.save()

    return res.status(200).json(
        new ApiResponse(
            200,
            {
                walletBalance: newBalance,
                creditedAmount,
                transaction: tx
            },
            `₹${creditedAmount} added to your EventHub Wallet!`
        )
    )
})

export const unlockEventTeamsWithWallet = asyncHandler(async (req, res) => {
    const { eventId } = req.params
    if (!mongoose.isValidObjectId(eventId)) {
        throw new ApiError(400, "Invalid eventId")
    }

    const event = await Event.findById(eventId)
    if (!event || event.status === "Deleted") {
        throw new ApiError(404, "Event not found")
    }

    const isCreator = String(event.createdBy) === String(req.user._id)
    if (!isCreator && req.user.role !== "admin") {
        throw new ApiError(403, "Only the event faculty organizer can unlock team details")
    }

    const lockedTeams = await Team.find({
        eventId: event._id,
        detailsUnlocked: false
    }).sort({ createdAt: 1 })

    if (lockedTeams.length === 0) {
        const user = await User.findById(event.createdBy).select("walletBalance").lean()
        return res.status(200).json(
            new ApiResponse(
                200,
                {
                    unlockedCount: 0,
                    totalDeducted: 0,
                    walletBalance: roundCurrency(user?.walletBalance || 0)
                },
                "All teams for this event are already unlocked"
            )
        )
    }

    const ownerDoc = await User.findById(event.createdBy).select("walletBalance subscription").lean()
    const exemptFromFee = Boolean(event.isSubscriptionFree) || isUserSubscriptionActive(ownerDoc)

    const opsSnap = await getOpsSnapshot().catch(() => null)
    const billingCfg = opsSnap?.billing || null
    let totalCost = 0
    if (!exemptFromFee) {
        for (const t of lockedTeams) {
            const fee = Number(t.platformFeeCharged) > 0
                ? Number(t.platformFeeCharged)
                : calculateTeamPlatformFee(t.amountPaid || event.registrationFee || 0, null, billingCfg)
            totalCost = roundCurrency(totalCost + fee)
        }
    }

    const ownerId = event.createdBy
    if (totalCost > 0) {
        const debitedOwner = await User.findOneAndUpdate(
            { _id: ownerId, walletBalance: { $gte: totalCost } },
            { $inc: { walletBalance: -totalCost } },
            { new: true }
        ).select("walletBalance")

        if (!debitedOwner) {
            const curOwner = await User.findById(ownerId).select("walletBalance").lean()
            throw new ApiError(
                402,
                `Insufficient wallet balance. Need ₹${totalCost} to unlock ${lockedTeams.length} team(s), current balance is ₹${roundCurrency(curOwner?.walletBalance || 0)}.`
            )
        }

        const balanceAfter = roundCurrency(debitedOwner.walletBalance)
        await Promise.all([
            Team.updateMany(
                { _id: { $in: lockedTeams.map((t) => t._id) } },
                { $set: { detailsUnlocked: true } }
            ),
            Event.updateOne(
                { _id: event._id },
                { $inc: { unlockedTeamQuota: lockedTeams.length } }
            ),
            WalletTransaction.create({
                userId: ownerId,
                type: "debit",
                amount: totalCost,
                balanceAfter,
                paymentMethod: "wallet",
                eventId: event._id,
                description: `Unlocked ${lockedTeams.length} team roster(s) for "${event.title}"`,
                status: "completed"
            })
        ])

        return res.status(200).json(
            new ApiResponse(
                200,
                {
                    unlockedCount: lockedTeams.length,
                    totalDeducted: totalCost,
                    walletBalance: balanceAfter
                },
                `Unlocked ${lockedTeams.length} team(s) successfully!`
            )
        )
    }

    await Team.updateMany(
        { _id: { $in: lockedTeams.map((t) => t._id) } },
        { $set: { detailsUnlocked: true } }
    )
    const owner = await User.findById(ownerId).select("walletBalance").lean()
    return res.status(200).json(
        new ApiResponse(
            200,
            {
                unlockedCount: lockedTeams.length,
                totalDeducted: 0,
                walletBalance: roundCurrency(owner?.walletBalance || 0)
            },
            `Unlocked ${lockedTeams.length} team(s) successfully!`
        )
    )
})
