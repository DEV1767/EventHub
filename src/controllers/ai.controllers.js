import fs from "fs"
import crypto from "crypto"
import mongoose from "mongoose"
import { ApiError, ApiResponse } from "../utils/apiHandler.js"
import asyncHandler from "../utils/asyncHandler.js"
import Event from "../models/event.models.js"
import Coordinator from "../models/coordinator.models.js"
import User from "../models/user.models.js"
import { askRag, askRagStream, askOperationsAgent, uploadPdfToVectorStore, syncTextNoticeToVectorStore, fetchEventKnowledgeList } from "../utils/aiClient.js"
import { executeOperationsAgentQuery } from "../services/aiOperationsAgent.js"
import {
    appendRagThreadTurn,
    buildRagFollowUpSuggestions,
    checkRagInfrastructureHealth,
    computeEventCacheTtlSec,
    generateNodeRagAnswer,
    getCachedRagAnswer,
    getCachedRagAnswerWithMeta,
    getRagThreadHistory,
    guardRagInput,
    invalidateEventRagCache,
    isFollowUpQuery,
    recordRagObservabilityEvent,
    resolveContextualCacheQuery,
    resolveConversationalSmallTalk,
    runWithRagCoalescing,
    sanitizeRagThreadId,
    setCachedRagAnswer
} from "../services/nodeRagService.js"
import { createLangSmithTrace } from "../utils/langsmith.js"
import { extractPdfTextChunks } from "../utils/pdfTextExtractor.js"
import { dedupeKnowledgeDocuments, dedupeKnowledgeNotices } from "../utils/knowledgeDedupe.js"
import { checkAndConsumeLlmRpmSlot, estimateTokenCount, recordAiQuery } from "../services/aiTelemetry.service.js"
import logger from "../utils/logger.js"

const formatUtcTimestampToIst = (datePart, timePart, offsetPart) => {
    try {
        let iso = `${datePart}T${timePart}`
        if (offsetPart) {
            iso += offsetPart
        } else {
            iso += "Z"
        }
        const dt = new Date(iso)
        if (Number.isNaN(dt.getTime())) return `${datePart} ${timePart}`
        return dt.toLocaleString("en-IN", {
            timeZone: "Asia/Kolkata",
            weekday: "short",
            day: "numeric",
            month: "short",
            year: "numeric",
            hour: "2-digit",
            minute: "2-digit",
            hour12: true
        }) + " IST"
    } catch {
        return `${datePart} ${timePart}`
    }
}

export const normalizeAiResponseDates = (text) => {
    if (!text || typeof text !== "string") return text
    return text.replace(
        /(?<!\d)(\d{4})[-\u2010-\u2014](\d{2})[-\u2010-\u2014](\d{2})[T\s\u00A0\u202F]?(\d{2}:\d{2}:\d{2})(?:\.\d+)?(Z|[+-]\d{2}:?\d{2})?/g,
        (_match, y, m, d, t, off) => formatUtcTimestampToIst(`${y}-${m}-${d}`, t, off)
    )
}

// Safe event resolver: Handles ObjectIds, event slugs/titles, or defaults gracefully without throwing CastError
export const findEventSafely = async (eventId, { publicOnly = false } = {}) => {
    if (!eventId || typeof eventId !== "string" || !mongoose.isValidObjectId(eventId)) {
        return null
    }
    const ev = await Event.findById(eventId)
    if (!ev || ev.status === "Deleted") return null
    if (publicOnly && (ev.status === "Draft" || ev.isPublished !== true || ev.isArchived === true)) {
        return null
    }
    return ev
}

const signAnonRagSid = (sid) =>
    crypto
        .createHmac("sha256", process.env.ACCESS_TOKEN_SECRET || "eventhub-rag-anon-fallback")
        .update(`rag_anon:${sid}`)
        .digest("hex")
        .slice(0, 24)

const resolveOrIssueAnonRagSession = (req, res) => {
    const raw = String(req.cookies?.eh_rag_sid || req.header?.("x-rag-anon-token") || "").trim()
    const match = raw.match(/^([a-f0-9]{24})\.([a-f0-9]{24})$/)
    if (match) {
        const [, sid, sig] = match
        const expected = signAnonRagSid(sid)
        const a = Buffer.from(sig, "utf8")
        const b = Buffer.from(expected, "utf8")
        if (a.length === b.length && crypto.timingSafeEqual(a, b)) {
            return sid
        }
    }
    const newSid = crypto.randomBytes(12).toString("hex")
    const signed = `${newSid}.${signAnonRagSid(newSid)}`
    const isHttps = req.secure || req.headers?.["x-forwarded-proto"] === "https"
    res.cookie?.("eh_rag_sid", signed, {
        httpOnly: true,
        secure: Boolean(isHttps),
        sameSite: isHttps ? "none" : "lax",
        maxAge: 24 * 60 * 60 * 1000
    })
    res.setHeader?.("X-RAG-Anon-Token", signed)
    return newSid
}

const buildAiDisabledError = async (event) => {
    let organizerName = ""
    if (event?.createdBy) {
        try {
            const creator = await User.findById(event.createdBy).select("name").lean()
            organizerName = String(creator?.name || "").trim()
        } catch {
            organizerName = ""
        }
    }
    const actor = organizerName || "The event organiser"
    const title = event?.title ? `"${event.title}"` : "this event"
    return new ApiError(
        403,
        `${actor} has not currently allowed me to share any details about ${title}.`
    )
}

// Strict default-deny permission checker for event AI operations
export const checkEventPermission = async (event, user) => {
    if (!event || !user || !user._id) return false
    if (user.role === "admin") return true

    if (event.createdBy && event.createdBy.toString() === user._id.toString()) {
        return true
    }

    if (mongoose.isValidObjectId(event._id) && mongoose.isValidObjectId(user._id)) {
        try {
            const hasAcceptedCoord = await Coordinator.exists({
                eventId: event._id,
                userId: user._id,
                invitationStatus: "accepted"
            })
            if (hasAcceptedCoord) return true
        } catch {
            return false
        }
    }

    return false
}

