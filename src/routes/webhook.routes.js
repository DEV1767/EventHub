import express, { Router } from "express"
import { handleQStashNotification } from "../controllers/webhook.controllers.js"

const router = Router()

router.route("/notifications").post(
    express.raw({ type: "*/*", limit: "1mb" }),
    handleQStashNotification
)

export default router