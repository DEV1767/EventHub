import { Router } from "express"
import {
    createTeamRazorpayOrder,
    registerTeam,
    getMyRegistrations,
    getEventTeams,
    verifyPayment,
    checkInTeam,
    submitTeamPresentation,
    reviewTeamSubmission,
    sendShortlistEmails,
    submitFinalPayment,
    verifyFinalPayment,
    getTeamQrPass,
    verifyQrCheckIn,
    claimMealPass,
    getMealStats,
    toggleMealSlot,
    toggleEventMealDistribution,
    resendTeamHallPass,
    getTeamWinnerBankDetails
} from "../controllers/team.controllers.js"
import { verifyJWT, blockRestricted } from "../middlewares/auth.middleware.js"
import { upload, uploadImageOrPdf } from "../middlewares/multer.middlewares.js"
import { uploadRateLimiter, registerRateLimiter, paymentRateLimiter, bulkEmailRateLimiter, scannerRateLimiter } from "../middlewares/rateLimiter.middlewares.js"
import { checkEventRegistrationSwitch, checkUploadSwitch } from "../middlewares/opsGuards.middleware.js"

const router = Router()

router.route("/events/:eventId/razorpay-order")
    .post(verifyJWT, blockRestricted, paymentRateLimiter, createTeamRazorpayOrder)

router.route("/events/:eventId/register")
    .post(
        verifyJWT,
        blockRestricted,
        checkEventRegistrationSwitch,
        checkUploadSwitch,
        registerRateLimiter,
        upload.fields([
            { name: "leaderIdCard", maxCount: 1 },
            { name: "paymentScreenshot", maxCount: 1 },
            { name: "submissionDocument", maxCount: 1 }
        ]),
        registerTeam
    )

router.route("/my-registrations")
    .get(verifyJWT, getMyRegistrations)

router.route("/events/:eventId/teams")
    .get(verifyJWT, getEventTeams)

router.route("/:teamId/verify-payment")
    .patch(verifyJWT, blockRestricted, paymentRateLimiter, verifyPayment)

router.route("/:teamId/submit-ppt")
    .patch(verifyJWT, blockRestricted, registerRateLimiter, submitTeamPresentation)

router.route("/:teamId/check-in")
    .patch(verifyJWT, blockRestricted, scannerRateLimiter, checkInTeam)

router.route("/:teamId/review-submission")
    .patch(verifyJWT, blockRestricted, reviewTeamSubmission)

router.route("/events/:eventId/send-shortlist-emails")
    .post(verifyJWT, blockRestricted, bulkEmailRateLimiter, sendShortlistEmails)

router.route("/:teamId/final-payment")
    .post(verifyJWT, blockRestricted, checkUploadSwitch, paymentRateLimiter, uploadImageOrPdf.single("paymentScreenshot"), submitFinalPayment)

router.route("/:teamId/verify-final-payment")
    .patch(verifyJWT, blockRestricted, paymentRateLimiter, verifyFinalPayment)

router.route("/:teamId/qr-pass")
    .get(verifyJWT, getTeamQrPass)

router.route("/:teamId/resend-hall-pass")
    .post(verifyJWT, blockRestricted, registerRateLimiter, resendTeamHallPass)

router.route("/:teamId/winner-bank")
    .get(verifyJWT, getTeamWinnerBankDetails)

router.route("/verify-qr-checkin")
    .post(verifyJWT, blockRestricted, scannerRateLimiter, verifyQrCheckIn)

router.route("/claim-meal-pass")
    .post(verifyJWT, blockRestricted, scannerRateLimiter, claimMealPass)

router.route("/events/:eventId/meal-stats/:slotId")
    .get(verifyJWT, getMealStats)

router.route("/events/:eventId/meal-slots/:slotId/toggle")
    .patch(verifyJWT, blockRestricted, toggleMealSlot)

router.route("/events/:eventId/meal-distribution/toggle")
    .patch(verifyJWT, blockRestricted, toggleEventMealDistribution)

export default router