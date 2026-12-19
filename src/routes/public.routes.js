import { Router } from "express"
import { getPublicSystemStatus } from "../controllers/adminOps.controllers.js"
import { submitPublicInquiryHandler } from "../controllers/contactBooking.controllers.js"
import { apiRateLimiter, inquiryRateLimiter } from "../middlewares/rateLimiter.middlewares.js"
import { ApiError } from "../utils/apiHandler.js"

const router = Router()

router.get("/status", apiRateLimiter, getPublicSystemStatus)
router.post("/inquiries", inquiryRateLimiter, submitPublicInquiryHandler)
router.post("/bookings", inquiryRateLimiter, submitPublicInquiryHandler)

if (process.env.NODE_ENV !== "production") {
    router.get("/_test-500", () => {
        throw new ApiError(500, "Intentional dev 500 error for alert testing")
    })
}

export default router