export const buildEventKnowledgeAnswer = (event, query) => {
    const q = (query || "").toLowerCase()
    const title = event.title || "Campus Event"
    const venue = event.venue || "Main Campus Auditorium"
    const gate = event.gate || "Gate 1 (Main Entrance)"
    const dept = event.department || "Campus Wide"
    const collegeLabel = event.collegename ? event.collegename.toUpperCase() : "the host campus"
    const cat = event.category || "General Event"
    const desc = event.description || `An official campus event at ${collegeLabel}.`

    const startStr = event.startDate ? new Date(event.startDate).toLocaleDateString("en-IN", { weekday: 'short', year: 'numeric', month: 'short', day: 'numeric' }) : "To be announced"
    const endStr = event.endDate ? new Date(event.endDate).toLocaleDateString("en-IN", { weekday: 'short', year: 'numeric', month: 'short', day: 'numeric' }) : "To be announced"
    const regEndStr = event.registrationEndDate ? new Date(event.registrationEndDate).toLocaleDateString("en-IN", { month: 'short', day: 'numeric' }) : null

    const feeStr = event.registrationFee && event.registrationFee > 0 ? `₹${event.registrationFee} per team/attendee` : "Free Participation"
    const teamStr = event.participationType === "Team"
        ? `Team Participation (Min: ${event.teamSize?.min || 1}, Max: ${event.teamSize?.max || 4} members)`
        : "Individual Solo Participation"

    // 1. Dates / Timings / Schedule
    if (q.includes("date") || q.includes("time") || q.includes("timing") || q.includes("when") || q.includes("schedule")) {
        let scheduleAns = `### 📅 **Schedule & Timing for "${title}"**\n\n`
        scheduleAns += `• **Event Dates:** ${startStr} – ${endStr}\n`
        if (regEndStr) {
            scheduleAns += `• **Registration Deadline:** ${regEndStr}\n`
        }
        scheduleAns += `• **Reporting Time:** Please arrive at **${venue}** at least 15 minutes before the opening ceremony.\n`
        scheduleAns += `• **Gate Check-in:** Entry via **${gate}** with your digital Hall Pass QR code.\n`
        if (event.foodPassEnabled) {
            scheduleAns += `• **Food Pass Timings:** Breakfast: 8:00 AM | Lunch: 12:00 PM | Dinner: 8:00 PM (Requires confirmed pass QR).\n`
        }
        return scheduleAns
    }

    // 2. Venue / Location / Gate
    if (q.includes("venue") || q.includes("location") || q.includes("where") || q.includes("gate") || q.includes("hall") || q.includes("room")) {
        return `### 📍 **Venue & Location Details: "${title}"**\n\n` +
            `• **Location:** ${venue}\n` +
            `• **Designated Entry Gate:** ${gate}\n` +
            `• **Department:** ${dept}\n\n` +
            `*Tip: Display your EventHub 3D Lanyard Pass at the gate checkpoint to get expedited check-in.*`
    }

    // 3. Rules / Eligibility / Guidelines / Requirements
    if (q.includes("rule") || q.includes("guideline") || q.includes("requirement") || q.includes("prerequisite") || q.includes("laptop") || q.includes("eligib")) {
        let rulesAns = `### 📜 **Rules & Participation Guidelines: "${title}"**\n\n`
        rulesAns += `• **Participation Mode:** ${teamStr}\n`
        rulesAns += `• **College ID Card:** Mandatory for all team members at the physical checkpoint.\n`
        if (event.submissionSettings?.isRequired) {
            rulesAns += `• **Project Presentation:** PPT or Google Drive link submission required (${event.submissionSettings.maxSizeMB || 15}MB limit).\n`
        }
        if (event.rules && Array.isArray(event.rules) && event.rules.length > 0) {
            rulesAns += `\n**Official Rules:**\n`
            event.rules.forEach((r, idx) => {
                rulesAns += `${idx + 1}. ${r}\n`
            })
        } else {
            rulesAns += `• **Academic Integrity:** Standard inter-college hackathon / competition code of conduct applies. Bring your own laptops and chargers.\n`
        }
        return rulesAns
    }

    // 4. Registration Fees / Payment / Prizes
    if (q.includes("fee") || q.includes("cost") || q.includes("payment") || q.includes("prize") || q.includes("reward") || q.includes("cash") || q.includes("upi")) {
        let feeAns = `### 💰 **Registration Fee & Prizes: "${title}"**\n\n`
        feeAns += `• **Registration Fee:** ${feeStr}\n`
        if (event.prizes && event.prizes.length > 0) {
            feeAns += `• **Prizes:** ${Array.isArray(event.prizes) ? event.prizes.join(', ') : event.prizes}\n`
        } else {
            feeAns += `• **Accreditation:** Official participation certificates and excellence badges awarded.\n`
        }
        feeAns += `• **Payment Verification:** Instant QR Admit Pass generated immediately upon registration.`
        return feeAns
    }

    // 5. Food Pass
    if (q.includes("food") || q.includes("lunch") || q.includes("breakfast") || q.includes("dinner") || q.includes("meal")) {
        if (event.foodPassEnabled) {
            return `### 🍱 **Food Pass Service: "${title}"**\n\n` +
                `Food passes are active for confirmed registered attendees:\n` +
                `• 🍳 **Breakfast:** 8:00 AM – 9:30 AM\n` +
                `• 🍛 **Lunch:** 12:00 PM – 2:00 PM\n` +
                `• 🍲 **Dinner:** 8:00 PM – 9:30 PM\n\n` +
                `Present your Hall Pass QR code at the dining hall entrance to claim your pass.`
        } else {
            return `### 🍱 **Food Pass: "${title}"**\n\nFood passes are not enabled for this event. Cafeteria and campus canteen facilities are available near the main block.`
        }
    }

    // 6. Presentation / PPT / Drive Submission
    if (q.includes("ppt") || q.includes("drive") || q.includes("presentation") || q.includes("template") || q.includes("submission")) {
        let pptAns = `### 📊 **Presentation & PPT Guidelines: "${title}"**\n\n`
        if (event.submissionSettings?.isRequired) {
            pptAns += `• **Submission Status:** Project presentation is mandatory.\n`
            pptAns += `• **Supported Formats:** Upload PPT/PDF (Up to ${event.submissionSettings.maxSizeMB || 15}MB) or share a viewable Google Drive link.\n`
        } else {
            pptAns += `• **Submission Status:** Project presentation submission is optional or can be brought on event day.\n`
        }
        if (event.demoPptUrl) {
            pptAns += `• **Demo Template:** [Download Official PPT Template](${event.demoPptUrl})\n`
        }
        return pptAns
    }

    // 7. General Comprehensive Overview (e.g. "Can you tell me about AI AVLOKAN ?")
    let fullAns = `### 🚀 **${title}**\n`
    fullAns += `*${dept} • ${cat}*\n\n`
    fullAns += `${desc}\n\n`
    fullAns += `---\n\n`
    fullAns += `• 📅 **Schedule:** ${startStr} – ${endStr}\n`
    fullAns += `• 📍 **Venue:** ${venue} (${gate})\n`
    fullAns += `• 👥 **Participation:** ${teamStr}\n`
    fullAns += `• 💰 **Fee:** ${feeStr}\n`
    if (event.foodPassEnabled) {
        fullAns += `• 🍱 **Food Pass:** Enabled (Breakfast 8:00 AM, Lunch 12:00 PM, Dinner 8:00 PM)\n`
    }
    if (event.submissionSettings?.isRequired) {
        fullAns += `• 📊 **Presentation:** PPT upload or Google Drive link required.\n`
    }
    fullAns += `• 🛡️ **Pass Verification:** Instant scannable QR Hall Pass provided upon registration.\n\n`
    fullAns += `You can register directly from the event card or ask me any question about schedules, venue, or rules!`
    return fullAns
}

