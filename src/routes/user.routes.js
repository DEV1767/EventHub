import { Router } from "express"
import {
    sendRegistrationOTP,
    verifyRegistrationOTP,
    registerUser,
    registerOrganiser,
    loginUser,
    logoutUser,
    refreshAccessToken,
    getCurrentUser,
    updateUserProfile,
    updateProfilePicture,
    updateIdCard,
    changeCurrentPassword,
    forgotPassword,
    resetPassword,
    sendPasswordResetOtp,
    resetPasswordWithOtp,
    onboardCoordinator,
    createPrivilegedUser,
    updateNoticeState
} from "../controllers/user.controllers.js"
import { verifyJWT, authorizeRoles, blockRestricted } from "../middlewares/auth.middleware.js"
import { uploadImage, uploadImageOrPdf } from "../middlewares/multer.middlewares.js"
import { loginRateLimiter, authRateLimiter, otpSendRateLimiter, uploadRateLimiter } from "../middlewares/rateLimiter.middlewares.js"
import { checkUploadSwitch } from "../middlewares/opsGuards.middleware.js"

const router = Router()

router.route("/send-otp").post(otpSendRateLimiter, sendRegistrationOTP)
router.route("/verify-otp").post(authRateLimiter, verifyRegistrationOTP)
router.route("/register").post(authRateLimiter, registerUser)
router.route("/register-organiser").post(authRateLimiter, checkUploadSwitch, uploadRateLimiter, uploadImageOrPdf.single("idProof"), registerOrganiser)
router.route("/login").post(loginRateLimiter, loginUser)
router.route("/refresh-token").post(authRateLimiter, refreshAccessToken)
router.route("/forgot-password").post(authRateLimiter, forgotPassword)
router.route("/reset-password/:token").post(authRateLimiter, resetPassword)
router.route("/forgot-password-otp").post(otpSendRateLimiter, sendPasswordResetOtp)
router.route("/reset-password-otp").post(authRateLimiter, resetPasswordWithOtp)

router.route("/logout").post(verifyJWT, logoutUser)
router.route("/me").get(verifyJWT, getCurrentUser)
router.route("/notices/state").patch(verifyJWT, authRateLimiter, updateNoticeState)
router.route("/profile").patch(verifyJWT, blockRestricted, authRateLimiter, updateUserProfile)
router.route("/avatar").patch(verifyJWT, blockRestricted, checkUploadSwitch, uploadRateLimiter, uploadImage.single("profilePicture"), updateProfilePicture)
router.route("/id-card").patch(verifyJWT, blockRestricted, checkUploadSwitch, uploadRateLimiter, uploadImageOrPdf.single("idCard"), updateIdCard)
router.route("/change-password").post(verifyJWT, authRateLimiter, changeCurrentPassword)
router.route("/onboard-coordinator").post(verifyJWT, authRateLimiter, onboardCoordinator)
router.route("/admin/staff").post(verifyJWT, blockRestricted, authorizeRoles("admin"), authRateLimiter, createPrivilegedUser)

export default router