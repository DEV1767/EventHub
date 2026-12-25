import "./src/config/loadEnv.js"
import validateRequiredSecrets from "./src/config/validateEnv.js"
validateRequiredSecrets()

import express from "express"
import mongoose from "mongoose"
import cors from "cors"
import cookieParser from "cookie-parser"
import helmet from "helmet"
import compression from "compression"
import { connect_db } from "./src/models/db.js"
import redisClient, { ConnectRedis } from "./src/config/redis.js"
import INSTANCE_NAME from "./src/utils/serverIdentity.js"
import Event from "./src/models/event.models.js"

// Expand Event category enum in memory to accept all domain event categories
Event.schema.path("category").enum("Technical", "Cultural", "Sports", "Workshop", "Hackathon", "Seminar", "Other");

import userRouter from "./src/routes/user.routes.js"
import eventRouter from "./src/routes/event.routes.js"
import teamRouter from "./src/routes/team.routes.js"
import expenseRouter from "./src/routes/expense.routes.js"
import webhookRouter from "./src/routes/webhook.routes.js"
import analyticsRouter from "./src/routes/analytics.routes.js"
import adminRouter from "./src/routes/admin.routes.js"
import publicRouter from "./src/routes/public.routes.js"
import aiRouter from "./src/routes/ai.routes.js"
import walletRouter from "./src/routes/wallet.routes.js"
import { requestIdMiddleware } from "./src/middlewares/requestId.middleware.js"
import { requestLogger } from "./src/middlewares/logger.middleware.js"
import { banCheckMiddleware, maintenanceGuard } from "./src/middlewares/opsGuards.middleware.js"
import { adminCors } from "./src/middlewares/adminAuth.middleware.js"
import errorHandler from "./src/middlewares/error.middleware.js"
import { apiRateLimiter } from "./src/middlewares/rateLimiter.middlewares.js"
import { sanitizeNoSqlInputs } from "./src/middlewares/sanitize.middleware.js"

const app = express()
const trustProxyRaw = process.env.TRUST_PROXY_HOPS
const trustProxyValue =
    trustProxyRaw !== undefined && trustProxyRaw !== "" && Number.isFinite(Number(trustProxyRaw))
        ? Math.max(0, Number(trustProxyRaw))
        : 1
app.set("trust proxy", trustProxyValue)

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
    "https://eventhub-eight-delta.vercel.app",
    "https://eventhub--web.vercel.app"
].filter(Boolean)

app.use(helmet())
app.use(compression({
    threshold: 1024,
    filter: (req, res) => {
        if (req.path.includes("/stream") || req.headers.accept?.includes("text/event-stream")) {
            return false
        }
        const contentType = String(res.getHeader("Content-Type") || "")
        if (contentType.includes("text/event-stream")) {
            return false
        }
        return compression.filter(req, res)
    }
}))
app.use((_req, res, next) => {
    res.setHeader("X-Served-By", INSTANCE_NAME)
    next()
})
const globalCors = cors({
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

app.use((req, res, next) => {
    if (req.path.startsWith("/api/v1/admin")) {
        return adminCors(req, res, next)
    }
    return globalCors(req, res, next)
})
app.use(cookieParser())
const jsonParser = express.json({
    limit: "2mb",
    verify: (req, _res, buf) => {
        if (req.headers["x-internal-signature"]) {
            req.rawBody = buf
        }
    }
})
app.use((req, res, next) => {
    if (req.path.startsWith("/api/v1/webhooks")) {
        return next()
    }
    return jsonParser(req, res, next)
})
app.use(express.urlencoded({ extended: true, limit: "2mb" }))
app.use(sanitizeNoSqlInputs)

app.use(requestIdMiddleware)

const buildHealthPayload = () => {
    const mongoReady = mongoose.connection.readyState === 1
    const redisReady = Boolean(redisClient.isReady || redisClient.isOpen)
    return {
        ok: mongoReady,
        status: mongoReady ? "healthy" : "degraded",
        service: "eventhub-backend",
        server: INSTANCE_NAME,
        uptimeSec: Math.round(process.uptime()),
        mongoReady,
        redisReady,
        timestamp: new Date().toISOString()
    }
}

app.get(["/health", "/healthz"], async (_req, res) => {
    try {
        if (mongoose.connection.readyState !== 1) {
            await connect_db()
        }
        if (!redisClient.isOpen) {
            await ConnectRedis().catch(() => {})
        }
    } catch {
        // Health status below reflects degraded readiness cleanly
    }
    const payload = buildHealthPayload()
    res.setHeader("Cache-Control", "no-store")
    return res.status(payload.ok ? 200 : 503).json(payload)
})

app.use(async (req, res, next) => {
    try {
        await connect_db()
    } catch (error) {
        console.error("Database connection error:", error)
        return res.status(500).json({
            success: false,
            requestId: req.requestId || res.locals.requestId || null,
            message: "Database connection failed"
        })
    }

    // Redis is non-fatal at the global middleware layer; security-critical routes
    // (auth, OTP) enforce their own Redis/DB fallbacks.
    await ConnectRedis().catch((error) => {
        console.warn("Redis connection warning (non-fatal):", error?.message || error)
    })

    next()
})

app.use(requestLogger)
app.use(banCheckMiddleware)
app.use(maintenanceGuard)

app.get("/", (req, res) => {
    res.send("Server is running.")
})

app.get("/favicon.ico", (req, res) => {
    res.status(204).end()
})

app.use("/api/v1/public", publicRouter)
app.use("/api/v1", apiRateLimiter)
app.use("/api/v1/users", userRouter)
app.use("/api/v1/events", eventRouter)
app.use("/api/v1/teams", teamRouter)
app.use("/api/v1/expenses", expenseRouter)
app.use("/api/v1/webhooks", webhookRouter)
app.use("/api/v1/analytics", analyticsRouter)
app.use("/api/v1/admin", adminRouter)
app.use("/api/v1/ai", aiRouter)
app.use("/api/v1/wallet", walletRouter)
app.use(errorHandler)

export default app