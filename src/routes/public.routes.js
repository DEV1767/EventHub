import { Router } from "express"
import { getPublicSystemStatus } from "../controllers/adminOps.controllers.js"
import { submitPublicInquiryHandler } from "../controllers/contactBooking.controllers.js"
import { apiRateLimiter } from "../middlewares/rateLimiter.middlewares.js"
import { ApiError } from "../utils/apiHandler.js"

const router = Router()

router.get("/status", getPublicSystemStatus)
router.post("/inquiries", apiRateLimiter, submitPublicInquiryHandler)
router.post("/bookings", apiRateLimiter, submitPublicInquiryHandler)

if (process.env.NODE_ENV !== "production") {
    router.get("/_test-500", () => {
        throw new ApiError(500, "Intentional dev 500 error for alert testing")
    })
}

export default router
