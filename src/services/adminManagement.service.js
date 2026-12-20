import crypto from "crypto"
import mongoose from "mongoose"
import Event from "../models/event.models.js"
import Team from "../models/team.models.js"
import Expense from "../models/expense.models.js"
import User from "../models/user.models.js"
import Coordinator from "../models/coordinator.models.js"
import redisClient, { ConnectRedis } from "../config/redis.js"
import adminRedisClient, { ConnectAdminRedis } from "../config/adminRedis.js"

export const BLOCK_USER_PREFIX = "block:user:"

export const generateStatusRef = (prefix = "USR") => {
    return `${prefix}-${crypto.randomBytes(3).toString("hex").toUpperCase()}`
}

export const recomputeEventBudgetFromExpenses = async (eventId) => {
    if (!mongoose.isValidObjectId(eventId)) return null
    const eId = new mongoose.Types.ObjectId(eventId)

    const agg = await Expense.aggregate([
        {
            $match: {
                eventId: eId,
                approvalStatus: "approved"
            }
        },
        {
            $group: {
                _id: "$category",
                spent: { $sum: { $ifNull: ["$approvedAmount", "$requestedAmount"] } }
            }
        }
    ])

    const spentByCategory = new Map()
    let totalSpent = 0
    for (const row of agg) {
        const val = Math.round((Number(row.spent) || 0) * 100) / 100
        spentByCategory.set(row._id, val)
        totalSpent = Math.round((totalSpent + val) * 100) / 100
    }

    const event = await Event.findById(eId).setOptions({ withDeleted: true })
    if (!event) return null

    const categories = (event.budget?.categories || []).map((cat) => ({
        ...(typeof cat.toObject === "function" ? cat.toObject() : cat),
        spentAmount: spentByCategory.get(cat.name) || 0
    }))

    await Event.updateOne(
        { _id: eId },
        {
            $set: {
                "budget.totalSpent": totalSpent,
                "budget.categories": categories
            }
        },
        { withDeleted: true }
    )

    return { totalSpent, categories }
}

export const recountEventRegistrations = async (eventId) => {
    if (!mongoose.isValidObjectId(eventId)) return null
    const eId = new mongoose.Types.ObjectId(eventId)

    const count = await Team.countDocuments({
        eventId: eId,
        registrationStatus: { $ne: "cancelled" }
    })

    await Event.updateOne(
        { _id: eId },
        { $set: { registeredCount: count } },
        { withDeleted: true }
    )

    return count
}

export const setUserBlockInRedis = async ({ userId, status, until = null, ref = "" }) => {
    try {
        await ConnectRedis()
        if (!redisClient.isOpen) return
        const key = `${BLOCK_USER_PREFIX}${userId}`
        if (status === "active") {
            await redisClient.del(key)
            return
        }
        const payload = JSON.stringify({
            status,
            until: until ? new Date(until).toISOString() : null,
            ref
        })
        if (until) {
            const ttlSec = Math.max(1, Math.floor((new Date(until).getTime() - Date.now()) / 1000))
            await redisClient.set(key, payload, { EX: ttlSec })
        } else {
            await redisClient.set(key, payload, { EX: 30 * 24 * 60 * 60 })
        }
    } catch (err) {
        console.error("[adminManagement] Redis block:user update failed:", err?.message)
    }
}

export const clearUserCache = async (userId) => {
    try {
        await ConnectAdminRedis()
        if (adminRedisClient.isOpen) {
            await adminRedisClient.del(`admin:usercache:${userId}`)
        }
    } catch {
        // ignore
    }
    try {
        await ConnectRedis()
        if (redisClient.isOpen) {
            await Promise.all([
                redisClient.del(`auth:user:${userId}`),
                redisClient.set(`auth:revoked:${userId}`, String(Date.now()), { EX: 120 })
            ])
        }
    } catch {
        // ignore
    }
}

export const getRecordImpactSummary = async (type, id) => {
    if (!mongoose.isValidObjectId(id)) return null
    const objId = new mongoose.Types.ObjectId(id)

    if (type === "events") {
        const [regCount, paidAgg, expCount, expAgg, coordCount] = await Promise.all([
            Team.countDocuments({ eventId: objId }).setOptions({ withDeleted: true }),
            Team.aggregate([
                { $match: { eventId: objId, paymentStatus: "verified" } },
                { $group: { _id: null, total: { $sum: { $ifNull: ["$amountPaid", 0] } } } }
            ]).option({ withDeleted: true }),
            Expense.countDocuments({ eventId: objId }).setOptions({ withDeleted: true }),
            Expense.aggregate([
                { $match: { eventId: objId, approvalStatus: "approved" } },
                { $group: { _id: null, total: { $sum: { $ifNull: ["$approvedAmount", "$requestedAmount"] } } } }
            ]).option({ withDeleted: true }),
            Coordinator.countDocuments({ eventId: objId })
        ])

        return {
            registrations: regCount,
            paidAmount: paidAgg[0]?.total || 0,
            expenses: expCount,
            approvedAmount: expAgg[0]?.total || 0,
            coordinators: coordCount
        }
    }

    if (type === "users") {
        const [regCount, expCount, eventsCreated, coordCount] = await Promise.all([
            Team.countDocuments({ leaderId: objId }).setOptions({ withDeleted: true }),
            Expense.countDocuments({ coordinatorId: objId }).setOptions({ withDeleted: true }),
            Event.countDocuments({ createdBy: objId }).setOptions({ withDeleted: true }),
            Coordinator.countDocuments({ userId: objId })
        ])
        return {
            registrations: regCount,
            paidAmount: 0,
            expenses: expCount,
            approvedAmount: 0,
            coordinators: coordCount,
            eventsCreated
        }
    }

    if (type === "registrations") {
        const team = await Team.findById(objId).setOptions({ withDeleted: true }).lean()
        if (!team) return null
        return {
            registrations: 1,
            paidAmount: (team.amountPaid || 0) + (team.finalPayment?.amount || 0),
            expenses: 0,
            approvedAmount: 0,
            coordinators: 0
        }
    }

    if (type === "expenses") {
        const expense = await Expense.findById(objId).setOptions({ withDeleted: true }).lean()
        if (!expense) return null
        return {
            registrations: 0,
            paidAmount: 0,
            expenses: 1,
            approvedAmount: expense.approvalStatus === "approved" ? (expense.approvedAmount ?? expense.requestedAmount) : 0,
            coordinators: 0
        }
    }

    return null
}

export default {
    BLOCK_USER_PREFIX,
    generateStatusRef,
    recomputeEventBudgetFromExpenses,
    recountEventRegistrations,
    setUserBlockInRedis,
    clearUserCache,
    getRecordImpactSummary
}
