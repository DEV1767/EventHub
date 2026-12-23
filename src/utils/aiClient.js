import fs from "fs"
import path from "path"
import redisClient from "../config/redis.js"
import { timed } from "./requestContext.js"

export const normalizeAiBaseUrl = (rawUrl) => {
    const cleaned = (rawUrl || "http://127.0.0.1:8001").trim().replace(/\/+$/, "")
    const spaceMatch = cleaned.match(/^https?:\/\/huggingface\.co\/spaces\/([^/]+)\/([^/]+)$/i)
    if (spaceMatch) {
        const slug = `${spaceMatch[1]}-${spaceMatch[2]}`.toLowerCase().replace(/[_.]/g, "-")
        return `https://${slug}.hf.space`
    }
    return cleaned
}

const AI_BASE_URL = normalizeAiBaseUrl(process.env.PYTHON_AI_URL)
const PYTHON_RAG_TIMEOUT_MS = 5000
const PYTHON_RAG_COOLDOWN_MS = 2 * 60 * 1000
const PYTHON_RAG_COOLDOWN_KEY = "ai:python:rag:cooldown"
let pythonRagCooldownUntil = 0

const getInternalHeaders = (extra = {}) => {
    const internalKey = process.env.INTERNAL_API_KEY
    if (!internalKey) {
        throw new Error("INTERNAL_API_KEY is not configured")
    }
    return {
        "X-Internal-Key": internalKey,
        ...extra
    }
}

export const uploadPdfToVectorStore = async (filePath, eventId, title = "", collegeName = "") => {
    const fileBuffer = await fs.promises.readFile(filePath)
    const fileName = path.basename(filePath)
    const blob = new Blob([fileBuffer], { type: "application/pdf" })

    const formData = new FormData()
    formData.append("file", blob, fileName)
    formData.append("event_id", String(eventId))
    formData.append("title", title || "")
    formData.append("college_name", collegeName || "")

    const response = await timed("gemini", () => fetch(`${AI_BASE_URL}/api/documents/upload-pdf`, {
        method: "POST",
        headers: getInternalHeaders(),
        body: formData,
        signal: AbortSignal.timeout(30000)
    }))

    if (!response.ok) {
        const errText = await response.text()
        throw new Error(`AI Vector Store Error: ${errText}`)
    }

    return await response.json()
}

export const syncEventToVectorStore = async (event) => {
    const response = await timed("gemini", () => fetch(`${AI_BASE_URL}/api/documents/sync-event`, {
        method: "POST",
        headers: getInternalHeaders({ "Content-Type": "application/json" }),
        body: JSON.stringify({
            event_id: String(event._id || event.id),
            event: event
        }),
        signal: AbortSignal.timeout(15000)
    }))

    if (!response.ok) {
        const errText = await response.text()
        throw new Error(`AI Sync Error: ${errText}`)
    }

    return await response.json()
}

export const askRag = async (eventId, query, history = []) => {
    if (Date.now() < pythonRagCooldownUntil) {
        throw new Error("Python RAG cooling down after recent failure; using fast Node RAG")
    }

    if (redisClient.isOpen) {
        const sharedCooldown = await redisClient.get(PYTHON_RAG_COOLDOWN_KEY).catch(() => null)
        if (sharedCooldown) {
            pythonRagCooldownUntil = Math.max(pythonRagCooldownUntil, Date.now() + 30000)
            throw new Error("Python RAG cooling down across cluster; using fast Node RAG")
        }
    }

    try {
        const body = {
            event_id: String(eventId),
            query: query
        }
        if (Array.isArray(history) && history.length > 0) {
            body.history = history
        }

        const response = await timed("gemini", () => fetch(`${AI_BASE_URL}/api/rag/chat`, {
            method: "POST",
            headers: getInternalHeaders({ "Content-Type": "application/json" }),
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(PYTHON_RAG_TIMEOUT_MS)
        }))

        if (!response.ok) {
            const errText = await response.text()
            throw new Error(`RAG Error (${response.status}): ${errText}`)
        }

        pythonRagCooldownUntil = 0
        return await response.json()
    } catch (err) {
        pythonRagCooldownUntil = Date.now() + PYTHON_RAG_COOLDOWN_MS
        if (redisClient.isOpen) {
            redisClient
                .set(PYTHON_RAG_COOLDOWN_KEY, "1", { EX: Math.ceil(PYTHON_RAG_COOLDOWN_MS / 1000) })
                .catch(() => {})
        }
        throw err
    }
}

