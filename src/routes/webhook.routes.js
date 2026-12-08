import express, { Router } from "express"
import { handleQStashNotification, handleLogFlushWebhook } from "../controllers/webhook.controllers.js"

const router = Router()

router.route("/notifications").post(
    express.raw({ type: "*/*", limit: "1mb" }),
    handleQStashNotification
)

router.route("/log-flush").post(
    express.raw({ type: "*/*", limit: "1mb" }),
    handleLogFlushWebhook
)

export default router