import crypto from "crypto"
import redisClient, { ConnectRedis } from "../config/redis.js"
import { normalizeAiBaseUrl } from "../utils/aiClient.js"

const SEMANTIC_IDX_PREFIX = "ai:rag:sem_idx:"
const SEMANTIC_ENTRY_PREFIX = "ai:rag:sem_ans:"
const MAX_INDEX_ENTRIES_PER_SCOPE = 120
const MAX_SEMANTIC_SCOPES = 100
const SEMANTIC_LOCAL_THRESHOLD = 0.78
const SEMANTIC_QDRANT_COLLECTION = "rag_semantic_cache"
const SEMANTIC_QDRANT_THRESHOLD = 0.90
const SEMANTIC_QDRANT_VECTOR_SIZE = 384

// Local L1 index mirror so even Redis-less unit tests and burst paths stay fast
const l1SemanticIndex = new Map()
let qdrantCollectionReady = false
let pythonEmbedDisabledUntil = 0

const CONCEPT_MAP = new Map([
    ["schedule", "__time"], ["timing", "__time"], ["timings", "__time"], ["time", "__time"],
    ["start", "__time"], ["starts", "__time"], ["started", "__time"], ["starting", "__time"],
    ["begin", "__time"], ["begins", "__time"], ["beginning", "__time"], ["kickoff", "__time"],
    ["when", "__time"], ["date", "__time"], ["dates", "__time"], ["hours", "__time"],
    ["duration", "__time"], ["reach", "__time"], ["arrive", "__time"], ["arrival", "__time"],

    ["fee", "__fee"], ["fees", "__fee"], ["cost", "__fee"], ["price", "__fee"], ["pricing", "__fee"],
    ["amount", "__fee"], ["pay", "__fee"], ["paying", "__fee"], ["payment", "__fee"],
    ["ticket", "__fee"], ["tickets", "__fee"], ["charge", "__fee"], ["charges", "__fee"], ["free", "__fee"],

    ["venue", "__venue"], ["location", "__venue"], ["located", "__venue"], ["place", "__venue"], ["where", "__venue"],
    ["hall", "__venue"], ["auditorium", "__venue"], ["room", "__venue"], ["block", "__venue"],
    ["campus", "__venue"], ["address", "__venue"], ["held", "__venue"], ["hosted", "__venue"], ["directions", "__venue"],

    ["gate", "__entry"], ["entry", "__entry"], ["entrance", "__entry"], ["checkin", "__entry"],
    ["pass", "__entry"], ["passes", "__entry"], ["qr", "__entry"],

    ["prize", "__prize"], ["prizes", "__prize"], ["reward", "__prize"], ["rewards", "__prize"],
    ["award", "__prize"], ["awards", "__prize"], ["winner", "__prize"], ["winners", "__prize"],
    ["cash", "__prize"], ["pool", "__prize"], ["winning", "__prize"], ["money", "__prize"],

    ["rule", "__rules"], ["rules", "__rules"], ["guideline", "__rules"], ["guidelines", "__rules"],
    ["eligibility", "__rules"], ["eligible", "__rules"], ["allowed", "__rules"], ["allow", "__rules"],
    ["criteria", "__rules"], ["requirement", "__rules"], ["requirements", "__rules"],
    ["regulation", "__rules"], ["regulations", "__rules"], ["format", "__rules"],

    ["team", "__team"], ["teams", "__team"], ["member", "__team"], ["members", "__team"],
    ["teammate", "__team"], ["teammates", "__team"], ["size", "__team"], ["limit", "__team"],
    ["max", "__team"], ["min", "__team"], ["individual", "__team"], ["solo", "__team"],
    ["group", "__team"], ["participants", "__team"], ["participant", "__team"], ["people", "__team"],

    ["food", "__food"], ["meal", "__food"], ["meals", "__food"], ["canteen", "__food"],
    ["cafeteria", "__food"], ["refreshment", "__food"], ["refreshments", "__food"],
    ["snack", "__food"], ["snacks", "__food"], ["eat", "__food"], ["dining", "__food"],

    ["ppt", "__ppt"], ["presentation", "__ppt"], ["slide", "__ppt"], ["slides", "__ppt"],
    ["deck", "__ppt"], ["drive", "__ppt"], ["submission", "__ppt"], ["submit", "__ppt"],
    ["upload", "__ppt"], ["template", "__ppt"],

    ["register", "__register"], ["registration", "__register"], ["signup", "__register"],
    ["enroll", "__register"], ["apply", "__register"], ["join", "__register"], ["joining", "__register"],

    ["deadline", "__deadline"], ["last", "__deadline"], ["close", "__deadline"], ["closes", "__deadline"],
    ["closing", "__deadline"], ["end", "__deadline"], ["ends", "__deadline"], ["cutoff", "__deadline"],

    ["certificate", "__certificate"], ["certificates", "__certificate"], ["cert", "__certificate"],

    ["contact", "__contact"], ["email", "__contact"], ["phone", "__contact"], ["organizer", "__contact"],
    ["organizers", "__contact"], ["coordinator", "__contact"], ["coordinators", "__contact"],
    ["help", "__contact"], ["support", "__contact"],

    ["overview", "__overview"], ["summary", "__overview"], ["summarize", "__overview"], ["summarise", "__overview"],
    ["about", "__overview"], ["describe", "__overview"], ["description", "__overview"], ["explain", "__overview"],
    ["intro", "__overview"], ["introduction", "__overview"], ["brief", "__overview"], ["highlights", "__overview"],
    ["info", "__overview"], ["information", "__overview"], ["details", "__overview"], ["detail", "__overview"]
])