export const handleRagChat = asyncHandler(async (req, res) => {
    const t0 = Date.now()
    const { eventId, query } = req.body
    if (!query) {
        throw new ApiError(400, "Query is required")
    }

    const cleanQuery = String(query).trim()
    const threadId = sanitizeRagThreadId(req.body?.threadId)
    const cacheScopeId = eventId && eventId !== "all" ? String(eventId) : "all"
    const actorUserId = req.optionalUser?._id || req.user?._id || ""
    const actorRole = req.optionalUser?.role || req.user?.role || "anonymous"
    const anonSessionId = actorUserId ? "" : resolveOrIssueAnonRagSession(req, res)
    const requestId = req.requestId || ""
    const saveThreadTurn = (answerText) => {
        if (threadId && answerText) {
            appendRagThreadTurn({
                threadId,
                eventId: cacheScopeId,
                userId: actorUserId,
                anonSessionId,
                userQuery: cleanQuery,
                assistantAnswer: answerText
            }).catch(() => {})
        }
    }

    const guard = guardRagInput(cleanQuery)
    if (!guard.safe) {
        recordAiQuery({
            kind: "rag",
            source: "guardrail",
            eventId: String(eventId || ""),
            userId: actorUserId,
            userRole: actorRole,
            query: cleanQuery,
            answer: guard.message,
            llmCalled: false,
            provider: "guardrail",
            latencyMs: Date.now() - t0,
            status: "blocked",
            requestId
        }).catch(() => {})
        return res.status(200).json(
            new ApiResponse(
                200,
                {
                    answer: guard.message,
                    source: "EventHub Security Guardrail",
                    followUpSuggestions: buildRagFollowUpSuggestions({
                        query: cleanQuery,
                        answer: guard.message,
                        source: "guardrail"
                    })
                },
                "Query blocked by safety guardrail"
            )
        )
    }

    const logRag = ({ eventObj = null, answer = "", telemetry = {}, status = "success", source = "node-rag" }) => {
        recordAiQuery({
            kind: "rag",
            source: telemetry.source || source,
            eventId: String(eventObj?._id || eventId || ""),
            eventTitle: eventObj?.title || (eventId === "all" ? "All Active Events" : ""),
            userId: actorUserId,
            userRole: actorRole,
            query: cleanQuery,
            answer,
            llmCalled: Boolean(telemetry.llmCalled),
            provider: telemetry.provider || (telemetry.llmCalled ? "groq" : "deterministic"),
            model: telemetry.model || "",
            promptTokens: telemetry.promptTokens || 0,
            completionTokens: telemetry.completionTokens || 0,
            totalTokens: telemetry.totalTokens || 0,
            estimatedTokens: Boolean(telemetry.estimatedTokens),
            latencyMs: Date.now() - t0,
            status: telemetry.status || status,
            errorMessage: telemetry.errorMessage || "",
            requestId
        }).catch(() => {})
    }

    if (resolveConversationalSmallTalk(cleanQuery)) {
        const scopedEventForSmallTalk =
            eventId && eventId !== "all" ? await findEventSafely(eventId) : null
        if (eventId && eventId !== "all" && !scopedEventForSmallTalk) {
            throw new ApiError(404, "Event not found")
        }
        if (scopedEventForSmallTalk && scopedEventForSmallTalk.isAiChatEnabled === false) {
            logger.warn("RAG_BLOCKED", `Chat attempt rejected: AI Assistant is disabled for event '${scopedEventForSmallTalk.title}' [${eventId}]`)
            throw await buildAiDisabledError(scopedEventForSmallTalk)
        }

        const smallTalkAnswer = resolveConversationalSmallTalk(
            cleanQuery,
            scopedEventForSmallTalk?.title || ""
        )
        saveThreadTurn(smallTalkAnswer)
        logRag({
            eventObj: scopedEventForSmallTalk,
            answer: smallTalkAnswer,
            telemetry: {
                llmCalled: false,
                status: "success",
                source: "smalltalk",
                provider: "deterministic",
                model: "",
                promptTokens: 0,
                completionTokens: 0,
                totalTokens: 0
            }
        })
        return res.status(200).json(
            new ApiResponse(
                200,
                {
                    answer: smallTalkAnswer,
                    source: "EventHub Assistant",
                    followUpSuggestions: buildRagFollowUpSuggestions({
                        query: cleanQuery,
                        answer: smallTalkAnswer,
                        event: scopedEventForSmallTalk,
                        source: "smalltalk"
                    }),
                    ...(scopedEventForSmallTalk
                        ? {
                            event: {
                                id: scopedEventForSmallTalk._id,
                                title: scopedEventForSmallTalk.title,
                                venue: scopedEventForSmallTalk.venue,
                                startDate: scopedEventForSmallTalk.startDate,
                                endDate: scopedEventForSmallTalk.endDate
                            }
                        }
                        : {})
                },
                "Response generated successfully"
            )
        )
    }

    // Enforce event existence, visibility, and isAiChatEnabled BEFORE any cache lookup
    const scopedEvent =
        eventId && eventId !== "all" ? await findEventSafely(eventId) : null
    if (eventId && eventId !== "all" && !scopedEvent) {
        throw new ApiError(404, "Event not found")
    }
    if (scopedEvent && (scopedEvent.status === "Draft" || scopedEvent.isPublished !== true || scopedEvent.isArchived === true)) {
        const actor = req.optionalUser || req.user || null
        const canAccessPrivate = actor && (await checkEventPermission(scopedEvent, actor))
        if (!canAccessPrivate) {
            throw new ApiError(404, "Event not found")
        }
    }
    if (scopedEvent && scopedEvent.isAiChatEnabled === false) {
        logger.warn("RAG_BLOCKED", `Chat attempt rejected: AI Assistant is disabled for event '${scopedEvent.title}' [${eventId}]`)
        throw await buildAiDisabledError(scopedEvent)
    }

    const threadHistory = threadId
        ? await getRagThreadHistory({ threadId, eventId: cacheScopeId, userId: actorUserId, anonSessionId })
        : []
    const useFollowUpContext =
        threadHistory.length > 0 && isFollowUpQuery(cleanQuery, { isGlobalScope: cacheScopeId === "all" })
    const activeHistory = useFollowUpContext ? threadHistory : []

    let globalActiveEvents = []
    if (!scopedEvent && threadHistory.length > 0) {
        globalActiveEvents = await Event.find({ isPublished: true, isArchived: { $ne: true } })
            .select("_id title")
            .lean()
            .catch(() => [])
    }

    const contextualResolution = resolveContextualCacheQuery({
        query: cleanQuery,
        threadHistory,
        scopedEvent,
        activeEvents: globalActiveEvents
    })
    const canUseCache = Boolean(contextualResolution.isResolved && contextualResolution.cacheQuery)
    const resolvedCacheScopeId = contextualResolution.resolvedEventId || cacheScopeId
    const resolvedCacheTitle = contextualResolution.resolvedEventTitle || scopedEvent?.title || ""

    const cacheHitRes = canUseCache
        ? await getCachedRagAnswerWithMeta({
              eventId: resolvedCacheScopeId,
              query: contextualResolution.cacheQuery,
              eventTitle: resolvedCacheTitle
          })
        : null
    const cachedRag = cacheHitRes?.payload || null
    const cacheSourceTag =
        cacheHitRes?.tier === "l1"
            ? "l1-cache"
            : cacheHitRes?.tier === "semantic"
              ? "semantic-cache"
              : "redis-cache"
    if (cachedRag?.answer) {
        const normalizedCachedAnswer = normalizeAiResponseDates(cachedRag.answer)
        saveThreadTurn(normalizedCachedAnswer)
        logRag({
            eventObj: cachedRag.event ? { _id: cachedRag.event.id, title: cachedRag.event.title } : null,
            answer: normalizedCachedAnswer,
            source: cacheSourceTag,
            telemetry: {
                llmCalled: false,
                status: "success",
                source: cacheSourceTag,
                provider: "cache",
                model: cachedRag.model || "",
                promptTokens: 0,
                completionTokens: 0,
                totalTokens: 0
            }
        })
        return res.status(200).json(
            new ApiResponse(
                200,
                {
                    ...cachedRag,
                    answer: normalizedCachedAnswer,
                    cached: true,
                    cacheTier: cacheHitRes?.tier || "redis",
                    ...(cacheHitRes?.similarity ? { cacheSimilarity: cacheHitRes.similarity } : {}),
                    ...(cacheHitRes?.semanticBackend ? { semanticBackend: cacheHitRes.semanticBackend } : {}),
                    followUpSuggestions:
                        cachedRag.followUpSuggestions ||
                        buildRagFollowUpSuggestions({
                            query: cleanQuery,
                            answer: normalizedCachedAnswer,
                            event: cachedRag.event || null,
                            source: cacheSourceTag
                        }),
                    source: cachedRag.source ? `${cachedRag.source} (Cached)` : "EventHub AI Cache"
                },
                "Response served from cache"
            )
        )
    }

    const { shared, result: outcome } = await runWithRagCoalescing(
        { eventId: resolvedCacheScopeId, query: contextualResolution.cacheQuery, enabled: canUseCache },
        async () => {
            recordRagObservabilityEvent("miss")
            const rpmCheck = await checkAndConsumeLlmRpmSlot()
            if (!rpmCheck.allowed) {
                recordRagObservabilityEvent("429")
                return { _rpmLimited: true, rpmCheck }
            }

            const trafficNotice = rpmCheck.nearLimit
                ? {
                    level: "high",
                    rpmUsed: rpmCheck.used,
                    rpmLimit: rpmCheck.limit,
                    message: `High chatbot traffic (${rpmCheck.used}/${rpmCheck.limit} req/min). Requests may temporarily pause above ${rpmCheck.limit}/min.`
                }
                : null

            if (!eventId || eventId === "all") {
                const activeEvents = await Event.find({
                    status: { $nin: ["Deleted", "Draft"] },
                    isPublished: true,
                    isArchived: { $ne: true },
                    isAiChatEnabled: { $ne: false }
                })
                    .sort({ startDate: 1 })
                    .limit(10)
                    .lean()

                if (!activeEvents.length) {
                    throw new ApiError(404, "No active events available")
                }

                const primaryEvent = activeEvents[0]
                const scopedEvent = activeEvents.length === 1 ? primaryEvent : null
                try {
                    const nodeRagResult = await generateNodeRagAnswer({
                        event: scopedEvent,
                        eventsList: activeEvents,
                        query: cleanQuery,
                        db: mongoose.connection?.db,
                        history: activeHistory
                    })
                    if (nodeRagResult) {
                        const { _telemetry, ...clientPayload } = nodeRagResult
                        clientPayload.answer = normalizeAiResponseDates(clientPayload.answer || "")
                        if (canUseCache) {
                            await setCachedRagAnswer({
                                eventId: resolvedCacheScopeId,
                                query: contextualResolution.cacheQuery,
                                eventTitle: resolvedCacheTitle,
                                payload: { ...clientPayload, model: _telemetry?.model || "" },
                                ttlSec: 600
                            }).catch(() => {})
                        }
                        return {
                            rpmCheck,
                            trafficNotice,
                            eventObj: scopedEvent,
                            clientPayload,
                            telemetry: _telemetry || { llmCalled: true, source: "node-rag", provider: "groq" },
                            sourceTag: "node-rag",
                            responseMessage: "Response generated successfully"
                        }
                    }
                } catch (nodeErr) {
                    logger.warn("RAG_NODE_FALLBACK", `Node Groq RAG error (${nodeErr.message}); returning deterministic answer`)
                }

                const answer = buildEventKnowledgeAnswer(primaryEvent, cleanQuery)
                const fallbackPayload = {
                    answer,
                    source: "Campus Event Knowledge Base",
                    event: {
                        id: primaryEvent._id,
                        title: primaryEvent.title,
                        venue: primaryEvent.venue,
                        startDate: primaryEvent.startDate,
                        endDate: primaryEvent.endDate
                    }
                }
                return {
                    rpmCheck,
                    trafficNotice: null,
                    eventObj: primaryEvent,
                    clientPayload: fallbackPayload,
                    telemetry: { llmCalled: false, status: "fallback", source: "fallback-kb", provider: "deterministic" },
                    statusOverride: "fallback",
                    sourceTag: "fallback-kb",
                    responseMessage: "Response generated from campus event records"
                }
            }

            const event = scopedEvent

            logger.ai("RAG_QUERY_INCOMING", `Event: '${event.title}' [${eventId}] | Query: "${cleanQuery}"`)

            if (process.env.PYTHON_AI_URL) {
                try {
                    const result = await askRag(eventId, cleanQuery, activeHistory)
                    if (result?.answer) {
                        result.answer = normalizeAiResponseDates(result.answer)
                    }
                    const pyUsage = result?.usage || {}
                    const pTok = Number(pyUsage.prompt_tokens || 0) || estimateTokenCount(cleanQuery)
                    const cTok = Number(pyUsage.completion_tokens || 0) || estimateTokenCount(result?.answer || "")
                    const activePyModel = result?.model || process.env.GROQ_RAG_MODEL || "openai/gpt-oss-20b"
                    if (canUseCache) {
                        await setCachedRagAnswer({
                            eventId: String(event._id || eventId),
                            query: contextualResolution.cacheQuery,
                            eventTitle: event.title || resolvedCacheTitle,
                            payload: { ...result, model: activePyModel },
                            ttlSec: computeEventCacheTtlSec(event)
                        }).catch(() => {})
                    }
                    logger.ai("RAG_QUERY_ANSWERED", `Answer generated from Python RAG microservice for query: "${cleanQuery}"`)
                    return {
                        rpmCheck,
                        trafficNotice,
                        eventObj: event,
                        clientPayload: { ...result },
                        telemetry: {
                            llmCalled: true,
                            source: "python-rag",
                            provider: "python-ai",
                            model: activePyModel,
                            promptTokens: pTok,
                            completionTokens: cTok,
                            totalTokens: Number(pyUsage.total_tokens || 0) || pTok + cTok,
                            estimatedTokens: !pyUsage.total_tokens
                        },
                        sourceTag: "python-rag",
                        responseMessage: "Response generated successfully"
                    }
                } catch (err) {
                    logger.warn("RAG_FALLBACK", `Python RAG unavailable (${err.message}); switching to Node RAG engine`)
                }
            }

            try {
                const nodeRagResult = await generateNodeRagAnswer({
                    event,
                    query: cleanQuery,
                    db: mongoose.connection?.db,
                    history: activeHistory
                })
                if (nodeRagResult) {
                    const { _telemetry, ...clientPayload } = nodeRagResult
                    clientPayload.answer = normalizeAiResponseDates(clientPayload.answer || "")
                    if (canUseCache) {
                        await setCachedRagAnswer({
                            eventId: String(event._id || eventId),
                            query: contextualResolution.cacheQuery,
                            eventTitle: event.title || resolvedCacheTitle,
                            payload: { ...clientPayload, model: _telemetry?.model || "" },
                            ttlSec: computeEventCacheTtlSec(event)
                        }).catch(() => {})
                    }
                    logger.ai("RAG_NODE_ANSWERED", `Answer generated via Node RAG engine for query: "${cleanQuery}"`)
                    return {
                        rpmCheck,
                        trafficNotice,
                        eventObj: event,
                        clientPayload,
                        telemetry: _telemetry || { llmCalled: true, source: "node-rag", provider: "groq" },
                        sourceTag: "node-rag",
                        responseMessage: "Response generated successfully"
                    }
                }
            } catch (nodeErr) {
                logger.warn("RAG_NODE_FALLBACK", `Node Groq RAG error (${nodeErr.message}); returning deterministic answer`)
            }

            const answer = buildEventKnowledgeAnswer(event, cleanQuery)
            return {
                rpmCheck,
                trafficNotice: null,
                eventObj: event,
                clientPayload: {
                    answer,
                    source: "Campus Event Knowledge Base",
                    event: {
                        id: event._id,
                        title: event.title,
                        venue: event.venue,
                        startDate: event.startDate,
                        endDate: event.endDate
                    }
                },
                telemetry: { llmCalled: false, status: "fallback", source: "fallback-kb", provider: "deterministic" },
                statusOverride: "fallback",
                sourceTag: "fallback-kb",
                responseMessage: "Response generated from campus event records"
            }
        }
    )

    if (outcome?.rpmCheck) {
        res.setHeader("X-AI-RPM-Used", String(outcome.rpmCheck.used))
        res.setHeader("X-AI-RPM-Limit", String(outcome.rpmCheck.limit))
    }

    if (outcome?._rpmLimited) {
        const { rpmCheck } = outcome
        const limitMsg = "We're facing high traffic right now. Please wait a few minutes and try again."
        logRag({
            answer: limitMsg,
            status: "blocked",
            source: "rpm-guard",
            telemetry: { llmCalled: false, provider: "rpm-guard", errorMessage: `RPM limit reached (${rpmCheck.used}/${rpmCheck.limit})` }
        })
        res.setHeader("Retry-After", String(rpmCheck.retryAfterSec))
        res.locals.errorMessage = limitMsg
        return res.status(429).json({
            success: false,
            statusCode: 429,
            code: "AI_RPM_LIMIT",
            requestId: requestId || res.locals.requestId || null,
            retryAfterSec: rpmCheck.retryAfterSec,
            rpmUsed: rpmCheck.used,
            rpmLimit: rpmCheck.limit,
            message: limitMsg
        })
    }

    if (!shared && outcome?.telemetry?.llmCalled) {
        recordRagObservabilityEvent("llm")
    }

    const finalPayload = { ...outcome.clientPayload }
    saveThreadTurn(finalPayload.answer)
    if (shared) {
        finalPayload.cached = true
        finalPayload.source = finalPayload.source
            ? `${finalPayload.source} (Cached)`
            : "EventHub AI Cache"
    }
    if (outcome.trafficNotice) {
        finalPayload.trafficNotice = outcome.trafficNotice
    }
    finalPayload.followUpSuggestions = buildRagFollowUpSuggestions({
        query: cleanQuery,
        answer: finalPayload.answer || "",
        event: outcome.eventObj || null,
        source: shared ? "single-flight-cache" : outcome.sourceTag
    })

    logRag({
        eventObj: outcome.eventObj || null,
        answer: finalPayload.answer || "",
        status: outcome.statusOverride || "success",
        source: shared ? "single-flight-cache" : outcome.sourceTag,
        telemetry: shared
            ? {
                llmCalled: false,
                status: outcome.statusOverride || "success",
                source: "single-flight-cache",
                provider: "cache",
                model: outcome.telemetry?.model || "",
                promptTokens: 0,
                completionTokens: 0,
                totalTokens: 0
            }
            : outcome.telemetry
    })

    return res.status(200).json(
        new ApiResponse(
            200,
            finalPayload,
            shared ? "Response served from cache" : outcome.responseMessage
        )
    )
})

