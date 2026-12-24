import { monitorEventLoopDelay } from "node:perf_hooks"
import redisClient, { ConnectRedis } from "../config/redis.js"
import INSTANCE_NAME from "../utils/serverIdentity.js"
import { getEffectiveServerLoadState, getOpsSnapshot } from "./opsConfig.service.js"

const elMonitor = monitorEventLoopDelay({ resolution: 20 })
try {
    elMonitor.enable()
} catch {
    // Fallback safely if unsupported
}

const SERVERS_SET_KEY = "lb:servers"
const SERVER_STATS_PREFIX = "lb:stats:"
const SERVER_RPM_PREFIX = "lb:rpm:"
const STATS_TTL_SEC = 2 * 60 * 60
const RPM_TTL_SEC = 15 * 60

let activeRequests = 0

// Batch Server Load writes in memory and flush to Redis at most once per 30s
const SERVER_LOAD_FLUSH_MS = 30000
let lastFlushAt = 0
let flushInFlight = false
const pendingLoad = {
    requests: 0,
    totalDurationMs: 0,
    status2xx: 0,
    status4xx: 0,
    status5xx: 0,
    errors: 0,
    byMinute: new Map()
}

const flushPendingServerLoad = () => {
    if (flushInFlight || pendingLoad.requests === 0 || !redisClient.isOpen) return
    flushInFlight = true
    lastFlushAt = Date.now()

    const batch = {
        requests: pendingLoad.requests,
        totalDurationMs: pendingLoad.totalDurationMs,
        status2xx: pendingLoad.status2xx,
        status4xx: pendingLoad.status4xx,
        status5xx: pendingLoad.status5xx,
        errors: pendingLoad.errors,
        byMinute: Array.from(pendingLoad.byMinute.entries())
    }
    pendingLoad.requests = 0
    pendingLoad.totalDurationMs = 0
    pendingLoad.status2xx = 0
    pendingLoad.status4xx = 0
    pendingLoad.status5xx = 0
    pendingLoad.errors = 0
    pendingLoad.byMinute.clear()

    const statsKey = `${SERVER_STATS_PREFIX}${INSTANCE_NAME}`
    const mem = process.memoryUsage()
    const rssMb = Math.round((mem.rss / (1024 * 1024)) * 10) / 10
    const heapMb = Math.round((mem.heapUsed / (1024 * 1024)) * 10) / 10
    const externalMb = Math.round((mem.external / (1024 * 1024)) * 10) / 10
    const elP95Ms = Math.round((Number(elMonitor.percentile(95) || 0) / 1e6) * 100) / 100
    const elMaxMs = Math.round((Number(elMonitor.max || 0) / 1e6) * 100) / 100
    const uptimeSec = Math.round(process.uptime())

    const multi = redisClient
        .multi()
        .sAdd(SERVERS_SET_KEY, INSTANCE_NAME)
        .expire(SERVERS_SET_KEY, STATS_TTL_SEC)
        .hIncrBy(statsKey, "requests", batch.requests)
        .hIncrByFloat(statsKey, "totalDurationMs", batch.totalDurationMs)
        .hSet(statsKey, {
            serverName: INSTANCE_NAME,
            lastRequestAt: new Date().toISOString(),
            memoryRssMb: String(rssMb),
            memoryHeapMb: String(heapMb),
            memoryExternalMb: String(externalMb),
            eventLoopDelayP95Ms: String(elP95Ms),
            eventLoopDelayMaxMs: String(elMaxMs),
            uptimeSec: String(uptimeSec),
            activeRequests: String(activeRequests)
        })
        .expire(statsKey, STATS_TTL_SEC)

    if (batch.status2xx > 0) multi.hIncrBy(statsKey, "status2xx", batch.status2xx)
    if (batch.status4xx > 0) multi.hIncrBy(statsKey, "status4xx", batch.status4xx)
    if (batch.status5xx > 0) multi.hIncrBy(statsKey, "status5xx", batch.status5xx)
    if (batch.errors > 0) multi.hIncrBy(statsKey, "errors", batch.errors)

    for (const [minuteBucket, counts] of batch.byMinute) {
        const rpmKey = `${SERVER_RPM_PREFIX}${INSTANCE_NAME}:${minuteBucket}`
        multi.hIncrBy(rpmKey, "requests", counts.requests)
        if (counts.errors > 0) multi.hIncrBy(rpmKey, "errors", counts.errors)
        multi.expire(rpmKey, RPM_TTL_SEC)
    }

    multi
        .exec()
        .catch(() => {})
        .finally(() => {
            flushInFlight = false
        })
}

