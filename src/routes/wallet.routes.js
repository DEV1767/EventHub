import { Router } from "express"
import {
    getMyWallet,
    createWalletRechargeOrder,
    verifyWalletRecharge,
    unlockEventTeamsWithWallet
} from "../controllers/wallet.controllers.js"
import { verifyJWT, authorizeRoles, blockRestricted } from "../middlewares/auth.middleware.js"
import { paymentRateLimiter } from "../middlewares/rateLimiter.middlewares.js"

const router = Router()

router.use(verifyJWT)

router.route("/me")
    .get(authorizeRoles("faculty", "principal", "admin"), getMyWallet)

router.route("/recharge/order")
    .post(blockRestricted, authorizeRoles("faculty", "principal", "admin"), paymentRateLimiter, createWalletRechargeOrder)

router.route("/recharge/verify")
    .post(blockRestricted, authorizeRoles("faculty", "principal", "admin"), paymentRateLimiter, verifyWalletRecharge)

router.route("/events/:eventId/unlock")
    .post(blockRestricted, authorizeRoles("faculty", "principal", "admin"), paymentRateLimiter, unlockEventTeamsWithWallet)

export default router