const writeSseEvent = (res, payload) => {
    if (res.writableEnded || res.destroyed) return false
    res.write(`data: ${JSON.stringify(payload)}\n\n`)
    if (typeof res.flush === "function") res.flush()
    return true
}

const streamTextChunks = async (res, text, { chunkWords = 4, delayMs = 16 } = {}) => {
    const clean = String(text || "")
    if (!clean) return
    const tokens = clean.match(/\S+\s*|\n+/g) || [clean]
    for (let i = 0; i < tokens.length; i += chunkWords) {
        if (res.writableEnded || res.destroyed) return
        writeSseEvent(res, { type: "delta", text: tokens.slice(i, i + chunkWords).join("") })
        if (delayMs > 0 && i + chunkWords < tokens.length) {
            await new Promise((r) => setTimeout(r, delayMs))
        }
    }
}

/**
 * Streaming Student RAG Endpoint (SSE)
 * Priority:
 *  1) Redis cache / small talk -> streams cached answer immediately (0 LLM tokens)
 *  2) Hugging Face Python AI /api/rag/chat/stream -> live token stream keeping hybrid retriever + reranker
 *  3) Node RAG engine fallback -> streams result cleanly & caches in background
 */
export const handleRagChatStream = async (req, res) => {
    const t0 = Date.now()
    const requestId = req.requestId || ""
    const { eventId, query, threadId: rawThreadId } = req.body || {}
    const actorUserId = req.optionalUser?._id || req.user?._id || null
    const anonSessionId = actorUserId ? "" : resolveOrIssueAnonRagSession(req, res)

    if (!query || !String(query).trim()) {
        return res.status(400).json(new ApiError(400, "Query is required"))
    }

    const inputGuard = guardRagInput(String(query).trim())
    if (!inputGuard.safe) {
        res.setHeader("Content-Type", "text/event-stream; charset=utf-8")
        res.setHeader("Cache-Control", "no-cache, no-transform")
        res.setHeader("Connection", "keep-alive")
        res.setHeader("X-Accel-Buffering", "no")
        res.flushHeaders?.()
        await streamTextChunks(res, inputGuard.message, { chunkWords: 4, delayMs: 12 })
        writeSseEvent(res, {
            type: "done",
            answer: inputGuard.message,
            source: "EventHub Security Guardrail",
            cached: false,
            followUpSuggestions: buildRagFollowUpSuggestions({
                query: String(query).trim(),
                answer: inputGuard.message,
                source: "guardrail"
            })
        })
        return res.end()
    }

    const cleanQuery = inputGuard.query
    const threadId = sanitizeRagThreadId(rawThreadId)
    const cacheScopeId = eventId && eventId !== "all" ? String(eventId) : "all"

    // Validate event access BEFORE opening SSE stream so HTTP errors stay clean JSON
    const scopedEvent =
        eventId && eventId !== "all" ? await findEventSafely(eventId) : null
    if (eventId && eventId !== "all" && !scopedEvent) {
        return res.status(404).json(new ApiError(404, "Event not found"))
    }
    if (scopedEvent && (scopedEvent.status === "Draft" || scopedEvent.isPublished !== true || scopedEvent.isArchived === true)) {
        const actor = req.optionalUser || req.user || null
        const canAccessPrivate = actor && (await checkEventPermission(scopedEvent, actor))
        if (!canAccessPrivate) {
            return res.status(404).json(new ApiError(404, "Event not found"))
        }
    }
    if (scopedEvent && scopedEvent.isAiChatEnabled === false) {
        const disabledErr = await buildAiDisabledError(scopedEvent)
        return res.status(disabledErr.statusCode || 403).json(disabledErr)
    }

    // Open SSE stream immediately
    res.setHeader("Content-Type", "text/event-stream; charset=utf-8")
    res.setHeader("Cache-Control", "no-cache, no-transform")
    res.setHeader("Connection", "keep-alive")
    res.setHeader("X-Accel-Buffering", "no")
    res.flushHeaders?.()

    const abortController = new AbortController()
    req.on("close", () => {
        if (!res.writableEnded) abortController.abort()
    })

    const saveThreadTurn = (answerText) => {
        if (!threadId || !answerText) return
        appendRagThreadTurn({
            threadId,
            eventId: cacheScopeId,
            userId: actorUserId,
            anonSessionId,
            query: cleanQuery,
            answer: answerText
        }).catch(() => {})
    }

    const logRag = ({ eventObj = null, answer = "", status = "success", source = "node-rag", telemetry = {} }) => {
        recordAiQuery({
            kind: "rag",
            userId: actorUserId,
            userRole: req.optionalUser?.role || req.user?.role || "guest",
            eventId: String(eventObj?._id || eventId || ""),
            eventTitle: eventObj?.title || (eventId === "all" ? "All Active Events" : ""),
            query: cleanQuery,
            answer,
            latencyMs: Date.now() - t0,
            status,
            source: telemetry.source || source,
            provider: telemetry.provider || "",
            model: telemetry.model || "",
            llmCalled: Boolean(telemetry.llmCalled),
            promptTokens: Number(telemetry.promptTokens || 0),
            completionTokens: Number(telemetry.completionTokens || 0),
            totalTokens: Number(telemetry.totalTokens || 0),
            estimatedTokens: Boolean(telemetry.estimatedTokens),
            errorMessage: telemetry.errorMessage || "",
            requestId
        }).catch(() => {})
    }

    try {
        // 1. Instant small talk (streamed smoothly, 0 LLM tokens)
        if (resolveConversationalSmallTalk(cleanQuery)) {
            const smallTalkAnswer = resolveConversationalSmallTalk(cleanQuery, scopedEvent?.title || "")
            await streamTextChunks(res, smallTalkAnswer, { chunkWords: 3, delayMs: 14 })
            saveThreadTurn(smallTalkAnswer)
            logRag({
                eventObj: scopedEvent,
                answer: smallTalkAnswer,
                telemetry: { llmCalled: false, source: "smalltalk", provider: "deterministic" }
            })
            writeSseEvent(res, {
                type: "done",
                answer: smallTalkAnswer,
                source: "EventHub Assistant",
                cached: false,
                followUpSuggestions: buildRagFollowUpSuggestions({
                    query: cleanQuery,
                    answer: smallTalkAnswer,
                    event: scopedEvent,
                    source: "smalltalk"
                })
            })
            return res.end()
        }

        // 2. Thread history + contextual Redis cache lookup
        const threadHistory = threadId
            ? await getRagThreadHistory({ threadId, eventId: cacheScopeId, userId: actorUserId, anonSessionId })
            : []
        const useFollowUpContext =
            threadHistory.length > 0 && isFollowUpQuery(cleanQuery, { isGlobalScope: cacheScopeId === "all" })
        const activeHistory = useFollowUpContext ? threadHistory : []

        let globalActiveEvents = []
        if (!scopedEvent && threadHistory.length > 0) {
            globalActiveEvents = await Event.find({ isPublished: true, isArchived: { $ne: true } })
                .select("_id title")
                .lean()
                .catch(() => [])
        }

        const contextualResolution = resolveContextualCacheQuery({
            query: cleanQuery,
            threadHistory,
            scopedEvent,
            activeEvents: globalActiveEvents
        })
        const canUseCache = Boolean(contextualResolution.isResolved && contextualResolution.cacheQuery)
        const resolvedCacheScopeId = contextualResolution.resolvedEventId || cacheScopeId
        const resolvedCacheTitle = contextualResolution.resolvedEventTitle || scopedEvent?.title || ""

        const cacheHitRes = canUseCache
            ? await getCachedRagAnswerWithMeta({
                  eventId: resolvedCacheScopeId,
                  query: contextualResolution.cacheQuery,
                  eventTitle: resolvedCacheTitle
              })
            : null
        const cachedRag = cacheHitRes?.payload || null
        const cacheSourceTag =
            cacheHitRes?.tier === "l1"
                ? "l1-cache"
                : cacheHitRes?.tier === "semantic"
                  ? "semantic-cache"
                  : "redis-cache"

        if (cachedRag?.answer) {
            const normalizedCachedAnswer = normalizeAiResponseDates(cachedRag.answer)
            await streamTextChunks(res, normalizedCachedAnswer, { chunkWords: 4, delayMs: 14 })
            saveThreadTurn(normalizedCachedAnswer)
            logRag({
                eventObj: cachedRag.event ? { _id: cachedRag.event.id, title: cachedRag.event.title } : scopedEvent,
                answer: normalizedCachedAnswer,
                source: cacheSourceTag,
                telemetry: {
                    llmCalled: false,
                    status: "success",
                    source: cacheSourceTag,
                    provider: "cache",
                    model: cachedRag.model || ""
                }
            })
            writeSseEvent(res, {
                type: "done",
                answer: normalizedCachedAnswer,
                cached: true,
                cacheTier: cacheHitRes?.tier || "redis",
                source: cachedRag.source ? `${cachedRag.source} (Cached)` : "EventHub AI Cache",
                followUpSuggestions:
                    cachedRag.followUpSuggestions ||
                    buildRagFollowUpSuggestions({
                        query: cleanQuery,
                        answer: normalizedCachedAnswer,
                        event: cachedRag.event || scopedEvent || null,
                        source: cacheSourceTag
                    }),
                ...(cachedRag.event ? { event: cachedRag.event } : {})
            })
            return res.end()
        }

        // 3. Rate-limit check for uncached LLM calls
        recordRagObservabilityEvent("miss")
        const rpmCheck = await checkAndConsumeLlmRpmSlot()
        if (!rpmCheck.allowed) {
            recordRagObservabilityEvent("429")
            writeSseEvent(res, {
                type: "error",
                statusCode: 429,
                retryAfterSec: rpmCheck.retryAfterSec || 30,
                message: `AI assistant is handling high traffic (${rpmCheck.used}/${rpmCheck.limit} req/min). Please retry in ${rpmCheck.retryAfterSec || 30}s.`
            })
            return res.end()
        }

        const trafficNotice = rpmCheck.nearLimit
            ? {
                level: "high",
                rpmUsed: rpmCheck.used,
                rpmLimit: rpmCheck.limit,
                message: `High chatbot traffic (${rpmCheck.used}/${rpmCheck.limit} req/min).`
            }
            : null

        writeSseEvent(res, { type: "status", text: "Thinking..." })

        // 4. Primary: Live token stream directly from Hugging Face Python AI (keeps hybrid retriever + reranker)
        if (scopedEvent && process.env.PYTHON_AI_URL) {
            let emittedAnyToken = false
            try {
                const upstream = await askRagStream(String(scopedEvent._id), cleanQuery, activeHistory, {
                    signal: abortController.signal
                })
                const reader = upstream.body.getReader()
                const decoder = new TextDecoder()
                let sseBuffer = ""
                let fullRaw = ""
                let activePyModel = process.env.GROQ_RAG_MODEL || "openai/gpt-oss-20b"
                let doneReceived = false

                while (true) {
                    const { value, done } = await reader.read()
                    if (done) break
                    sseBuffer += decoder.decode(value, { stream: true })
                    const parts = sseBuffer.split("\n\n")
                    sseBuffer = parts.pop() || ""

                    for (const part of parts) {
                        const line = part
                            .split("\n")
                            .find((l) => l.startsWith("data:"))
                        if (!line) continue
                        let evt
                        try {
                            evt = JSON.parse(line.slice(5).trim())
                        } catch {
                            continue
                        }

                        if (evt.type === "status" && evt.text && !emittedAnyToken) {
                            writeSseEvent(res, { type: "status", text: evt.text })
                        } else if (evt.type === "delta" && evt.text) {
                            emittedAnyToken = true
                            fullRaw += evt.text
                            writeSseEvent(res, { type: "delta", text: evt.text })
                        } else if (evt.type === "done") {
                            doneReceived = true
                            if (evt.model) activePyModel = evt.model
                            if (evt.answer) fullRaw = evt.answer
                        } else if (evt.type === "error") {
                            throw new Error(evt.message || "Python RAG stream error")
                        }
                    }
                }

                if (!emittedAnyToken && !fullRaw) {
                    throw new Error("Empty stream from Python RAG")
                }

                const finalAnswer = normalizeAiResponseDates(fullRaw.trim())
                const pTok = estimateTokenCount(cleanQuery)
                const cTok = estimateTokenCount(finalAnswer)
                const eventSummary = {
                    id: scopedEvent._id,
                    title: scopedEvent.title,
                    venue: scopedEvent.venue,
                    startDate: scopedEvent.startDate,
                    endDate: scopedEvent.endDate
                }
                const followUpSuggestions = buildRagFollowUpSuggestions({
                    query: cleanQuery,
                    answer: finalAnswer,
                    event: scopedEvent,
                    source: "python-rag-stream"
                })

                // Background cache write + thread history + telemetry (never delays final SSE frame)
                saveThreadTurn(finalAnswer)
                if (canUseCache && finalAnswer) {
                    setCachedRagAnswer({
                        eventId: String(scopedEvent._id),
                        query: contextualResolution.cacheQuery,
                        eventTitle: scopedEvent.title || resolvedCacheTitle,
                        payload: {
                            answer: finalAnswer,
                            source: "EventHub Live RAG",
                            model: activePyModel,
                            event: eventSummary,
                            followUpSuggestions
                        },
                        ttlSec: computeEventCacheTtlSec(scopedEvent)
                    }).catch(() => {})
                }
                logRag({
                    eventObj: scopedEvent,
                    answer: finalAnswer,
                    source: "python-rag-stream",
                    telemetry: {
                        llmCalled: true,
                        source: "python-rag-stream",
                        provider: "python-ai",
                        model: activePyModel,
                        promptTokens: pTok,
                        completionTokens: cTok,
                        totalTokens: pTok + cTok,
                        estimatedTokens: true
                    }
                })

                writeSseEvent(res, {
                    type: "done",
                    answer: finalAnswer,
                    source: "EventHub Live RAG",
                    cached: false,
                    event: eventSummary,
                    followUpSuggestions,
                    ...(trafficNotice ? { trafficNotice } : {}),
                    ...(doneReceived ? {} : { partial: true })
                })
                return res.end()
            } catch (pyStreamErr) {
                logger.warn("RAG_STREAM_FALLBACK", `Python RAG stream unavailable (${pyStreamErr.message}); switching to Node RAG`)
                if (emittedAnyToken) {
                    // Do not mix a fallback answer onto partial streamed tokens
                    return res.end()
                }
            }
        }

        // 5. Fallback / Multi-event ("all"): Node RAG engine -> streamed smoothly & cached
        writeSseEvent(res, { type: "status", text: "Searching campus records..." })
        let eventsList = []
        let targetEvent = scopedEvent
        if (!targetEvent) {
            eventsList = await Event.find({
                status: { $nin: ["Deleted", "Draft"] },
                isPublished: true,
                isArchived: { $ne: true },
                isAiChatEnabled: { $ne: false }
            })
                .sort({ startDate: 1 })
                .limit(10)
                .lean()
            if (!eventsList.length) {
                writeSseEvent(res, { type: "error", statusCode: 404, message: "No active events available" })
                return res.end()
            }
            if (eventsList.length === 1) targetEvent = eventsList[0]
        }

        let nodePayload = null
        let nodeTelemetry = null
        let sourceTag = "node-rag-stream"
        try {
            const nodeRes = await generateNodeRagAnswer({
                event: targetEvent,
                eventsList,
                query: cleanQuery,
                db: mongoose.connection?.db,
                history: activeHistory
            })
            if (nodeRes) {
                const { _telemetry, ...clientPayload } = nodeRes
                clientPayload.answer = normalizeAiResponseDates(clientPayload.answer || "")
                nodePayload = clientPayload
                nodeTelemetry = _telemetry || { llmCalled: true, source: "node-rag-stream", provider: "groq" }
            }
        } catch (nodeErr) {
            logger.warn("RAG_NODE_STREAM_FALLBACK", `Node RAG error (${nodeErr.message}); using deterministic KB`)
        }

        if (!nodePayload?.answer) {
            const kbEvent = targetEvent || eventsList[0]
            sourceTag = "fallback-kb"
            nodePayload = {
                answer: buildEventKnowledgeAnswer(kbEvent, cleanQuery),
                source: "Campus Event Knowledge Base",
                event: kbEvent
                    ? {
                        id: kbEvent._id,
                        title: kbEvent.title,
                        venue: kbEvent.venue,
                        startDate: kbEvent.startDate,
                        endDate: kbEvent.endDate
                    }
                    : null
            }
            nodeTelemetry = { llmCalled: false, status: "fallback", source: "fallback-kb", provider: "deterministic" }
        }

        writeSseEvent(res, { type: "status", text: "Generating answer..." })
        await streamTextChunks(res, nodePayload.answer, { chunkWords: 4, delayMs: 14 })

        const followUpSuggestions = buildRagFollowUpSuggestions({
            query: cleanQuery,
            answer: nodePayload.answer,
            event: targetEvent || nodePayload.event || null,
            source: sourceTag
        })

        saveThreadTurn(nodePayload.answer)
        if (canUseCache && sourceTag !== "fallback-kb") {
            setCachedRagAnswer({
                eventId: resolvedCacheScopeId,
                query: contextualResolution.cacheQuery,
                eventTitle: targetEvent?.title || resolvedCacheTitle,
                payload: {
                    ...nodePayload,
                    model: nodeTelemetry?.model || "",
                    followUpSuggestions
                },
                ttlSec: targetEvent ? computeEventCacheTtlSec(targetEvent) : 600
            }).catch(() => {})
        }

        logRag({
            eventObj: targetEvent || eventsList[0] || null,
            answer: nodePayload.answer,
            status: sourceTag === "fallback-kb" ? "fallback" : "success",
            source: sourceTag,
            telemetry: nodeTelemetry
        })

        writeSseEvent(res, {
            type: "done",
            ...nodePayload,
            cached: false,
            followUpSuggestions,
            ...(trafficNotice ? { trafficNotice } : {})
        })
        return res.end()
    } catch (err) {
        logger.warn("RAG_STREAM_UNHANDLED", err?.message || "Unexpected RAG stream failure")
        if (!res.headersSent) {
            return res.status(500).json(new ApiError(500, "Failed to stream AI response"))
        }
        writeSseEvent(res, { type: "error", message: "Unable to complete response right now." })
        return res.end()
    }
}

