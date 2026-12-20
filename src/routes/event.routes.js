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
import { verifyJWT, authorizeRoles, blockRestricted, blockRestrictedIfLoggedIn } from "../middlewares/auth.middleware.js";
import { upload, uploadPdf } from "../middlewares/multer.middlewares.js"
import { uploadRateLimiter, aiOpsRateLimiter, analyticsRateLimiter, authRateLimiter } from "../middlewares/rateLimiter.middlewares.js";
import { checkUploadSwitch } from "../middlewares/opsGuards.middleware.js";

const router = Router()

const eventUploadFields = upload.fields([
    { name: "banner", maxCount: 1 },
    { name: "demoDocument", maxCount: 1 },
    { name: "rulebookDocument", maxCount: 1 },
    { name: "paymentQrCode", maxCount: 1 }
])

router.route("/")
    .get(getAllEvents)
    .post(verifyJWT, blockRestricted, checkUploadSwitch, authorizeRoles("organiser", "admin"), uploadRateLimiter, eventUploadFields, createEvent)

router.route("/:id")
    .get(blockRestrictedIfLoggedIn, getEventById)
    .put(verifyJWT, blockRestricted, authorizeRoles("organiser", "admin"), checkUploadSwitch, uploadRateLimiter, eventUploadFields, updateEvent)
    .delete(verifyJWT, blockRestricted, authorizeRoles("organiser", "admin"), deleteEvent)

router.route("/:id/export")
    .get(verifyJWT, analyticsRateLimiter, exportEventData)

router.route("/:id/load-event-data")
    .post(verifyJWT, authorizeRoles("organiser", "admin", "student"), analyticsRateLimiter, loadEventDataToRedis)

router.route("/:id/event-day-data")
    .get(verifyJWT, getEventDayData)

router.route("/:id/toggle-rules")
    .patch(verifyJWT, blockRestricted, toggleRulesVisibility)

router.route("/:id/coordinators")
    .post(verifyJWT, blockRestricted, authRateLimiter, inviteCoordinator)
    .get(verifyJWT, getEventCoordinators)

router.route("/:id/coordinators/:coordinatorId")
    .delete(verifyJWT, blockRestricted, authRateLimiter, removeCoordinator)

router.route("/:id/coordinators/:coordinatorId/permissions")
    .patch(verifyJWT, blockRestricted, authRateLimiter, updateCoordinatorPermissions)

router.route("/:id/mentors")
    .get(blockRestrictedIfLoggedIn, getEventMentors)
    .post(verifyJWT, blockRestricted, authRateLimiter, assignMentor)

router.route("/:id/mentors/:mentorId")
    .delete(verifyJWT, blockRestricted, authRateLimiter, removeMentor)

router.route("/:id/ai-documents")
    .post(verifyJWT, blockRestricted, checkUploadSwitch, uploadRateLimiter, uploadPdf.single("document"), uploadEventDocument)

router.route("/:id/ai-sync")
    .post(verifyJWT, blockRestricted, aiOpsRateLimiter, syncEventToAi)

export default router;