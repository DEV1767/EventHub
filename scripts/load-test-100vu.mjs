const TARGET_URL = (process.env.TARGET_URL || "https://eventhub-47wh.onrender.com").replace(/\/+$/, "")
const VUS = Math.max(1, Number(process.env.VUS || 100))
const ITERATIONS_PER_VU = Math.max(1, Number(process.env.ITERATIONS || 12))
const REQUEST_TIMEOUT_MS = Number(process.env.TIMEOUT_MS || 30000)

const percentile = (sorted, p) => {
    if (sorted.length === 0) return 0
    const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
    return Number(sorted[idx].toFixed(1))
}

const summarizeLatencies = (arr) => {
    const sorted = [...arr].sort((a, b) => a - b)
    const sum = sorted.reduce((acc, v) => acc + v, 0)
    return {
        count: sorted.length,
        min: sorted.length ? Number(sorted[0].toFixed(1)) : 0,
        avg: sorted.length ? Number((sum / sorted.length).toFixed(1)) : 0,
        p50: percentile(sorted, 50),
        p90: percentile(sorted, 90),
        p95: percentile(sorted, 95),
        p99: percentile(sorted, 99),
        max: sorted.length ? Number(sorted[sorted.length - 1].toFixed(1)) : 0
    }
}

async function timedGet(path) {
    const t0 = performance.now()
    try {
        const res = await fetch(`${TARGET_URL}${path}`, {
            method: "GET",
            headers: { Accept: "application/json" },
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
        })
        await res.arrayBuffer()
        const ms = performance.now() - t0
        return {
            ok: res.ok,
            status: res.status,
            ms,
            rateLimitRemaining: res.headers.get("ratelimit-remaining"),
            error: null
        }
    } catch (err) {
        return {
            ok: false,
            status: 0,
            ms: performance.now() - t0,
            rateLimitRemaining: null,
            error: err?.name === "TimeoutError" ? "timeout" : (err?.message || "network_error")
        }
    }
}

async function runLoadTest() {
    console.log(`=== Preflight / Wake-Up Check (${TARGET_URL}) ===`)
    const rootProbe = await timedGet("/")
    console.log(`  GET / -> status=${rootProbe.status}, latency=${rootProbe.ms.toFixed(1)}ms${rootProbe.error ? ` (${rootProbe.error})` : ""}`)

    const listT0 = performance.now()
    let eventIds = []
    let eventsStatus = 0
    try {
        const listRes = await fetch(`${TARGET_URL}/api/v1/events`, {
            headers: { Accept: "application/json" },
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
        })
        eventsStatus = listRes.status
        const body = await listRes.json().catch(() => ({}))
        const list = Array.isArray(body?.data?.events) ? body.data.events : []
        eventIds = list.slice(0, 5).map((e) => String(e._id)).filter(Boolean)
        console.log(
            `  GET /api/v1/events -> status=${eventsStatus}, latency=${(performance.now() - listT0).toFixed(1)}ms, eventsFound=${list.length}, sampleIds=${eventIds.length}`
        )
    } catch (err) {
        console.log(`  GET /api/v1/events probe failed: ${err?.message || err}`)
    }

    const endpoints = [
        { name: "GET /api/v1/events", path: "/api/v1/events", weight: 6 },
        ...(eventIds.length > 0
            ? eventIds.map((id, idx) => ({
                  name: "GET /api/v1/events/:id",
                  path: `/api/v1/events/${id}`,
                  weight: idx === 0 ? 2 : 1
              }))
            : []),
        { name: "GET /", path: "/", weight: 1 }
    ]

    const weightedPool = []
    for (const ep of endpoints) {
        for (let i = 0; i < ep.weight; i++) weightedPool.push(ep)
    }

    console.log(`\n=== Running ${VUS} Concurrent Virtual Users x ${ITERATIONS_PER_VU} iterations (${VUS * ITERATIONS_PER_VU} total requests) ===`)
    const statusCounts = new Map()
    const errorCounts = new Map()
    const allLatencies = []
    const byEndpoint = new Map()
    let lastRateLimitRemaining = null

    const suiteT0 = performance.now()

    const vuTasks = Array.from({ length: VUS }, async (_, vuIndex) => {
        for (let iter = 0; iter < ITERATIONS_PER_VU; iter++) {
            const target = weightedPool[(vuIndex + iter) % weightedPool.length]
            const result = await timedGet(target.path)

            allLatencies.push(result.ms)
            statusCounts.set(result.status, (statusCounts.get(result.status) || 0) + 1)
            if (result.error) {
                errorCounts.set(result.error, (errorCounts.get(result.error) || 0) + 1)
            }
            if (result.rateLimitRemaining !== null) {
                lastRateLimitRemaining = result.rateLimitRemaining
            }

            if (!byEndpoint.has(target.name)) {
                byEndpoint.set(target.name, { latencies: [], ok: 0, fail: 0 })
            }
            const bucket = byEndpoint.get(target.name)
            bucket.latencies.push(result.ms)
            if (result.ok) bucket.ok += 1
            else bucket.fail += 1
        }
    })

    await Promise.all(vuTasks)

    const totalDurationSec = (performance.now() - suiteT0) / 1000
    const totalRequests = allLatencies.length
    const okCount = Array.from(statusCounts.entries())
        .filter(([st]) => st >= 200 && st < 300)
        .reduce((sum, [, cnt]) => sum + cnt, 0)
    const rps = totalRequests / totalDurationSec

    console.log("\n=== 100-VU Load Test Summary ===")
    console.log(`  Target:               ${TARGET_URL}`)
    console.log(`  Virtual Users (VUs):  ${VUS} concurrent`)
    console.log(`  Total Requests:       ${totalRequests}`)
    console.log(`  Duration:             ${totalDurationSec.toFixed(2)}s`)
    console.log(`  Throughput (RPS):     ${rps.toFixed(2)} req/s`)
    console.log(`  Success (2xx):        ${okCount}/${totalRequests} (${((okCount / totalRequests) * 100).toFixed(2)}%)`)
    console.log(`  Status Codes:         ${JSON.stringify(Object.fromEntries(statusCounts))}`)
    if (errorCounts.size > 0) {
        console.log(`  Network/Timeouts:     ${JSON.stringify(Object.fromEntries(errorCounts))}`)
    }
    if (lastRateLimitRemaining !== null) {
        console.log(`  RateLimit-Remaining:  ${lastRateLimitRemaining}`)
    }

    const overallStats = summarizeLatencies(allLatencies)
    console.log(`  Overall Latency (ms): min=${overallStats.min} avg=${overallStats.avg} p50=${overallStats.p50} p90=${overallStats.p90} p95=${overallStats.p95} p99=${overallStats.p99} max=${overallStats.max}`)

    console.log("\n=== Per-Endpoint Breakdown ===")
    for (const [name, data] of byEndpoint.entries()) {
        const s = summarizeLatencies(data.latencies)
        console.log(
            `  ${name.padEnd(24)} ok=${data.ok} fail=${data.fail} | avg=${s.avg}ms p50=${s.p50}ms p95=${s.p95}ms p99=${s.p99}ms max=${s.max}ms`
        )
    }

    if (okCount === 0) {
        process.exitCode = 1
    }
}

runLoadTest()