const STOPWORDS = new Set([
    "a", "an", "the", "is", "are", "was", "were", "am", "be", "been", "being",
    "do", "does", "did", "can", "could", "would", "should", "will", "shall", "may",
    "i", "we", "you", "they", "it", "this", "that", "these", "those", "my", "our", "your",
    "what", "whats", "which", "who", "how", "much", "many", "there", "here",
    "for", "of", "in", "on", "at", "to", "from", "with", "by", "as", "into",
    "and", "or", "but", "if", "so", "than", "any", "all", "some",
    "please", "kindly", "tell", "me", "us", "give", "know", "want", "need", "have", "get",
    "quick", "short", "general",
    "event", "events", "hackathon", "workshop", "fest"
])

const EXCLUSIVE_SLOTS = ["breakfast", "lunch", "dinner", "initial", "final", "first", "second", "third"]
const GUARDED_CONCEPTS = ["__food", "__prize", "__certificate", "__ppt", "__deadline", "__fee", "__venue"]

export const extractSemanticProfile = (rawQuery, { eventTitle = "" } = {}) => {
    const clean = String(rawQuery || "")
        .toLowerCase()
        .replace(/[^\w\s]/g, " ")
        .replace(/\s+/g, " ")
        .trim()

    const titleTokens = new Set(
        String(eventTitle || "")
            .toLowerCase()
            .replace(/[^\w\s]/g, " ")
            .split(/\s+/)
            .filter((w) => w.length >= 3 && !STOPWORDS.has(w))
    )

    const rawWords = clean.split(" ").filter(Boolean)
    const withoutTitle =
        titleTokens.size > 0
            ? rawWords.filter((w) => !titleTokens.has(w))
            : rawWords
    const candidateWords = withoutTitle.length > 0 ? withoutTitle : rawWords
    const filteredWords = candidateWords.filter((w) => !STOPWORDS.has(w))
    const workingWords = filteredWords.length > 0 ? filteredWords : candidateWords

    const uniqueConcepts = []
    const canonicalIntents = []
    const otherTokens = []
    const exclusiveFlags = new Set()
    const numbers = new Set()

    for (const w of workingWords) {
        if (/^\d+$/.test(w)) numbers.add(w)
        if (EXCLUSIVE_SLOTS.includes(w)) exclusiveFlags.add(w)
        const mapped = CONCEPT_MAP.get(w)
        const sym = mapped || w
        if (!uniqueConcepts.includes(sym)) uniqueConcepts.push(sym)
        if (mapped && !canonicalIntents.includes(mapped)) canonicalIntents.push(mapped)
        if (!mapped && !otherTokens.includes(w)) otherTokens.push(w)
    }

    const trigramStr = workingWords.join(" ")
    const trigrams = []
    if (trigramStr.length >= 3) {
        for (let i = 0; i <= trigramStr.length - 3; i++) {
            trigrams.push(trigramStr.slice(i, i + 3))
        }
    } else if (trigramStr) {
        trigrams.push(trigramStr)
    }

    return {
        clean,
        concepts: uniqueConcepts,
        canonicalIntents,
        otherTokens,
        trigrams,
        exclusiveFlags: Array.from(exclusiveFlags).sort(),
        numbers: Array.from(numbers).sort()
    }
}