export const askRagStream = async (eventId, query, history = [], { signal } = {}) => {
    if (Date.now() < pythonRagCooldownUntil) {
        throw new Error("Python RAG cooling down after recent failure; using fast Node RAG")
    }

    if (redisClient.isOpen) {
        const sharedCooldown = await redisClient.get(PYTHON_RAG_COOLDOWN_KEY).catch(() => null)
        if (sharedCooldown) {
            pythonRagCooldownUntil = Math.max(pythonRagCooldownUntil, Date.now() + 30000)
            throw new Error("Python RAG cooling down across cluster; using fast Node RAG")
        }
    }

    const body = {
        event_id: String(eventId),
        query
    }
    if (Array.isArray(history) && history.length > 0) {
        body.history = history
    }

    const timeoutSignal = AbortSignal.timeout(15000)
    const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal

    try {
        const response = await fetch(`${AI_BASE_URL}/api/rag/chat/stream`, {
            method: "POST",
            headers: getInternalHeaders({
                "Content-Type": "application/json",
                "Accept": "text/event-stream"
            }),
            body: JSON.stringify(body),
            signal: combinedSignal
        })

        if (!response.ok || !response.body) {
            const errText = await response.text().catch(() => "")
            throw new Error(`RAG Stream Error (${response.status}): ${errText}`)
        }

        pythonRagCooldownUntil = 0
        return response
    } catch (err) {
        if (err?.name !== "AbortError" || !signal?.aborted) {
            pythonRagCooldownUntil = Date.now() + PYTHON_RAG_COOLDOWN_MS
            if (redisClient.isOpen) {
                redisClient
                    .set(PYTHON_RAG_COOLDOWN_KEY, "1", { EX: Math.ceil(PYTHON_RAG_COOLDOWN_MS / 1000) })
                    .catch(() => {})
            }
        }
        throw err
    }
}

export const syncTextNoticeToVectorStore = async (eventId, text, title = "", docType = "notice") => {
    const response = await timed("gemini", () => fetch(`${AI_BASE_URL}/api/documents/sync-text`, {
        method: "POST",
        headers: getInternalHeaders({ "Content-Type": "application/json" }),
        body: JSON.stringify({
            event_id: String(eventId),
            text: text,
            title: title || "",
            doc_type: docType || "notice"
        }),
        signal: AbortSignal.timeout(15000)
    }))

    if (!response.ok) {
        const errText = await response.text()
        throw new Error(`AI Text Sync Error: ${errText}`)
    }

    return await response.json()
}

export const fetchEventKnowledgeList = async (eventId) => {
    const response = await timed("gemini", () => fetch(`${AI_BASE_URL}/api/documents/list/${eventId}`, {
        method: "GET",
        headers: getInternalHeaders(),
        signal: AbortSignal.timeout(8000)
    }))

    if (!response.ok) {
        return { success: false, documents: [], notices: [] }
    }

    return await response.json()
}

export const askOperationsAgent = async (eventId, query, threadId = "default_session", userContext = {}) => {
    const response = await timed("gemini", () => fetch(`${AI_BASE_URL}/api/agent/query`, {
        method: "POST",
        headers: getInternalHeaders({ "Content-Type": "application/json" }),
        body: JSON.stringify({
            event_id: String(eventId),
            query: query,
            thread_id: threadId,
            user_role: userContext.role || "coordinator",
            user_id: userContext.userId ? String(userContext.userId) : ""
        }),
        signal: AbortSignal.timeout(25000)
    }))

    if (!response.ok) {
        const errText = await response.text()
        throw new Error(`Agent Error: ${errText}`)
    }

    return await response.json()
}

export const analyzeBillCorrectness = async ({
    billUrl = "",
    filePath = "",
    fileBuffer = null,
    fileName = "bill.pdf",
    mimeType = "",
    eventId = "",
    expenseId = "",
    requestedAmount = undefined
} = {}) => {
    const formData = new FormData()
    if (fileBuffer && fileBuffer.length > 0) {
        const cleanName = path.basename(fileName || "bill.pdf")
        const mime = mimeType || (cleanName.toLowerCase().endsWith(".pdf") ? "application/pdf" : "application/octet-stream")
        formData.append("file", new Blob([fileBuffer], { type: mime }), cleanName)
    } else if (filePath) {
        const buffer = await fs.promises.readFile(filePath)
        const name = path.basename(filePath)
        const mime = name.toLowerCase().endsWith(".pdf") ? "application/pdf" : "application/octet-stream"
        formData.append("file", new Blob([buffer], { type: mime }), name)
    } else if (billUrl) {
        formData.append("bill_url", String(billUrl))
    } else {
        throw new Error("Either billUrl, fileBuffer, or filePath is required for bill correctness OCR")
    }

    if (eventId) formData.append("event_id", String(eventId))
    if (expenseId) formData.append("expense_id", String(expenseId))
    if (requestedAmount !== undefined && requestedAmount !== null) {
        formData.append("requested_amount", String(requestedAmount))
    }

    const response = await timed("ocr", () => fetch(`${AI_BASE_URL}/api/ocr/bill-correctness`, {
        method: "POST",
        headers: getInternalHeaders(),
        body: formData,
        signal: AbortSignal.timeout(45000)
    }))

    if (!response.ok) {
        const errText = await response.text()
        throw new Error(`Bill Correctness OCR Error (${response.status}): ${errText}`)
    }

    return await response.json()
}
