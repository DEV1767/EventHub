import { Router } from "express"
import {
    handleRagChat,
    handleAgentQuery,
    handleUploadEventPdf,
    handleSyncEventNotice,
    handleGetEventKnowledgeBase,
    handleToggleAiChat
} from "../controllers/ai.controllers.js"
import { verifyJWT } from "../middlewares/auth.middleware.js"
import { uploadPdf } from "../middlewares/multer.middlewares.js"
import {
    ragChatRateLimiter,
    aiOpsRateLimiter,
    uploadRateLimiter
} from "../middlewares/rateLimiter.middlewares.js"

const router = Router()

// Public / Student RAG Chatbot (reads knowledge base internally server-side)
router.route("/rag/chat").post(ragChatRateLimiter, handleRagChat)

// Faculty / Coordinator AI Operations Agent
router.route("/agent/query").post(verifyJWT, aiOpsRateLimiter, handleAgentQuery)

// Faculty / Coordinator Vector RAG Document Upload & Event-Day Updates
router.route("/documents/upload-pdf").post(verifyJWT, uploadRateLimiter, uploadPdf.single("file"), handleUploadEventPdf)
router.route("/documents/sync-notice").post(verifyJWT, aiOpsRateLimiter, handleSyncEventNotice)
router.route("/documents/knowledge/:eventId").get(verifyJWT, handleGetEventKnowledgeBase)
router.route("/settings/toggle-chat").post(verifyJWT, aiOpsRateLimiter, handleToggleAiChat)

export default router