// Lightweight fixed-size ring buffer for rolling 60s latency & 5xx detection (zero Redis overhead)
const RECENT_SAMPLE_LIMIT = 200
const recentSamples = new Array(RECENT_SAMPLE_LIMIT)
let recentSampleIdx = 0
let recentSampleCount = 0

const getOverloadThresholds = () => ({
    activeRequests: Math.max(10, Number(process.env.HIGH_TRAFFIC_ACTIVE_REQUESTS) || 80),
    p95Ms: Math.max(200, Number(process.env.HIGH_TRAFFIC_P95_MS) || 1500),
    eventLoopP95Ms: Math.max(20, Number(process.env.HIGH_TRAFFIC_EVENT_LOOP_P95_MS) || 100),
    errorRatePercent: Math.max(1, Number(process.env.HIGH_TRAFFIC_ERROR_RATE_PERCENT) || 10),
    rssMb: Math.max(128, Number(process.env.HIGH_TRAFFIC_RSS_MB) || 430),
    minSamples: Math.max(5, Number(process.env.HIGH_TRAFFIC_MIN_SAMPLES) || 20),
    windowMs: Math.max(10000, Number(process.env.HIGH_TRAFFIC_WINDOW_MS) || 60000)
})

export const getPublicOverloadSignal = () => {
    const thresholds = getOverloadThresholds()
    const now = Date.now()
    const cutoff = now - thresholds.windowMs

    const durations = []
    let error5xxCount = 0
    for (let i = 0; i < recentSampleCount; i++) {
        const s = recentSamples[i]
        if (s && s.ts >= cutoff) {
            durations.push(s.durationMs)
            if (s.status >= 500) error5xxCount += 1
        }
    }

    let p95Ms = 0
    if (durations.length > 0) {
        durations.sort((a, b) => a - b)
        p95Ms = durations[Math.min(durations.length - 1, Math.floor(durations.length * 0.95))]
    }
    const error5xxRate =
        durations.length >= thresholds.minSamples
            ? (error5xxCount / durations.length) * 100
            : 0
    const elP95Ms = Math.round((Number(elMonitor.percentile(95) || 0) / 1e6) * 100) / 100
    const rssMb = Math.round((process.memoryUsage().rss / (1024 * 1024)) * 10) / 10

    const reasons = []
    if (activeRequests >= thresholds.activeRequests) reasons.push("active_requests")
    if (durations.length >= thresholds.minSamples && p95Ms >= thresholds.p95Ms) reasons.push("p95_latency")
    if (durations.length >= thresholds.minSamples && error5xxRate >= thresholds.errorRatePercent) reasons.push("server_errors")
    if (elP95Ms >= thresholds.eventLoopP95Ms) reasons.push("event_loop_delay")
    if (rssMb >= thresholds.rssMb) reasons.push("memory_rss")

    return {
        highTraffic: reasons.length > 0,
        reasons
    }
}

export const incrementActiveRequests = () => {
    activeRequests += 1
}

export const decrementActiveRequests = () => {
    activeRequests = Math.max(0, activeRequests - 1)
}

export const recordServerRequestMetric = ({ status = 200, durationMs = 0 }) => {
    try {
        const statusNum = Number(status) || 200
        const dur = Math.max(0, Number(durationMs) || 0)
        const now = Date.now()
        recentSamples[recentSampleIdx] = { ts: now, status: statusNum, durationMs: dur }
        recentSampleIdx = (recentSampleIdx + 1) % RECENT_SAMPLE_LIMIT
        if (recentSampleCount < RECENT_SAMPLE_LIMIT) {
            recentSampleCount += 1
        }

        const { enabled } = getEffectiveServerLoadState()
        if (!enabled || !redisClient.isOpen) return

        pendingLoad.requests += 1
        pendingLoad.totalDurationMs += dur
        if (statusNum >= 200 && statusNum < 300) pendingLoad.status2xx += 1
        else if (statusNum >= 400 && statusNum < 500) pendingLoad.status4xx += 1
        else if (statusNum >= 500) pendingLoad.status5xx += 1
        if (statusNum >= 400) pendingLoad.errors += 1

        const minuteBucket = Math.floor(now / 60000)
        const existingBucket = pendingLoad.byMinute.get(minuteBucket) || { requests: 0, errors: 0 }
        existingBucket.requests += 1
        if (statusNum >= 400) existingBucket.errors += 1
        pendingLoad.byMinute.set(minuteBucket, existingBucket)

        if (now - lastFlushAt >= SERVER_LOAD_FLUSH_MS) {
            flushPendingServerLoad()
        }
    } catch {
        // Never allow telemetry to interfere with request handling
    }
}

