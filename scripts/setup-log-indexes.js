import "dotenv/config"
import fs from "fs"
import dotenv from "dotenv"
if (fs.existsSync("/etc/secrets/.env")) {
    dotenv.config({ path: "/etc/secrets/.env" })
}
import { connectLogDb } from "../src/config/logDb.js"

const INDEX_SPECS = {
    request_logs: [
        { key: { requestId: 1 }, options: { unique: true, name: "uniq_requestId" } },
        { key: { timestamp: -1 }, options: { name: "idx_timestamp_desc" } },
        { key: { route: 1, timestamp: -1 }, options: { name: "idx_route_timestamp" } },
        { key: { status: 1, timestamp: -1 }, options: { name: "idx_status_timestamp" } },
        { key: { errorFingerprint: 1, timestamp: -1 }, options: { name: "idx_fingerprint_timestamp" } },
        { key: { userId: 1, timestamp: -1 }, options: { name: "idx_userId_timestamp" } },
        { key: { eventId: 1, timestamp: -1 }, options: { name: "idx_eventId_timestamp" } },
        { key: { expireAt: 1 }, options: { expireAfterSeconds: 0, name: "ttl_expireAt" } }
    ],
    error_groups: [
        { key: { fingerprint: 1 }, options: { unique: true, name: "uniq_fingerprint" } },
        { key: { resolved: 1, lastSeen: -1 }, options: { name: "idx_resolved_lastSeen" } },
        { key: { category: 1, lastSeen: -1 }, options: { name: "idx_category_lastSeen" } },
        { key: { expireAt: 1 }, options: { expireAfterSeconds: 0, name: "ttl_expireAt" } }
    ],
    metrics_1min: [
        { key: { minute: 1, method: 1, route: 1 }, options: { unique: true, name: "uniq_minute_method_route" } },
        { key: { route: 1, minute: -1 }, options: { name: "idx_route_minute" } },
        { key: { expireAt: 1 }, options: { expireAfterSeconds: 0, name: "ttl_expireAt" } }
    ],
    email_log: [
        { key: { timestamp: -1 }, options: { name: "idx_timestamp_desc" } },
        { key: { status: 1, timestamp: -1 }, options: { name: "idx_status_timestamp" } },
        { key: { type: 1, timestamp: -1 }, options: { name: "idx_type_timestamp" } },
        { key: { refId: 1 }, options: { name: "idx_refId" } },
        { key: { expireAt: 1 }, options: { expireAfterSeconds: 0, name: "ttl_expireAt" } }
    ],
    alerts_log: [
        { key: { timestamp: -1 }, options: { name: "idx_timestamp_desc" } },
        { key: { alertKey: 1, timestamp: -1 }, options: { name: "idx_alertKey_timestamp" } },
        { key: { expireAt: 1 }, options: { expireAfterSeconds: 0, name: "ttl_expireAt" } }
    ],
    admin_audit: [
        { key: { createdAt: -1 }, options: { name: "idx_createdAt_desc" } },
        { key: { status: 1, createdAt: 1 }, options: { name: "idx_status_createdAt" } },
        { key: { adminId: 1, createdAt: -1 }, options: { name: "idx_adminId_createdAt" } },
        { key: { adminEmail: 1, createdAt: -1 }, options: { name: "idx_adminEmail_createdAt" } },
        { key: { action: 1, createdAt: -1 }, options: { name: "idx_action_createdAt" } },
        { key: { "target.type": 1, "target.id": 1 }, options: { name: "idx_target" } },
        { key: { requestId: 1 }, options: { name: "idx_requestId" } }
        // Intentionally NO TTL index on admin_audit (append-only permanent audit log)
    ],
    ai_query_logs: [
        { key: { timestamp: -1 }, options: { name: "idx_timestamp_desc" } },
        { key: { kind: 1, timestamp: -1 }, options: { name: "idx_kind_timestamp" } },
        { key: { llmCalled: 1, timestamp: -1 }, options: { name: "idx_llm_timestamp" } },
        { key: { eventId: 1, timestamp: -1 }, options: { name: "idx_eventId_timestamp" } },
        { key: { userId: 1, timestamp: -1 }, options: { name: "idx_userId_timestamp" } },
        { key: { expireAt: 1 }, options: { expireAfterSeconds: 0, name: "ttl_expireAt" } }
    ]
}

const sameKeyPattern = (a, b) => {
    const aKeys = Object.keys(a || {})
    const bKeys = Object.keys(b || {})
    if (aKeys.length !== bKeys.length) return false
    return aKeys.every((k, idx) => k === bKeys[idx] && a[k] === b[k])
}

async function ensureCollection(db, name) {
    const existing = await db.listCollections({ name }).toArray()
    if (existing.length === 0) {
        await db.createCollection(name)
        console.log(`[setup-log-indexes] Created collection: ${name}`)
    }
}

async function syncCollectionIndexes(db, collectionName, specs) {
    await ensureCollection(db, collectionName)
    const collection = db.collection(collectionName)
    const existingIndexes = await collection.indexes()

    for (const spec of specs) {
        const match = existingIndexes.find((idx) => sameKeyPattern(idx.key, spec.key))

        if (!match) {
            await collection.createIndex(spec.key, spec.options)
            console.log(`[setup-log-indexes] ${collectionName}: created ${spec.options.name}`)
            continue
        }

        const wantTtl = spec.options.expireAfterSeconds
        const hasTtl = match.expireAfterSeconds
        const wantUnique = Boolean(spec.options.unique)
        const hasUnique = Boolean(match.unique)

        if (wantTtl !== undefined && hasTtl !== wantTtl) {
            if (hasTtl !== undefined) {
                await db.command({
                    collMod: collectionName,
                    index: {
                        keyPattern: spec.key,
                        expireAfterSeconds: wantTtl
                    }
                })
                console.log(
                    `[setup-log-indexes] ${collectionName}: collMod updated TTL on ${match.name} (${hasTtl} -> ${wantTtl})`
                )
            } else {
                await collection.dropIndex(match.name)
                await collection.createIndex(spec.key, spec.options)
                console.log(
                    `[setup-log-indexes] ${collectionName}: recreated ${spec.options.name} with TTL=${wantTtl}`
                )
            }
            continue
        }

        if (wantUnique !== hasUnique) {
            await collection.dropIndex(match.name)
            await collection.createIndex(spec.key, spec.options)
            console.log(
                `[setup-log-indexes] ${collectionName}: recreated ${spec.options.name} (unique=${wantUnique})`
            )
            continue
        }

        console.log(`[setup-log-indexes] ${collectionName}: OK (${match.name})`)
    }
}

async function main() {
    const conn = await connectLogDb()
    const db = conn.db

    for (const [collectionName, specs] of Object.entries(INDEX_SPECS)) {
        await syncCollectionIndexes(db, collectionName, specs)
    }

    await conn.close()
    console.log("[setup-log-indexes] All logDb indexes synchronized successfully.")
}

main().catch((err) => {
    console.error("[setup-log-indexes] Failed:", err.message)
    process.exit(1)
})
