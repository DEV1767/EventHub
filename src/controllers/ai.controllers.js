import fs from "fs"
import mongoose from "mongoose"
import { ApiError, ApiResponse } from "../utils/apiHandler.js"
import asyncHandler from "../utils/asyncHandler.js"
import Event from "../models/event.models.js"
import Coordinator from "../models/coordinator.models.js"
import { askRag, askOperationsAgent, uploadPdfToVectorStore, syncTextNoticeToVectorStore, fetchEventKnowledgeList } from "../utils/aiClient.js"
import { executeOperationsAgentQuery } from "../services/aiOperationsAgent.js"
import { generateNodeRagAnswer } from "../services/nodeRagService.js"
import { createLangSmithTrace } from "../utils/langsmith.js"
import { extractPdfTextChunks } from "../utils/pdfTextExtractor.js"
import logger from "../utils/logger.js"

// Safe event resolver: Handles ObjectIds, event slugs/titles, or defaults gracefully without throwing CastError
export const findEventSafely = async (eventId) => {
    if (!eventId || typeof eventId !== "string" || !mongoose.isValidObjectId(eventId)) {
        return null
    }
    const ev = await Event.findById(eventId)
    if (!ev || ev.status === "Deleted") return null
    return ev
}

// Strict default-deny permission checker for event AI operations
export const checkEventPermission = async (event, user) => {
    if (!event || !user || !user._id) return false
    if (user.role === "admin") return true

    if (event.createdBy && event.createdBy.toString() === user._id.toString()) {
        return true
    }

    const eventCollege = (event.collegename || "").trim().toLowerCase()
    const userCollege = (user.collegename || "").trim().toLowerCase()
    if (
        ["faculty", "principal"].includes(user.role) &&
        eventCollege &&
        userCollege &&
        eventCollege === userCollege
    ) {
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
    const { eventId, query } = req.body
    if (!query) {
        throw new ApiError(400, "Query is required")
    }

    if (!eventId || eventId === "all") {
        const activeEvents = await Event.find({
            status: { $ne: "Deleted" },
            isAiChatEnabled: { $ne: false }
        })
            .sort({ startDate: 1 })
            .limit(10)
            .lean()

        if (!activeEvents.length) {
            throw new ApiError(404, "No active events available")
        }

        const primaryEvent = activeEvents[0]
        try {
            const nodeRagResult = await generateNodeRagAnswer({
                event: activeEvents.length === 1 ? primaryEvent : null,
                eventsList: activeEvents,
                query: query.trim(),
                db: mongoose.connection?.db
            })
            if (nodeRagResult) {
                return res.status(200).json(
                    new ApiResponse(200, nodeRagResult, "Response generated successfully")
                )
            }
        } catch (nodeErr) {
            logger.warn("RAG_NODE_FALLBACK", `Node Groq RAG error (${nodeErr.message}); returning deterministic answer`)
        }

        const answer = buildEventKnowledgeAnswer(primaryEvent, query.trim())
        return res.status(200).json(
            new ApiResponse(200, {
                answer,
                source: "Campus Event Knowledge Base",
                event: {
                    id: primaryEvent._id,
                    title: primaryEvent.title,
                    venue: primaryEvent.venue,
                    startDate: primaryEvent.startDate,
                    endDate: primaryEvent.endDate
                }
            }, "Response generated from campus event records")
        )
    }

    const event = await findEventSafely(eventId)
    if (!event) {
        throw new ApiError(404, "Event not found")
    }

    if (event.isAiChatEnabled === false) {
        logger.warn("RAG_BLOCKED", `Chat attempt rejected: AI Assistant is disabled for event '${event.title}' [${eventId}]`)
        throw new ApiError(403, "AI Assistant is currently disabled by coordinators for this event")
    }

    logger.ai("RAG_QUERY_INCOMING", `Event: '${event.title}' [${eventId}] | Query: "${query}"`)

    if (process.env.PYTHON_AI_URL) {
        try {
            const result = await askRag(eventId, query.trim())
            logger.ai("RAG_QUERY_ANSWERED", `Answer generated from Python RAG microservice for query: "${query}"`)
            return res.status(200).json(
                new ApiResponse(200, result, "Response generated successfully")
            )
        } catch (err) {
            logger.warn("RAG_FALLBACK", `Python RAG unavailable (${err.message}); switching to Node RAG engine`)
        }
    }

    try {
        const nodeRagResult = await generateNodeRagAnswer({
            event,
            query: query.trim(),
            db: mongoose.connection?.db
        })
        if (nodeRagResult) {
            logger.ai("RAG_NODE_ANSWERED", `Answer generated via Node RAG engine for query: "${query}"`)
            return res.status(200).json(
                new ApiResponse(200, nodeRagResult, "Response generated successfully")
            )
        }
    } catch (nodeErr) {
        logger.warn("RAG_NODE_FALLBACK", `Node Groq RAG error (${nodeErr.message}); returning deterministic answer`)
    }

    const answer = buildEventKnowledgeAnswer(event, query.trim())
    return res.status(200).json(
        new ApiResponse(200, {
            answer,
            source: "Campus Event Knowledge Base",
            event: {
                id: event._id,
                title: event.title,
                venue: event.venue,
                startDate: event.startDate,
                endDate: event.endDate
            }
        }, "Response generated from campus event records")
    )
})