export const handleAgentQuery = asyncHandler(async (req, res) => {
    const t0 = Date.now()
    const { eventId, query, threadId } = req.body
    if (!query) {
        throw new ApiError(400, "Query is required")
    }

    const cleanQuery = String(query).trim()
    const event = await findEventSafely(eventId)

    if (!event) {
        throw new ApiError(404, "Event not found")
    }

    const realEventId = event._id.toString()
    const hasPermission = await checkEventPermission(event, req.user)
    if (!hasPermission) {
        throw new ApiError(403, "Only verified coordinators or organisers can access the Event Operations Agent")
    }

    let result = null
    let usedPythonAgent = false

    // Attempt python AI microservice first if active
    try {
        const cleanOpsThread = sanitizeRagThreadId(threadId)
        const sessionThread = cleanOpsThread
            ? `user_${req.user._id}_${cleanOpsThread}`
            : `user_${req.user._id}_event_${realEventId}`
        const pyRes = await askOperationsAgent(realEventId, cleanQuery, sessionThread, {
            role: req.user?.role || "coordinator",
            userId: req.user?._id || ""
        })
        if (pyRes && (pyRes.answer || pyRes.result)) {
            result = pyRes
            usedPythonAgent = true
        }
    } catch (pyErr) {
        console.warn("[AI_OPS_AGENT] Python agent fallback triggered:", pyErr?.message || pyErr)
    }

    // High-performance deterministic Mongoose Operations Engine (PRD 3.2, 7.2)
    if (!result) {
        const agentTrace = createLangSmithTrace({
            name: "eventhub_node_ops_agent",
            runType: "chain",
            inputs: { eventId: realEventId, query: cleanQuery, userRole: req.user.role },
            tags: ["agent", "node-ops-agent"],
            metadata: { eventId: realEventId, eventTitle: event.title || "" }
        })
        try {
            result = await executeOperationsAgentQuery(realEventId, cleanQuery)
            const toolSpan = agentTrace.startChild({
                name: result?.toolUsed || "operations_tool",
                runType: "tool",
                inputs: { eventId: realEventId, query: cleanQuery }
            })
            toolSpan.finish({ outputs: { answer: result?.answer || "" } })
            agentTrace.finish({ outputs: { answer: result?.answer || "", toolUsed: result?.toolUsed || "" } })
        } catch (agentErr) {
            agentTrace.finish({ error: agentErr?.message || "Agent execution error" })
            recordAiQuery({
                kind: "agent",
                source: "node-ops-agent",
                eventId: realEventId,
                eventTitle: event.title || "",
                userId: String(req.user?._id || ""),
                userRole: req.user?.role || "coordinator",
                query: cleanQuery,
                answer: "",
                llmCalled: false,
                provider: "deterministic",
                latencyMs: Date.now() - t0,
                status: "error",
                errorMessage: agentErr?.message || "Agent execution error",
                requestId: req.requestId || ""
            }).catch(() => {})
            throw agentErr
        }
    }

    if (result?.answer) {
        result.answer = normalizeAiResponseDates(result.answer)
    }
    if (result?.result) {
        result.result = normalizeAiResponseDates(result.result)
    }
    const answerText = String(result?.answer || result?.result || "")
    const pyUsage = result?.usage || {}
    const pTok = usedPythonAgent ? (Number(pyUsage.prompt_tokens || 0) || estimateTokenCount(cleanQuery)) : 0
    const cTok = usedPythonAgent ? (Number(pyUsage.completion_tokens || 0) || estimateTokenCount(answerText)) : 0

    recordAiQuery({
        kind: "agent",
        source: usedPythonAgent ? "python-agent" : "node-ops-agent",
        eventId: realEventId,
        eventTitle: event.title || "",
        userId: String(req.user?._id || ""),
        userRole: req.user?.role || "coordinator",
        query: cleanQuery,
        answer: answerText,
        toolUsed: result?.toolUsed || (usedPythonAgent ? "langgraph_agent" : ""),
        llmCalled: usedPythonAgent,
        provider: usedPythonAgent ? "python-ai" : "deterministic",
        model: usedPythonAgent ? (result?.model || process.env.GROQ_RAG_MODEL || "openai/gpt-oss-20b") : "",
        promptTokens: pTok,
        completionTokens: cTok,
        totalTokens: usedPythonAgent ? (Number(pyUsage.total_tokens || 0) || pTok + cTok) : 0,
        estimatedTokens: usedPythonAgent && !pyUsage.total_tokens,
        latencyMs: Date.now() - t0,
        status: "success",
        requestId: req.requestId || ""
    }).catch(() => {})

    return res.status(200).json(
        new ApiResponse(200, result, "Operations Agent response generated")
    )
})

