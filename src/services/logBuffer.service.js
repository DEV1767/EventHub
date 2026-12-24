import redisClient from "../config/redis.js"

export const LOG_BUFFER_KEY = "log:buffer"

const DEFAULT_BUFFER_MAX = 5000
const SHEDDING_PROBE_COOLDOWN_MS = 15000
const HIGH_WATER_RATIO = 0.8
const HIGH_WATER_COOLDOWN_MS = 30000
let highWaterFlushUntil = 0

let sheddingSuccessUntil = 0

export const getLogBufferMax = () => {
    const parsed = Number(process.env.LOG_BUFFER_MAX)
    return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : DEFAULT_BUFFER_MAX
}

export const getSuccessSampleRate = () => {
    const raw = process.env.LOG_SUCCESS_SAMPLE_RATE
    if (raw === undefined || raw === "") return 1
    const parsed = Number(raw)
    if (!Number.isFinite(parsed)) return 1
    return Math.min(1, Math.max(0, parsed))
}

export const getIgnoredRoutes = () => {
    const raw =
        process.env.LOG_IGNORE_ROUTES ??
        "/,/health,/healthz,/favicon.ico,/robots.txt,/api/v1/webhooks/log-flush,/api/v1/public/status"
    return raw
        .split(",")
        .map((item) => item.trim())
        .filter(Boolean)
}

export const shouldIgnoreRoute = (rawPath, routePattern) => {
    const ignored = getIgnoredRoutes()
    if (ignored.length === 0) return false

    const cleanRaw = String(rawPath || "").split("?")[0]
    const cleanPattern = String(routePattern || "")

    return ignored.some((rule) => {
        if (rule.endsWith("*")) {
            const prefix = rule.slice(0, -1)
            return cleanRaw.startsWith(prefix) || cleanPattern.startsWith(prefix)
        }
        return cleanRaw === rule || cleanPattern === rule
    })
}

export const NOISY_AUTH_ERROR_MESSAGES = [
    "Unauthorized request: No token provided",
    "Refresh token is missing"
]

const NOISY_AUTH_ERROR_SET = new Set(NOISY_AUTH_ERROR_MESSAGES.map((m) => m.toLowerCase()))

export const isNoisyAuthLog = ({ status, route, errorMessage } = {}) => {
    if (Number(status) !== 401) return false
    const cleanRoute = String(route || "").split("?")[0]
    if (cleanRoute.startsWith("/api/v1/admin")) return false
    const cleanMessage = String(errorMessage || "").trim().toLowerCase()
    return NOISY_AUTH_ERROR_SET.has(cleanMessage)
}

export const resetBufferSheddingState = () => {
    sheddingSuccessUntil = 0
}

export const pushRequestLogToBuffer = (entry) => {
    try {
        if (!entry || !redisClient.isOpen) return

        const isError = Number(entry.status) >= 400
        if (!isError) {
            if (Date.now() < sheddingSuccessUntil) {
                return
            }
            const sampleRate = getSuccessSampleRate()
            if (sampleRate <= 0 || (sampleRate < 1 && Math.random() > sampleRate)) {
                return
            }
        }

        const serialized = JSON.stringify(entry)
        const bufferMax = getLogBufferMax()

        redisClient
            .rPush(LOG_BUFFER_KEY, serialized)
            .then((newLen) => {
                if (typeof newLen === "number") {
                    if (newLen > bufferMax) {
                        const prev = sheddingSuccessUntil
                        sheddingSuccessUntil = Date.now() + SHEDDING_PROBE_COOLDOWN_MS
                        if (prev < Date.now()) {
                            redisClient.set("log:buffer:shedding", "1", { EX: 60 }).catch(() => {})
                        }
                    } else {
                        sheddingSuccessUntil = 0
                    }

                    const highWaterMark = Math.max(100, Math.floor(bufferMax * HIGH_WATER_RATIO))
                    if (newLen >= highWaterMark && highWaterFlushUntil < Date.now()) {
                        highWaterFlushUntil = Date.now() + HIGH_WATER_COOLDOWN_MS
                        import("./logFlush.service.js")
                            .then(({ flushLogBuffer }) => flushLogBuffer({ maxBatches: 4 }))
                            .catch(() => {})
                    }
                }
            })
            .catch(() => {})
    } catch {
        // Logging must never break or slow a request
    }
}

export default {
    LOG_BUFFER_KEY,
    getLogBufferMax,
    getSuccessSampleRate,
    getIgnoredRoutes,
    shouldIgnoreRoute,
    resetBufferSheddingState,
    pushRequestLogToBuffer
}
