import { Router } from "express"
import {
    handleRagChat,
    handleRagChatStream,
    handleAgentQuery,
    handleUploadEventPdf,
    handleSyncEventNotice,
    handleGetEventKnowledgeBase,
    handleToggleAiChat
} from "../controllers/ai.controllers.js"
import { verifyJWT, blockRestricted, blockRestrictedIfLoggedIn } from "../middlewares/auth.middleware.js"
import { uploadPdf } from "../middlewares/multer.middlewares.js"
import {
    ragChatRateLimiter,
    aiOpsRateLimiter,
    uploadRateLimiter
} from "../middlewares/rateLimiter.middlewares.js"
import { checkAiSwitch, checkUploadSwitch } from "../middlewares/opsGuards.middleware.js"

const router = Router()

// Public / Student RAG Chatbot (reads knowledge base internally server-side)
router.route("/rag/chat").post(blockRestrictedIfLoggedIn, checkAiSwitch, ragChatRateLimiter, handleRagChat)
router.route("/rag/chat/stream").post(blockRestrictedIfLoggedIn, checkAiSwitch, ragChatRateLimiter, handleRagChatStream)

// Organiser / Coordinator AI Operations Agent
router.route("/agent/query").post(verifyJWT, blockRestricted, checkAiSwitch, aiOpsRateLimiter, handleAgentQuery)

// Organiser / Coordinator Vector RAG Document Upload & Event-Day Updates
router.route("/documents/upload-pdf").post(verifyJWT, blockRestricted, checkUploadSwitch, uploadRateLimiter, uploadPdf.single("file"), handleUploadEventPdf)
router.route("/documents/sync-notice").post(verifyJWT, blockRestricted, aiOpsRateLimiter, handleSyncEventNotice)
router.route("/documents/knowledge/:eventId").get(verifyJWT, handleGetEventKnowledgeBase)
router.route("/settings/toggle-chat").post(verifyJWT, blockRestricted, aiOpsRateLimiter, handleToggleAiChat)

export default router
