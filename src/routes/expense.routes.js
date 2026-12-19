import { Router } from "express"
import {
    submitExpenseClaim,
    getEventExpenses,
    getApproverQueue,
    approveOrRejectExpense,
    settleExpensePayment,
    updateExpenseOcrData,
    getExpenseById,
    getExpenseSettlementBankDetails
} from "../controllers/expense.controllers.js"
import { verifyJWT, authorizeRoles, verifyInternalSignatureOrAdmin, blockRestricted } from "../middlewares/auth.middleware.js"
import { uploadImageOrPdf } from "../middlewares/multer.middlewares.js"
import { uploadRateLimiter, paymentRateLimiter } from "../middlewares/rateLimiter.middlewares.js"
import { checkUploadSwitch } from "../middlewares/opsGuards.middleware.js"


const router = Router()

router.route("/events/:eventId/claim")
    .post(verifyJWT, blockRestricted, checkUploadSwitch, uploadRateLimiter, uploadImageOrPdf.single("bill"), submitExpenseClaim)

router.route("/events/:eventId/expenses")
    .get(verifyJWT, getEventExpenses)

router.route("/approver-queue")
    .get(verifyJWT, authorizeRoles("faculty", "principal", "admin"), getApproverQueue)

router.route("/:expenseId")
    .get(verifyJWT, getExpenseById)

router.route("/:expenseId/decision")
    .patch(verifyJWT, blockRestricted, authorizeRoles("faculty", "principal", "admin"), approveOrRejectExpense)

router.route("/:expenseId/settle")
    .patch(verifyJWT, blockRestricted, authorizeRoles("faculty", "principal", "admin"), paymentRateLimiter, settleExpensePayment)

router.route("/:expenseId/ocr")
    .patch(verifyInternalSignatureOrAdmin, updateExpenseOcrData)

router.route("/:expenseId/settlement-bank")
    .get(verifyJWT, getExpenseSettlementBankDetails)

export default router