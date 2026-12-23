import { Router } from "express"
import {
    submitPurchaseRequest,
    decidePreApprovalRequest,
    uploadBillForApprovedRequest,
    submitExpenseClaim,
    getEventExpenses,
    getApproverQueue,
    approveOrRejectExpense,
    settleExpensePayment,
    updateExpenseOcrData,
    runExpenseOcrNow,
    getExpenseById,
    getExpenseSettlementBankDetails,
    deleteRejectedExpense,
    getMySavedPayoutDetails,
    getExpenseBillDocument
} from "../controllers/expense.controllers.js"
import { verifyJWT, authorizeRoles, verifyInternalSignatureOrAdmin, blockRestricted } from "../middlewares/auth.middleware.js"
import { uploadBillPdf } from "../middlewares/multer.middlewares.js"
import { authRateLimiter, uploadRateLimiter, paymentRateLimiter } from "../middlewares/rateLimiter.middlewares.js"
import { checkUploadSwitch } from "../middlewares/opsGuards.middleware.js"


const router = Router()

router.route("/events/:eventId/purchase-request")
    .post(verifyJWT, blockRestricted, authRateLimiter, submitPurchaseRequest)

router.route("/events/:eventId/claim")
    .post(verifyJWT, blockRestricted, checkUploadSwitch, uploadRateLimiter, uploadBillPdf.single("bill"), submitExpenseClaim)

router.route("/:expenseId/pre-approval")
    .patch(verifyJWT, blockRestricted, authorizeRoles("organiser", "admin"), paymentRateLimiter, decidePreApprovalRequest)

router.route("/:expenseId/upload-bill")
    .post(verifyJWT, blockRestricted, checkUploadSwitch, uploadRateLimiter, uploadBillPdf.single("bill"), uploadBillForApprovedRequest)

router.route("/events/:eventId/expenses")
    .get(verifyJWT, getEventExpenses)

router.route("/my-payout-details")
    .get(verifyJWT, getMySavedPayoutDetails)

router.route("/approver-queue")
    .get(verifyJWT, authorizeRoles("organiser", "admin"), getApproverQueue)

router.route("/:expenseId")
    .get(verifyJWT, getExpenseById)
    .delete(verifyJWT, blockRestricted, paymentRateLimiter, deleteRejectedExpense)

router.route("/:expenseId/decision")
    .patch(verifyJWT, blockRestricted, authorizeRoles("organiser", "admin"), paymentRateLimiter, approveOrRejectExpense)

router.route("/:expenseId/settle")
    .patch(verifyJWT, blockRestricted, authorizeRoles("organiser", "admin"), paymentRateLimiter, settleExpensePayment)

router.route("/:expenseId/ocr")
    .patch(verifyInternalSignatureOrAdmin, updateExpenseOcrData)

router.route("/:expenseId/run-ocr")
    .post(verifyJWT, blockRestricted, authorizeRoles("admin"), paymentRateLimiter, runExpenseOcrNow)

router.route("/:expenseId/bill")
    .get(verifyJWT, getExpenseBillDocument)

router.route("/:expenseId/settlement-bank")
    .get(verifyJWT, getExpenseSettlementBankDetails)

export default router