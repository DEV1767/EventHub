import crypto from "crypto"
import redisClient, { ConnectRedis } from "../config/redis.js"
import { connectLogDb } from "../config/logDb.js"
import { getAdminAuditModel } from "../models/log/adminAudit.model.js"
import { getActionDefinition } from "../admin/actions.js"
import { extractClientIp, maskSensitiveText } from "../utils/logSanitizer.js"

export const AUDIT_UNRESOLVED_LIST_KEY = "audit:unresolved"
const STALE_PENDING_MS = 10 * 60 * 1000

const SENSITIVE_FIELD_NAMES = new Set([
    "password",
    "passwordhash",
    "refreshtoken",
    "accesstoken",
    "token",
    "resetpasswordtoken",
    "otp",
    "otphash",
    "stepuptoken",
    "csrftoken",
    "secret",
    "accountnumber",
    "bankdetails"
])

export const stripSensitiveFields = (value, depth = 0) => {
    if (value === null || value === undefined || depth > 6) return value
    if (value instanceof Date) return value.toISOString()
    if (typeof value !== "object") return value
    if (typeof value.toObject === "function") {
        value = value.toObject()
    }
    if (Array.isArray(value)) {
        return value.map((item) => stripSensitiveFields(item, depth + 1))
    }

    const out = {}
    for (const [k, v] of Object.entries(value)) {
        if (SENSITIVE_FIELD_NAMES.has(k.toLowerCase())) {
            continue
        }
        out[k] = stripSensitiveFields(v, depth + 1)
    }
    return out
}

const isPlainObject = (v) =>
    v !== null && typeof v === "object" && !Array.isArray(v) && !(v instanceof Date)

export const computeDiff = (before, after) => {
    const cleanBefore = stripSensitiveFields(before)
    const cleanAfter = stripSensitiveFields(after)

    if (!isPlainObject(cleanBefore) && !isPlainObject(cleanAfter)) {
        if (JSON.stringify(cleanBefore) === JSON.stringify(cleanAfter)) return null
        return { before: cleanBefore ?? null, after: cleanAfter ?? null }
    }

    const bObj = isPlainObject(cleanBefore) ? cleanBefore : {}
    const aObj = isPlainObject(cleanAfter) ? cleanAfter : {}
    const keys = new Set([...Object.keys(bObj), ...Object.keys(aObj)])
    const diff = {}

    for (const key of keys) {
        const bVal = bObj[key]
        const aVal = aObj[key]
        if (JSON.stringify(bVal) !== JSON.stringify(aVal)) {
            diff[key] = {
                from: bVal === undefined ? null : bVal,
                to: aVal === undefined ? null : aVal
            }
        }
    }

    return Object.keys(diff).length > 0 ? diff : null
}

const sortKeysDeep = (val) => {
    if (val === null || val === undefined || typeof val !== "object") return val
    if (val instanceof Date) return val.toISOString()
    if (Array.isArray(val)) return val.map(sortKeysDeep)
    const sorted = {}
    for (const key of Object.keys(val).sort()) {
        if (val[key] !== undefined) {
            sorted[key] = sortKeysDeep(val[key])
        }
    }
    return sorted
}

export const canonicalizeTarget = (target) => {
    const normalized = target && typeof target === "object"
        ? sortKeysDeep(target)
        : { type: "target", id: String(target || "") }
    return JSON.stringify(normalized)
}

export const hashTarget = (target) => {
    return crypto
        .createHash("sha256")
        .update(canonicalizeTarget(target))
        .digest("hex")
}

const normalizeTargetDoc = (target) => {
    if (!target) return { type: "system", id: "" }
    if (typeof target === "string") return { type: "record", id: target }
    return {
        type: String(target.type || "record"),
        id: target.id !== undefined && target.id !== null ? String(target.id) : "",
        ...(target.filterHash ? { filterHash: String(target.filterHash) } : {})
    }
}

const transitionAuditEntry = async (entryId, updateDoc) => {
    const AdminAudit = getAdminAuditModel()
    return await AdminAudit.updateOne(
        { _id: entryId, status: "pending" },
        { $set: updateDoc }
    )
}

const finalizeWithRetry = async (entryId, updateDoc) => {
    for (let attempt = 0; attempt < 2; attempt++) {
        try {
            await connectLogDb()
            await transitionAuditEntry(entryId, updateDoc)
            return true
        } catch (err) {
            if (attempt === 1) {
                console.error(`[audit] Final update failed for ${entryId}:`, err?.message)
            }
        }
    }

    try {
        await ConnectRedis()
        if (redisClient.isOpen) {
            await redisClient.rPush(
                AUDIT_UNRESOLVED_LIST_KEY,
                JSON.stringify({
                    auditId: String(entryId),
                    desiredStatus: updateDoc.status,
                    error: updateDoc.error || "",
                    failedAt: new Date().toISOString()
                })
            )
        }
    } catch {
        // Best-effort tracking; flush job will still catch pending entries > 10 min
    }
    return false
}