const buildFreqMap = (items) => {
    const m = new Map()
    for (const x of items) {
        m.set(x, (m.get(x) || 0) + 1)
    }
    return m
}

const cosineMaps = (aList, bList) => {
    if (!aList?.length || !bList?.length) return 0
    const a = buildFreqMap(aList)
    const b = buildFreqMap(bList)
    let dot = 0
    let normA = 0
    let normB = 0
    for (const v of a.values()) normA += v * v
    for (const v of b.values()) normB += v * v
    for (const [k, v] of a.entries()) {
        const bv = b.get(k)
        if (bv) dot += v * bv
    }
    const denom = Math.sqrt(normA) * Math.sqrt(normB)
    return denom > 0 ? dot / denom : 0
}

export const computeSemanticSimilarity = (profileA, profileB) => {
    if (!profileA || !profileB) return 0

    // Never match across different explicit numbers (e.g., Round 1 vs Round 2)
    if (JSON.stringify(profileA.numbers || []) !== JSON.stringify(profileB.numbers || [])) {
        return 0
    }

    // Never match across exclusive slots (e.g., breakfast vs lunch, initial vs final)
    if (JSON.stringify(profileA.exclusiveFlags || []) !== JSON.stringify(profileB.exclusiveFlags || [])) {
        return 0
    }

    const setA = new Set(profileA.concepts || [])
    const setB = new Set(profileB.concepts || [])

    for (const g of GUARDED_CONCEPTS) {
        const inA = setA.has(g)
        const inB = setB.has(g)
        if (inA !== inB) {
            return 0
        }
    }

    // If both queries express canonical campus intents (e.g., __time, __fee+__register, __venue),
    // compare intent match cleanly without penalizing paraphrases, while preventing mismatched
    // non-canonical topic nouns (e.g. "wifi rules" vs "parking rules").
    const intentsA = profileA.canonicalIntents || []
    const intentsB = profileB.canonicalIntents || []
    if (intentsA.length > 0 && intentsB.length > 0) {
        const otherA = profileA.otherTokens || []
        const otherB = profileB.otherTokens || []
        const otherSetB = new Set(otherB)
        const bothHaveSpecificTopics = otherA.length > 0 && otherB.length > 0
        const otherOverlap = otherA.some((t) => otherSetB.has(t))
        const intentSim = cosineMaps(intentsA, intentsB)
        const trigramSim = cosineMaps(profileA.trigrams, profileB.trigrams)

        if (bothHaveSpecificTopics && !otherOverlap) {
            const conceptSim = cosineMaps(profileA.concepts, profileB.concepts)
            return 0.72 * conceptSim + 0.28 * trigramSim
        }
        return 0.85 * intentSim + 0.15 * trigramSim
    }

    const conceptSim = cosineMaps(profileA.concepts, profileB.concepts)
    const trigramSim = cosineMaps(profileA.trigrams, profileB.trigrams)
    return 0.72 * conceptSim + 0.28 * trigramSim
}

const getQdrantEnv = () => {
    const url = (process.env.QDRANT_URL || "").trim().replace(/\/$/, "")
    const apiKey = (process.env.QDRANT_API_KEY || "").trim()
    return { url, apiKey, configured: Boolean(url && apiKey) }
}