export const handleUploadEventPdf = asyncHandler(async (req, res) => {
    const { eventId, title } = req.body

    if (!req.file) {
        throw new ApiError(400, "Please attach a valid PDF document")
    }

    const tempFilePath = req.file.path
    const originalname = req.file.originalname
    const sizeBytes = req.file.size

    try {
        const event = await findEventSafely(eventId)
        if (!event) {
            throw new ApiError(404, "Event not found")
        }

        const hasPermission = await checkEventPermission(event, req.user)
        if (!hasPermission) {
            throw new ApiError(403, "You do not have permission to manage AI knowledge for this event")
        }

        const docTitle = (title && typeof title === "string" ? title.trim() : "") || originalname
        const targetEventId = String(event._id || eventId)
        let pyResult = null
        let extractedChunks = []

        if (process.env.PYTHON_AI_URL) {
            logger.ai("QDRANT_FORWARD", `Forwarding '${originalname}' to Python AI Vector Engine...`)
            const [extractOutcome, pyOutcome] = await Promise.allSettled([
                extractPdfTextChunks(tempFilePath),
                uploadPdfToVectorStore(
                    tempFilePath,
                    event._id || eventId,
                    docTitle,
                    event.collegename || req.user.collegename || ""
                )
            ])
            extractedChunks = extractOutcome.status === "fulfilled" ? extractOutcome.value : []
            if (pyOutcome.status === "fulfilled") {
                pyResult = pyOutcome.value
                logger.ai("QDRANT_SUCCESS", `Qdrant indexed ${pyResult?.chunks_indexed || 0} chunks from '${originalname}'`)
            } else {
                logger.warn("QDRANT_OFFLINE", `Python AI unavailable; saved ${extractedChunks.length} extracted PDF chunks to MongoDB 'event_documents'.`)
            }
        } else {
            extractedChunks = await extractPdfTextChunks(tempFilePath)
        }

        const docRecord = {
            eventId: targetEventId,
            filename: originalname,
            title: docTitle,
            sizeBytes: sizeBytes || 0,
            uploadedBy: req.user._id,
            uploaderName: req.user.name || `${req.user.firstname || ""} ${req.user.lastname || ""}`.trim() || req.user.email,
            chunksIndexed: pyResult?.chunks_indexed || extractedChunks.length || 0,
            chunks: extractedChunks,
            status: "indexed",
            createdAt: new Date()
        }

        try {
            if (mongoose.connection?.db) {
                const insertRes = await mongoose.connection.db.collection("event_documents").insertOne(docRecord)
                logger.ai("MONGO_SUCCESS", `Document metadata record written to MongoDB 'event_documents' (ID: ${insertRes.insertedId})`)
            }
        } catch (dbErr) {
            logger.warn("MONGO_LOG_WARNING", `Document log insert warning: ${dbErr.message}`)
        }

        logger.ai("PDF_UPLOAD_COMPLETE", `Upload & indexing workflow complete for '${originalname}' (${docRecord.chunksIndexed} chunks)`)
        invalidateEventRagCache(targetEventId).catch(() => {})

        const { chunks: _chunks, ...publicDocMeta } = docRecord
        return res.status(201).json(
            new ApiResponse(
                201,
                {
                    document: publicDocMeta,
                    vectorResult: pyResult
                },
                "Document uploaded and indexed successfully into vector knowledge base"
            )
        )
    } finally {
        if (tempFilePath && fs.existsSync(tempFilePath)) {
            try { fs.unlinkSync(tempFilePath) } catch (_) {}
        }
    }
})