export const withAudit = async ({
    req,
    actorType = "admin",
    admin = null,
    action,
    target,
    reason = "",
    stepUp = false,
    getBefore = null,
    perform,
    getAfter = null
}) => {
    const actionDef = getActionDefinition(action)
    if (!actionDef) {
        const err = new Error(`Unknown admin action rejected: ${action}`)
        err.statusCode = 403
        throw err
    }

    if (action === "financial.override" && !String(reason || "").trim()) {
        const err = new Error("Reason is mandatory for financial actions")
        err.statusCode = 400
        throw err
    }

    const activeAdmin = admin || req?.admin || null
    const beforeRaw = getBefore ? await getBefore() : null
    const before = stripSensitiveFields(beforeRaw)

    // Step 1: Insert pending audit entry BEFORE mainDb write. Abort if insert fails.
    let auditEntry
    try {
        await connectLogDb()
        const AdminAudit = getAdminAuditModel()
        auditEntry = await AdminAudit.create({
            actorType,
            adminId: activeAdmin?._id || null,
            adminEmail: activeAdmin?.email || "",
            action,
            target: normalizeTargetDoc(target),
            before,
            after: null,
            diff: null,
            reason: String(reason || "").trim(),
            status: "pending",
            error: "",
            ip: req ? extractClientIp(req) : "",
            userAgent: String(req?.headers?.["user-agent"] || "").slice(0, 300),
            requestId: req?.requestId || "",
            stepUp: Boolean(stepUp),
            createdAt: new Date(),
            completedAt: null
        })
    } catch (auditErr) {
        const abortErr = new Error(`Audit log write failed; action aborted: ${auditErr?.message}`)
        abortErr.statusCode = 503
        throw abortErr
    }

    // Step 2: Execute mainDb action
    let result
    try {
        result = await perform()
    } catch (performErr) {
        await finalizeWithRetry(auditEntry._id, {
            status: "failed",
            error: maskSensitiveText(performErr?.message || "Action failed", 1000),
            completedAt: new Date()
        })
        throw performErr
    }

    // Step 3: Mark done with after/diff
    let after = null
    try {
        const afterRaw = getAfter ? await getAfter(result) : null
        after = stripSensitiveFields(afterRaw)
    } catch {
        after = null
    }

    const diff = computeDiff(before, after)

    await finalizeWithRetry(auditEntry._id, {
        status: "done",
        after,
        diff,
        completedAt: new Date()
    })

    return {
        result,
        auditId: auditEntry._id
    }
}

export const recordAuthOrSystemAudit = async ({
    req = null,
    actorType = "admin",
    adminId = null,
    adminEmail = "",
    action,
    target = { type: "admin", id: "" },
    status = "done",
    reason = "",
    error = "",
    stepUp = false,
    before = null,
    after = null
}) => {
    try {
        await connectLogDb()
        const AdminAudit = getAdminAuditModel()
        await AdminAudit.create({
            actorType,
            adminId: adminId || null,
            adminEmail: String(adminEmail || "").toLowerCase().trim(),
            action,
            target: normalizeTargetDoc(target),
            before: stripSensitiveFields(before),
            after: stripSensitiveFields(after),
            diff: computeDiff(before, after),
            reason: String(reason || "").trim(),
            status,
            error: error ? maskSensitiveText(error, 1000) : "",
            ip: req ? extractClientIp(req) : "",
            userAgent: String(req?.headers?.["user-agent"] || "").slice(0, 300),
            requestId: req?.requestId || "",
            stepUp: Boolean(stepUp),
            createdAt: new Date(),
            completedAt: status === "pending" ? null : new Date()
        })
    } catch (err) {
        console.error(`[audit] Failed to record ${action}:`, err?.message)
    }
}

export const markStalePendingAuditsUnknown = async () => {
    try {
        await connectLogDb()
        const AdminAudit = getAdminAuditModel()
        const cutoff = new Date(Date.now() - STALE_PENDING_MS)

        const res = await AdminAudit.updateMany(
            {
                status: "pending",
                createdAt: { $lt: cutoff }
            },
            {
                $set: {
                    status: "unknown",
                    error: "Unresolved pending audit entry (>10 min); verify manually",
                    completedAt: new Date()
                }
            }
        )

        // Drain stale entries from audit:unresolved list once marked unknown
        if (redisClient.isOpen) {
            const items = await redisClient.lRange(AUDIT_UNRESOLVED_LIST_KEY, 0, 99)
            if (items && items.length > 0) {
                const retryIds = []
                for (const raw of items) {
                    try {
                        const parsed = JSON.parse(raw)
                        if (parsed?.auditId) retryIds.push(parsed.auditId)
                    } catch {
                        // ignore
                    }
                }
                if (retryIds.length > 0) {
                    await AdminAudit.updateMany(
                        { _id: { $in: retryIds }, status: "pending", createdAt: { $lt: cutoff } },
                        {
                            $set: {
                                status: "unknown",
                                error: "Unresolved pending audit entry (>10 min); verify manually",
                                completedAt: new Date()
                            }
                        }
                    )
                }
                await redisClient.lTrim(AUDIT_UNRESOLVED_LIST_KEY, items.length, -1)
            }
        }

        return res?.modifiedCount || 0
    } catch (err) {
        console.error("[audit] markStalePendingAuditsUnknown failed:", err?.message)
        return 0
    }
}

export default {
    AUDIT_UNRESOLVED_LIST_KEY,
    stripSensitiveFields,
    computeDiff,
    canonicalizeTarget,
    hashTarget,
    withAudit,
    recordAuthOrSystemAudit,
    markStalePendingAuditsUnknown
}
