import { Router } from "express"
import QRCode from "qrcode"
import { getPublicSystemStatus } from "../controllers/adminOps.controllers.js"
import { submitPublicInquiryHandler } from "../controllers/contactBooking.controllers.js"
import { submitIssueReport, submitAutoErrorReport } from "../controllers/issueReport.controllers.js"
import { apiRateLimiter, inquiryRateLimiter } from "../middlewares/rateLimiter.middlewares.js"
import { blockRestrictedIfLoggedIn } from "../middlewares/auth.middleware.js"
import { uploadImage } from "../middlewares/multer.middlewares.js"
import { verifyQrPayload } from "../utils/qr.js"
import { ApiError } from "../utils/apiHandler.js"

const router = Router()

router.get("/status", apiRateLimiter, getPublicSystemStatus)
router.post("/inquiries", inquiryRateLimiter, submitPublicInquiryHandler)
router.post("/bookings", inquiryRateLimiter, submitPublicInquiryHandler)
router.post("/book-call", inquiryRateLimiter, submitPublicInquiryHandler)
router.post("/issues", blockRestrictedIfLoggedIn, inquiryRateLimiter, uploadImage.single("screenshot"), submitIssueReport)
router.post("/issues/auto", blockRestrictedIfLoggedIn, inquiryRateLimiter, submitAutoErrorReport)

router.get("/qr-pass.png", apiRateLimiter, async (req, res, next) => {
    try {
        const { tid, reg, eid, exp, sig } = req.query || {}
        const verification = verifyQrPayload({
            tid: String(tid || ""),
            reg: String(reg || ""),
            eid: String(eid || ""),
            exp: exp !== undefined ? Number(exp) : undefined,
            sig: String(sig || "")
        })
        if (!verification.isValid) {
            return res.status(403).json({ success: false, message: "Invalid or expired QR pass signature" })
        }
        const pngBuffer = await QRCode.toBuffer(JSON.stringify(verification.data), {
            type: "png",
            errorCorrectionLevel: "M",
            margin: 2,
            width: 360,
            color: { dark: "#000000", light: "#ffffff" }
        })
        res.setHeader("Content-Type", "image/png")
        res.setHeader("Cache-Control", "public, max-age=300")
        return res.status(200).send(pngBuffer)
    } catch (err) {
        return next(new ApiError(500, "Failed to render QR pass"))
    }
})

if (process.env.NODE_ENV === "development" && !process.env.RENDER && !process.env.VERCEL) {
    router.get("/_test-500", () => {
        throw new ApiError(500, "Intentional dev 500 error for alert testing")
    })
}

export default router
