import fs from "fs"
import dotenv from "dotenv"
dotenv.config()
if (fs.existsSync("/etc/secrets/.env")) {
    dotenv.config({ path: "/etc/secrets/.env" })
}
import validateRequiredSecrets from "./src/config/validateEnv.js"
validateRequiredSecrets()

import express from "express"
import cors from "cors"
import cookieParser from "cookie-parser"
import helmet from "helmet"
import { connect_db } from "./src/models/db.js"
import { ConnectRedis } from "./src/config/redis.js"
import Event from "./src/models/event.models.js"

// Expand Event category enum in memory to accept all domain event categories
Event.schema.path("category").enum("Technical", "Cultural", "Sports", "Workshop", "Hackathon", "Seminar", "Other");

import userRouter from "./src/routes/user.routes.js"
import eventRouter from "./src/routes/event.routes.js"
import teamRouter from "./src/routes/team.routes.js"
import expenseRouter from "./src/routes/expense.routes.js"
import webhookRouter from "./src/routes/webhook.routes.js"
import analyticsRouter from "./src/routes/analytics.routes.js"
import logRouter from "./src/routes/log.routes.js"
import aiRouter from "./src/routes/ai.routes.js"
import { requestLogger } from "./src/middlewares/logger.middleware.js"
import errorHandler from "./src/middlewares/error.middleware.js"
import { apiRateLimiter } from "./src/middlewares/rateLimiter.middlewares.js"
import { sanitizeNoSqlInputs } from "./src/middlewares/sanitize.middleware.js"

const app = express()
app.set("trust proxy", 1)

const envOrigins = (process.env.CORS_ORIGIN || "")
    .split(",")
    .map(origin => origin.trim().replace(/\/$/, ""))
    .filter(origin => origin && origin !== "*")

const isProd = process.env.NODE_ENV === "production"

const allowedOrigins = [
    ...envOrigins,
    ...(isProd ? [] : [
        "http://localhost:5173",
        "http://127.0.0.1:5173",
        "http://localhost:5174",
        "http://127.0.0.1:5174",
        "http://localhost:3000"
    ]),
    "https://eduhub-eta-coral.vercel.app",
    "https://eventhub-eight-delta.vercel.app"
].filter(Boolean)

app.use(helmet())
app.use(
    cors({
        origin: (origin, callback) => {
            const isLocalOrigin = !isProd && /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin || "")
            if (!origin || allowedOrigins.includes(origin) || isLocalOrigin) {
                callback(null, true)
            } else {
                callback(null, false)
            }
        },
        credentials: true
    })
)
app.use(cookieParser())
const jsonParser = express.json({
    limit: "50mb",
    verify: (req, _res, buf) => {
        req.rawBody = buf
    }
})
app.use((req, res, next) => {
    if (req.path.startsWith("/api/v1/webhooks")) {
        return next()
    }
    return jsonParser(req, res, next)
})
app.use(express.urlencoded({ extended: true, limit: "50mb" }))
app.use(sanitizeNoSqlInputs)

app.use(async (req, res, next) => {
    try {
        await connect_db()
        await ConnectRedis()
        next()
    } catch (error) {
        console.error("Database or Redis connection error:", error)
        return res.status(500).json({
            success: false,
            message: "Database or Redis connection failed"
        })
    }
})

app.use(requestLogger)

app.get("/", (req, res) => {
    res.send("Server is running.")
})

app.get("/favicon.ico", (req, res) => {
    res.status(204).end()
})

app.use("/api/v1", apiRateLimiter)
app.use("/api/v1/users", userRouter)
app.use("/api/v1/events", eventRouter)
app.use("/api/v1/teams", teamRouter)
app.use("/api/v1/expenses", expenseRouter)
app.use("/api/v1/webhooks", webhookRouter)
app.use("/api/v1/analytics", analyticsRouter)
app.use("/api/v1/admin/logs", logRouter)
app.use("/api/v1/ai", aiRouter)
app.use(errorHandler)

export default app