export const getServerLoadOverview = async () => {
    const snapshot = await getOpsSnapshot(true)
    const trackingEnabled = Boolean(snapshot?.switches?.serverLoadEnabled)
    const trackingUntil = snapshot?.switches?.serverLoadUntil || null

    await ConnectRedis()
    let registeredServers = []
    if (redisClient.isOpen) {
        registeredServers = await redisClient.sMembers(SERVERS_SET_KEY).catch(() => [])
    }

    const serverNames = Array.from(new Set([INSTANCE_NAME, ...(registeredServers || [])])).sort()
    const currentBucket = Math.floor(Date.now() / 60000)

    const servers = await Promise.all(
        serverNames.map(async (name) => {
            const stats = redisClient.isOpen
                ? await redisClient.hGetAll(`${SERVER_STATS_PREFIX}${name}`).catch(() => ({}))
                : {}

            const rpmBuckets = []
            if (redisClient.isOpen) {
                for (let i = 0; i < 5; i++) {
                    rpmBuckets.push(
                        redisClient.hGetAll(`${SERVER_RPM_PREFIX}${name}:${currentBucket - i}`).catch(() => ({}))
                    )
                }
            }
            const rpmResults = await Promise.all(rpmBuckets)

            const rpm1m = Number(rpmResults?.[0]?.requests || 0)
            const rpm5m = rpmResults.reduce((acc, r) => acc + Number(r?.requests || 0), 0)
            const requests = Number(stats?.requests || 0)
            const errors = Number(stats?.errors || 0)
            const totalDurationMs = Number(stats?.totalDurationMs || 0)

            return {
                serverName: name,
                isCurrentResponder: name === INSTANCE_NAME,
                requests,
                errors,
                errorRate: requests > 0 ? Number(((errors / requests) * 100).toFixed(2)) : 0,
                avgLatencyMs: requests > 0 ? Math.round((totalDurationMs / requests) * 10) / 10 : 0,
                status2xx: Number(stats?.status2xx || 0),
                status4xx: Number(stats?.status4xx || 0),
                status5xx: Number(stats?.status5xx || 0),
                rpm1m,
                rpm5m,
                memoryRssMb: Number(stats?.memoryRssMb || (name === INSTANCE_NAME ? Math.round((process.memoryUsage().rss / (1024 * 1024)) * 10) / 10 : 0)),
                memoryHeapMb: Number(stats?.memoryHeapMb || (name === INSTANCE_NAME ? Math.round((process.memoryUsage().heapUsed / (1024 * 1024)) * 10) / 10 : 0)),
                memoryExternalMb: Number(stats?.memoryExternalMb || (name === INSTANCE_NAME ? Math.round((process.memoryUsage().external / (1024 * 1024)) * 10) / 10 : 0)),
                eventLoopDelayP95Ms: Number(stats?.eventLoopDelayP95Ms || 0),
                eventLoopDelayMaxMs: Number(stats?.eventLoopDelayMaxMs || 0),
                uptimeSec: Number(stats?.uptimeSec || (name === INSTANCE_NAME ? Math.round(process.uptime()) : 0)),
                activeRequests: Number(stats?.activeRequests || (name === INSTANCE_NAME ? activeRequests : 0)),
                lastRequestAt: stats?.lastRequestAt || null
            }
        })
    )

    const totalRequests = servers.reduce((acc, s) => acc + s.requests, 0)
    const totalErrors = servers.reduce((acc, s) => acc + s.errors, 0)
    const totalRpm1m = servers.reduce((acc, s) => acc + s.rpm1m, 0)

    const withShare = servers.map((s) => ({
        ...s,
        loadPercent: totalRequests > 0 ? Number(((s.requests / totalRequests) * 100).toFixed(1)) : 0,
        recentSharePercent: totalRpm1m > 0 ? Number(((s.rpm1m / totalRpm1m) * 100).toFixed(1)) : 0
    }))

    return {
        trackingEnabled,
        trackingUntil,
        respondedByServer: INSTANCE_NAME,
        summary: {
            serverCount: withShare.length,
            totalRequests,
            totalErrors,
            totalRpm1m
        },
        servers: withShare,
        dataAsOf: new Date().toISOString()
    }
}

export const clearServerLoadMetrics = async () => {
    await ConnectRedis()
    if (!redisClient.isOpen) return { cleared: 0 }

    const serverNames = await redisClient.sMembers(SERVERS_SET_KEY).catch(() => [])
    const keysToDelete = [SERVERS_SET_KEY]
    const currentBucket = Math.floor(Date.now() / 60000)

    for (const name of serverNames || []) {
        keysToDelete.push(`${SERVER_STATS_PREFIX}${name}`)
        for (let i = 0; i <= 15; i++) {
            keysToDelete.push(`${SERVER_RPM_PREFIX}${name}:${currentBucket - i}`)
        }
    }

    const deleted = await redisClient.del(keysToDelete).catch(() => 0)
    return { cleared: deleted }
}