export const handleSyncEventNotice = asyncHandler(async (req, res) => {
    const { eventId, text, title, priority = "info" } = req.body
    if (typeof text !== "string" || !text.trim()) {
        throw new ApiError(400, "Notice 'text' string is required")
    }

    const event = await findEventSafely(eventId)
    if (!event) {
        throw new ApiError(404, "Event not found")
    }

    const hasPermission = await checkEventPermission(event, req.user)
    if (!hasPermission) {
        throw new ApiError(403, "You do not have permission to broadcast event updates for this event")
    }

    const noticeTitle = title || "Live Event Update"
    let pyResult = null

    try {
        pyResult = await syncTextNoticeToVectorStore(
            event._id || eventId,
            text,
            noticeTitle,
            "event_day_notice"
        )
    } catch (pyErr) {
        console.warn("Python AI notice sync warning:", pyErr.message)
    }

    const noticeRecord = {
        eventId: String(event._id || eventId),
        title: noticeTitle,
        text: text.trim(),
        priority: priority || "info",
        authorId: req.user._id,
        authorName: req.user.name || `${req.user.firstname || ""} ${req.user.lastname || ""}`.trim() || req.user.email,
        authorRole: req.user.role || "organiser",
        chunksIndexed: pyResult?.chunks_indexed || 1,
        syncedToRag: true,
        createdAt: new Date()
    }

    try {
        if (mongoose.connection?.db) {
            await mongoose.connection.db.collection("event_notices").insertOne(noticeRecord)
        }
    } catch (dbErr) {
        console.warn("Notice insert warning:", dbErr.message)
    }

    invalidateEventRagCache(event._id || eventId).catch(() => {})

    return res.status(201).json(
        new ApiResponse(
            201,
            {
                notice: noticeRecord,
                vectorResult: pyResult
            },
            "Live update broadcasted and synced to RAG vector knowledge base"
        )
    )
})