const fetchQueryEmbedding = async (text) => {
    if (Date.now() < pythonEmbedDisabledUntil) return null
    const pyRaw = (process.env.PYTHON_AI_URL || "").trim()
    const internalKey = (process.env.INTERNAL_API_KEY || "").trim()
    if (!pyRaw || !internalKey) return null

    const base = normalizeAiBaseUrl(pyRaw)
    try {
        const res = await fetch(`${base}/api/embed`, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                "X-Internal-Key": internalKey
            },
            body: JSON.stringify({ text: String(text || "").slice(0, 500) }),
            signal: AbortSignal.timeout(2000)
        })
        if (res.status === 404 || res.status === 405) {
            pythonEmbedDisabledUntil = Date.now() + 5 * 60 * 1000
            return null
        }
        if (!res.ok) return null
        const body = await res.json()
        const vec = body?.embedding
        return Array.isArray(vec) && vec.length === SEMANTIC_QDRANT_VECTOR_SIZE ? vec : null
    } catch {
        return null
    }
}

const ensureQdrantPayloadIndexes = async (qd) => {
    for (const fieldName of ["event_id", "cache_version"]) {
        await fetch(`${qd.url}/collections/${SEMANTIC_QDRANT_COLLECTION}/index`, {
            method: "PUT",
            headers: { "Content-Type": "application/json", "api-key": qd.apiKey },
            body: JSON.stringify({ field_name: fieldName, field_schema: "keyword" }),
            signal: AbortSignal.timeout(3000)
        }).catch(() => {})
    }
}

const ensureQdrantSemanticCollection = async () => {
    if (qdrantCollectionReady) return true
    const qd = getQdrantEnv()
    if (!qd.configured) return false
    try {
        const check = await fetch(`${qd.url}/collections/${SEMANTIC_QDRANT_COLLECTION}`, {
            headers: { "api-key": qd.apiKey },
            signal: AbortSignal.timeout(2500)
        })
        if (check.ok) {
            const checkData = await check.json().catch(() => ({}))
            const schema = checkData?.result?.payload_schema || {}
            if (!schema.event_id || !schema.cache_version) {
                await ensureQdrantPayloadIndexes(qd)
            }
            qdrantCollectionReady = true
            return true
        }
        const createRes = await fetch(`${qd.url}/collections/${SEMANTIC_QDRANT_COLLECTION}`, {
            method: "PUT",
            headers: { "Content-Type": "application/json", "api-key": qd.apiKey },
            body: JSON.stringify({
                vectors: { size: SEMANTIC_QDRANT_VECTOR_SIZE, distance: "Cosine" }
            }),
            signal: AbortSignal.timeout(3000)
        })
        if (createRes.ok) {
            await ensureQdrantPayloadIndexes(qd)
            qdrantCollectionReady = true
            return true
        }
        return false
    } catch {
        return false
    }
}

const setL1SemanticScope = (idxKey, list) => {
    const verMarker = idxKey.indexOf(":v")
    if (verMarker > 0) {
        const scopePrefix = idxKey.slice(0, verMarker + 2)
        for (const k of l1SemanticIndex.keys()) {
            if (k.startsWith(scopePrefix) && k !== idxKey) {
                l1SemanticIndex.delete(k)
            }
        }
    }
    if (!l1SemanticIndex.has(idxKey) && l1SemanticIndex.size >= MAX_SEMANTIC_SCOPES) {
        const oldestKey = l1SemanticIndex.keys().next().value
        if (oldestKey) l1SemanticIndex.delete(oldestKey)
    }
    l1SemanticIndex.set(idxKey, list)
}

