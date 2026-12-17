const toTimestampMs = (row) => {
    const raw = row?.createdAt || row?.uploadedAt || 0
    const ms = new Date(raw).getTime()
    return Number.isFinite(ms) ? ms : 0
}

const getNoticeRichnessScore = (row) => {
    let score = 0
    if (row?.authorId) score += 4
    if (row?.authorName) score += 2
    if (row?.priority) score += 2
    if (row?.syncedToRag) score += 1
    return score
}

const getDocumentRichnessScore = (row) => {
    let score = 0
    if (row?.uploadedBy) score += 4
    if (row?.uploaderName) score += 2
    if (Array.isArray(row?.chunks) && row.chunks.length > 0) score += 2
    return score
}

function dedupeByKey(rows, keyFn, scoreFn) {
    if (!Array.isArray(rows) || rows.length === 0) return []
    const byKey = new Map()

    for (const row of rows) {
        if (!row) continue
        const key = keyFn(row)
        const existing = byKey.get(key)
        if (!existing) {
            byKey.set(key, row)
            continue
        }
        const existingScore = scoreFn(existing)
        const candidateScore = scoreFn(row)
        if (
            candidateScore > existingScore ||
            (candidateScore === existingScore && toTimestampMs(row) > toTimestampMs(existing))
        ) {
            byKey.set(key, row)
        }
    }

    return Array.from(byKey.values()).sort((a, b) => toTimestampMs(b) - toTimestampMs(a))
}

export function dedupeKnowledgeNotices(rows) {
    return dedupeByKey(
        rows,
        (row) => {
            const ev = String(row?.eventId || "").trim()
            const title = String(row?.title || "").trim().toLowerCase()
            const text = String(row?.text || "").trim().toLowerCase()
            return `${ev}::${title}::${text}`
        },
        getNoticeRichnessScore
    )
}

export function dedupeKnowledgeDocuments(rows) {
    return dedupeByKey(
        rows,
        (row) => {
            const ev = String(row?.eventId || "").trim()
            const filename = String(row?.filename || "").trim().toLowerCase()
            const title = String(row?.title || "").trim().toLowerCase()
            return `${ev}::${filename}::${title}`
        },
        getDocumentRichnessScore
    )
}
