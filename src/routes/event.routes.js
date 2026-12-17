import { Router } from "express";
import {
    createEvent,
    getAllEvents,
    getEventById,
    updateEvent,
    deleteEvent,
    exportEventData,
    toggleRulesVisibility,
    inviteCoordinator,
    getEventCoordinators,
    removeCoordinator,
    updateCoordinatorPermissions,
    getEventMentors,
    assignMentor,
    removeMentor,
    loadEventDataToRedis,
    getEventDayData,
    uploadEventDocument,
    syncEventToAi
} from "../controllers/event.controllers.js"
import { verifyJWT, authorizeRoles, blockRestricted } from "../middlewares/auth.middleware.js";
import { upload, uploadPdf } from "../middlewares/multer.middlewares.js"
import { uploadRateLimiter, aiOpsRateLimiter, analyticsRateLimiter } from "../middlewares/rateLimiter.middlewares.js";
import { checkUploadSwitch } from "../middlewares/opsGuards.middleware.js";

const router = Router()

const eventUploadFields = upload.fields([
    { name: "banner", maxCount: 1 },
    { name: "demoDocument", maxCount: 1 },
    { name: "paymentQrCode", maxCount: 1 }
])

router.route("/")
    .get(getAllEvents)
    .post(verifyJWT, blockRestricted, checkUploadSwitch, authorizeRoles("faculty", "admin"), uploadRateLimiter, eventUploadFields, createEvent)

router.route("/:id")
    .get(getEventById)
    .put(verifyJWT, blockRestricted, checkUploadSwitch, uploadRateLimiter, eventUploadFields, updateEvent)
    .delete(verifyJWT, deleteEvent)

router.route("/:id/export")
    .get(verifyJWT, exportEventData)

router.route("/:id/load-event-data")
    .post(verifyJWT, authorizeRoles("faculty", "principal", "admin", "student"), analyticsRateLimiter, loadEventDataToRedis)

router.route("/:id/event-day-data")
    .get(verifyJWT, getEventDayData)

router.route("/:id/toggle-rules")
    .patch(verifyJWT, toggleRulesVisibility)

router.route("/:id/coordinators")
    .post(verifyJWT, inviteCoordinator)
    .get(verifyJWT, getEventCoordinators)

router.route("/:id/coordinators/:coordinatorId")
    .delete(verifyJWT, removeCoordinator)

router.route("/:id/coordinators/:coordinatorId/permissions")
    .patch(verifyJWT, updateCoordinatorPermissions)

router.route("/:id/mentors")
    .get(getEventMentors)
    .post(verifyJWT, assignMentor)

router.route("/:id/mentors/:mentorId")
    .delete(verifyJWT, removeMentor)

router.route("/:id/ai-documents")
    .post(verifyJWT, blockRestricted, checkUploadSwitch, uploadRateLimiter, uploadPdf.single("document"), uploadEventDocument)

router.route("/:id/ai-sync")
    .post(verifyJWT, aiOpsRateLimiter, syncEventToAi)

export default router;