export const findSemanticCachedAnswer = async ({ eventId = "all", version = "0", query, eventTitle = "" }) => {
    const scopeId = String(eventId || "all")
    const verStr = String(version || "0")

    // 1. Fast Concept + N-gram Semantic Cache (zero extra network calls when in L1, ~5ms on Redis)
    const incomingProfile = extractSemanticProfile(query, { eventTitle })
    if (incomingProfile.concepts.length > 0) {
        try {
            const idxKey = `${SEMANTIC_IDX_PREFIX}${scopeId}:v${verStr}`
            let candidates = l1SemanticIndex.get(idxKey)

            if (!candidates) {
                await ConnectRedis().catch(() => {})
                if (redisClient.isOpen) {
                    const rawIdx = await redisClient.get(idxKey).catch(() => null)
                    if (rawIdx) {
                        candidates = JSON.parse(rawIdx)
                        if (Array.isArray(candidates)) {
                            setL1SemanticScope(idxKey, candidates)
                        }
                    }
                }
            }

            if (Array.isArray(candidates) && candidates.length > 0) {
                let bestCandidate = null
                let bestScore = 0
                for (const cand of candidates) {
                    const score = computeSemanticSimilarity(incomingProfile, cand.profile)
                    if (score >= SEMANTIC_LOCAL_THRESHOLD && score > bestScore) {
                        bestScore = score
                        bestCandidate = cand
                    }
                }

                if (bestCandidate) {
                    if (bestCandidate.payload?.answer) {
                        return {
                            payload: bestCandidate.payload,
                            similarity: Math.round(bestScore * 100) / 100,
                            backend: "concept-cosine"
                        }
                    }
                    if (redisClient.isOpen && bestCandidate.ansKey) {
                        const rawAns = await redisClient.get(bestCandidate.ansKey).catch(() => null)
                        if (rawAns) {
                            const parsed = JSON.parse(rawAns)
                            if (parsed?.answer) {
                                bestCandidate.payload = parsed
                                return {
                                    payload: parsed,
                                    similarity: Math.round(bestScore * 100) / 100,
                                    backend: "concept-cosine"
                                }
                            }
                        }
                    }
                }
            }
        } catch {
            // Fall through gracefully
        }
    }

    // 2. Dense Vector Semantic Cache in Qdrant (when /api/embed is available)
    const qd = getQdrantEnv()
    if (qd.configured && (process.env.PYTHON_AI_URL || "").trim()) {
        try {
            const vector = await fetchQueryEmbedding(query)
            if (vector && (await ensureQdrantSemanticCollection())) {
                const searchRes = await fetch(
                    `${qd.url}/collections/${SEMANTIC_QDRANT_COLLECTION}/points/search`,
                    {
                        method: "POST",
                        headers: { "Content-Type": "application/json", "api-key": qd.apiKey },
                        body: JSON.stringify({
                            vector,
                            limit: 1,
                            score_threshold: SEMANTIC_QDRANT_THRESHOLD,
                            with_payload: true,
                            filter: {
                                must: [
                                    { key: "event_id", match: { value: scopeId } },
                                    { key: "cache_version", match: { value: verStr } }
                                ]
                            }
                        }),
                        signal: AbortSignal.timeout(2500)
                    }
                )
                if (searchRes.ok) {
                    const body = await searchRes.json()
                    const hit = body?.result?.[0]
                    const cachedPayload = hit?.payload?.cached_payload
                    if (hit && cachedPayload?.answer) {
                        return {
                            payload: cachedPayload,
                            similarity: Math.round(Number(hit.score || 0) * 100) / 100,
                            backend: "qdrant-vector"
                        }
                    }
                }
            }
        } catch {
            // Non-blocking fallback
        }
    }

    return null
}