export const handleGetEventKnowledgeBase = asyncHandler(async (req, res) => {
    const { eventId } = req.params

    const event = await findEventSafely(eventId)
    if (!event) {
        throw new ApiError(404, "Event not found")
    }

    const hasPermission = await checkEventPermission(event, req.user)
    if (!hasPermission) {
        throw new ApiError(403, "You do not have permission to view this event's AI knowledge base")
    }

    let documents = []
    let notices = []

    try {
        if (mongoose.connection?.db) {
            const idList = [String(eventId), String(event._id)].filter(Boolean)
            const rawDocuments = await mongoose.connection.db
                .collection("event_documents")
                .find({ eventId: { $in: idList } }, { projection: { chunks: 0 } })
                .sort({ createdAt: -1 })
                .toArray()

            const rawNotices = await mongoose.connection.db
                .collection("event_notices")
                .find({ eventId: { $in: idList } })
                .sort({ createdAt: -1 })
                .toArray()

            documents = dedupeKnowledgeDocuments(rawDocuments)
            notices = dedupeKnowledgeNotices(rawNotices)
        }
    } catch (dbErr) {
        console.warn("Knowledge base fetch warning:", dbErr.message)
    }

    return res.status(200).json(
        new ApiResponse(
            200,
            {
                event: {
                    id: event._id,
                    title: event.title,
                    category: event.category,
                    isAiChatEnabled: event.isAiChatEnabled !== false
                },
                documents,
                notices
            },
            "Knowledge base retrieved successfully"
        )
    )
})

export const handleToggleAiChat = asyncHandler(async (req, res) => {
    const { eventId } = req.body

    const event = await findEventSafely(eventId)
    if (!event) {
        throw new ApiError(404, "Event not found")
    }

    const hasPermission = await checkEventPermission(event, req.user)
    if (!hasPermission) {
        throw new ApiError(403, "You do not have permission to configure AI assistant settings")
    }

    event.isAiChatEnabled = !event.isAiChatEnabled
    await event.save()
    await invalidateEventRagCache(event._id).catch(() => {})

    return res.status(200).json(
        new ApiResponse(
            200,
            { isAiChatEnabled: event.isAiChatEnabled },
            `AI Assistant is now ${event.isAiChatEnabled ? "enabled" : "disabled"} for this event`
        )
    )
})
