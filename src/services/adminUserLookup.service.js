import mongoose from "mongoose"
import User from "../models/user.models.js"
import adminRedisClient, { ConnectAdminRedis } from "../config/adminRedis.js"

const USER_CACHE_PREFIX = "admin:usercache:"
const USER_CACHE_TTL_SEC = 60

export const batchLookupUsers = async (rawUserIds = []) => {
    const validIds = Array.from(
        new Set(
            rawUserIds
                .map((id) => (id ? String(id) : ""))
                .filter((id) => id && mongoose.isValidObjectId(id))
        )
    )

    const resultMap = new Map()
    if (validIds.length === 0) return resultMap

    const missingIds = []
    try {
        await ConnectAdminRedis()
        if (adminRedisClient.isOpen) {
            const keys = validIds.map((id) => `${USER_CACHE_PREFIX}${id}`)
            const cachedValues = await adminRedisClient.mGet(keys)
            validIds.forEach((id, idx) => {
                const raw = cachedValues?.[idx]
                if (raw) {
                    try {
                        resultMap.set(id, JSON.parse(raw))
                        return
                    } catch {
                        // ignore parse error
                    }
                }
                missingIds.push(id)
            })
        } else {
            missingIds.push(...validIds)
        }
    } catch {
        missingIds.push(...validIds)
    }

    if (missingIds.length > 0) {
        const users = await User.find({ _id: { $in: missingIds } })
            .setOptions({ withDeleted: true })
            .select("name email role collegename accountStatus status isDeleted")
            .lean()

        const foundById = new Map(users.map((u) => [String(u._id), u]))
        const multi = adminRedisClient.isOpen ? adminRedisClient.multi() : null

        for (const id of missingIds) {
            const userDoc = foundById.get(id)
            const entry = userDoc
                ? {
                    _id: String(userDoc._id),
                    name: userDoc.name,
                    email: userDoc.email,
                    role: userDoc.role,
                    collegename: userDoc.collegename,
                    status: userDoc.status || userDoc.accountStatus || "active",
                    isDeleted: Boolean(userDoc.isDeleted),
                    deletedFallback: false
                }
                : {
                    _id: id,
                    name: `deleted user (id ${id})`,
                    email: "",
                    role: "unknown",
                    collegename: "",
                    status: "deleted",
                    isDeleted: true,
                    deletedFallback: true
                }

            resultMap.set(id, entry)
            if (multi) {
                multi.set(`${USER_CACHE_PREFIX}${id}`, JSON.stringify(entry), { EX: USER_CACHE_TTL_SEC })
            }
        }

        if (multi) {
            await multi.exec().catch(() => {})
        }
    }

    return resultMap
}

export default {
    batchLookupUsers
}