export const storeSemanticCachedAnswer = async ({ eventId = "all", version = "0", query, eventTitle = "", ansKey, payload, ttlSec = 1800 }) => {
    if (!payload?.answer) return
    const scopeId = String(eventId || "all")
    const verStr = String(version || "0")
    const profile = extractSemanticProfile(query, { eventTitle })
    if (!profile.concepts.length) return

    const idxKey = `${SEMANTIC_IDX_PREFIX}${scopeId}:v${verStr}`
    const queryHash = crypto.createHash("sha256").update(`${scopeId}:v${verStr}:${profile.clean}`).digest("hex").slice(0, 24)
    const entry = {
        id: queryHash,
        query: String(query || "").slice(0, 240),
        profile,
        ansKey: ansKey || `${SEMANTIC_ENTRY_PREFIX}${scopeId}:v${verStr}:${queryHash}`,
        payload
    }

    const existing = Array.isArray(l1SemanticIndex.get(idxKey)) ? l1SemanticIndex.get(idxKey) : []
    const nextList = [entry, ...existing.filter((x) => x.id !== entry.id)].slice(0, MAX_INDEX_ENTRIES_PER_SCOPE)
    setL1SemanticScope(idxKey, nextList)

    try {
        await ConnectRedis().catch(() => {})
        if (redisClient.isOpen) {
            // Store lightweight metadata (without duplicating large answer payload in index list)
            const redisList = nextList.map(({ id, query: qText, profile: prof, ansKey: ak }) => ({
                id,
                query: qText,
                profile: prof,
                ansKey: ak
            }))
            await Promise.all([
                redisClient.set(entry.ansKey, JSON.stringify(payload), { EX: ttlSec }),
                redisClient.set(idxKey, JSON.stringify(redisList), { EX: ttlSec })
            ])
        }
    } catch {
        // Best-effort persistence
    }

    // Best-effort background Qdrant vector index write if /api/embed is live
    const qd = getQdrantEnv()
    if (qd.configured && (process.env.PYTHON_AI_URL || "").trim()) {
        fetchQueryEmbedding(query).then(async (vector) => {
            if (!vector || !(await ensureQdrantSemanticCollection())) return
            const pointId = crypto.createHash("md5").update(entry.id).digest("hex")
            await fetch(`${qd.url}/collections/${SEMANTIC_QDRANT_COLLECTION}/points?wait=false`, {
                method: "PUT",
                headers: { "Content-Type": "application/json", "api-key": qd.apiKey },
                body: JSON.stringify({
                    points: [
                        {
                            id: pointId,
                            vector,
                            payload: {
                                event_id: scopeId,
                                cache_version: verStr,
                                query: entry.query,
                                cached_payload: payload,
                                created_at: new Date().toISOString()
                            }
                        }
                    ]
                }),
                signal: AbortSignal.timeout(2500)
            }).catch(() => {})
        }).catch(() => {})
    }
}

export const cleanupOutdatedQdrantSemanticVectors = async ({ eventId = "all", currentVersion }) => {
    if (currentVersion === undefined || currentVersion === null) return false
    const qd = getQdrantEnv()
    if (!qd.configured) return false
    try {
        const res = await fetch(`${qd.url}/collections/${SEMANTIC_QDRANT_COLLECTION}/points/delete?wait=false`, {
            method: "POST",
            headers: { "Content-Type": "application/json", "api-key": qd.apiKey },
            body: JSON.stringify({
                filter: {
                    must: [{ key: "event_id", match: { value: String(eventId || "all") } }],
                    must_not: [{ key: "cache_version", match: { value: String(currentVersion) } }]
                }
            }),
            signal: AbortSignal.timeout(3000)
        })
        return res.ok
    } catch {
        return false
    }
}

export const invalidateLocalSemanticCache = (eventId) => {
    for (const k of Array.from(l1SemanticIndex.keys())) {
        if (
            k.startsWith(`${SEMANTIC_IDX_PREFIX}all:`) ||
            (eventId && k.startsWith(`${SEMANTIC_IDX_PREFIX}${String(eventId)}:`))
        ) {
            l1SemanticIndex.delete(k)
        }
    }
}

export const getSemanticCacheStats = () => {
    let entries = 0
    for (const list of l1SemanticIndex.values()) {
        if (Array.isArray(list)) entries += list.length
    }
    const qd = getQdrantEnv()
    return {
        enabled: true,
        localEntries: entries,
        maxEntriesPerScope: MAX_INDEX_ENTRIES_PER_SCOPE,
        similarityThreshold: SEMANTIC_LOCAL_THRESHOLD,
        qdrantVectorCacheConfigured: Boolean(qd.configured && (process.env.PYTHON_AI_URL || "").trim())
    }
}