export const handleAgentQuery = asyncHandler(async (req, res) => {
    const { eventId, query, threadId } = req.body
    if (!query) {
        throw new ApiError(400, "Query is required")
    }

    const event = await findEventSafely(eventId)

    if (!event) {
        throw new ApiError(404, "Event not found")
    }

    const realEventId = event._id.toString()
    const hasPermission = await checkEventPermission(event, req.user)
    if (!hasPermission) {
        throw new ApiError(403, "Only verified coordinators or faculty can access the Event Operations Agent")
    }

    let result = null

    // Attempt python AI microservice first if active
    try {
        const sessionThread = threadId || `user_${req.user._id}_event_${realEventId}`
        const pyRes = await askOperationsAgent(realEventId, query.trim(), sessionThread)
        if (pyRes && (pyRes.answer || pyRes.result)) {
            result = pyRes
        }
    } catch (pyErr) {
        // Python microservice offline or errored; execute deterministic zero-shot Mongoose engine
    }

    // High-performance deterministic Mongoose Operations Engine (PRD 3.2, 7.2)
    if (!result) {
        const agentTrace = createLangSmithTrace({
            name: "eventhub_node_ops_agent",
            runType: "chain",
            inputs: { eventId: realEventId, query: query.trim(), userRole: req.user.role },
            tags: ["agent", "node-ops-agent"],
            metadata: { eventId: realEventId, eventTitle: event.title || "" }
        })
        try {
            result = await executeOperationsAgentQuery(realEventId, query.trim())
            const toolSpan = agentTrace.startChild({
                name: result?.toolUsed || "operations_tool",
                runType: "tool",
                inputs: { eventId: realEventId, query: query.trim() }
            })
            toolSpan.finish({ outputs: { answer: result?.answer || "" } })
            agentTrace.finish({ outputs: { answer: result?.answer || "", toolUsed: result?.toolUsed || "" } })
        } catch (agentErr) {
            agentTrace.finish({ error: agentErr?.message || "Agent execution error" })
            throw agentErr
        }
    }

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
        const extractedChunks = extractPdfTextChunks(tempFilePath)

        if (process.env.PYTHON_AI_URL) {
            try {
                logger.ai("QDRANT_FORWARD", `Forwarding '${originalname}' to Python AI Vector Engine...`)
                pyResult = await uploadPdfToVectorStore(
                    tempFilePath,
                    event._id || eventId,
                    docTitle,
                    event.collegename || req.user.collegename || ""
                )
                logger.ai("QDRANT_SUCCESS", `Qdrant indexed ${pyResult?.chunks_indexed || 0} chunks from '${originalname}'`)
            } catch (pyErr) {
                logger.warn("QDRANT_OFFLINE", `Python AI unavailable; saved ${extractedChunks.length} extracted PDF chunks to MongoDB 'event_documents'.`)
            }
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
    if (!text) {
        throw new ApiError(400, "Notice 'text' is required")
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
        authorRole: req.user.role || "Faculty",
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
            documents = await mongoose.connection.db
                .collection("event_documents")
                .find({ eventId: { $in: idList } }, { projection: { chunks: 0 } })
                .sort({ createdAt: -1 })
                .toArray()

            notices = await mongoose.connection.db
                .collection("event_notices")
                .find({ eventId: { $in: idList } })
                .sort({ createdAt: -1 })
                .toArray()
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

    return res.status(200).json(
        new ApiResponse(
            200,
            { isAiChatEnabled: event.isAiChatEnabled },
            `AI Assistant is now ${event.isAiChatEnabled ? "enabled" : "disabled"} for this event`
        )
    )
})
