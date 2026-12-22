const DEFAULT_ORIGINS = [
  "https://eventhub-47wh.onrender.com",
  "https://eventhub-zwpd.onrender.com"
];

const DEFAULT_ALLOWED_ORIGINS = [
  "https://eventhub--web.vercel.app",
  "https://eventhub-eight-delta.vercel.app",
  "https://eventhubadmin.vercel.app"
];

const RETRYABLE_GATEWAY_STATUSES = new Set([502, 503, 504]);
const STICKY_COOKIE_NAME = "eh_lb_node";
const KV_STATE_KEY = "eh:lb:auto_maintenance_v1";

const DEFAULT_AUTO_MAINT_CONFIG = {
  failureThreshold: 3,
  confirmationPeriodMs: 60 * 1000,
  recoveryThreshold: 2,
  healthCheckIntervalMs: 30 * 1000,
  durationMs: 12 * 60 * 60 * 1000
};

export function createInitialAutoMaintState() {
  return {
    autoMaintenance: false,
    consecutiveFailures: 0,
    consecutiveSuccesses: 0,
    firstFailureAt: null,
    activatedAt: null,
    maintenanceUntil: null,
    lastCheckedAt: 0,
    lastHealthyOrigin: null
  };
}

let inMemoryAutoMaintState = createInitialAutoMaintState();

export function getAutoMaintConfig(env = {}) {
  const posInt = (val, fallback) => {
    const n = Number(val);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
  };
  return {
    failureThreshold: posInt(env.AUTO_MAINT_FAILURE_THRESHOLD, DEFAULT_AUTO_MAINT_CONFIG.failureThreshold),
    confirmationPeriodMs: posInt(env.AUTO_MAINT_CONFIRMATION_MS, DEFAULT_AUTO_MAINT_CONFIG.confirmationPeriodMs),
    recoveryThreshold: posInt(env.AUTO_MAINT_RECOVERY_THRESHOLD, DEFAULT_AUTO_MAINT_CONFIG.recoveryThreshold),
    healthCheckIntervalMs: posInt(env.AUTO_MAINT_HEALTH_INTERVAL_MS, DEFAULT_AUTO_MAINT_CONFIG.healthCheckIntervalMs),
    durationMs: posInt(env.AUTO_MAINT_DURATION_MS, DEFAULT_AUTO_MAINT_CONFIG.durationMs)
  };
}

async function readAutoMaintState(env) {
  if (env?.MAINTENANCE_KV && typeof env.MAINTENANCE_KV.get === "function") {
    try {
      const raw = await env.MAINTENANCE_KV.get(KV_STATE_KEY, "json");
      if (raw && typeof raw === "object") {
        inMemoryAutoMaintState = { ...createInitialAutoMaintState(), ...raw };
        return inMemoryAutoMaintState;
      }
    } catch {
      // Fall back to isolate memory if KV read transiently fails
    }
  }
  return { ...inMemoryAutoMaintState };
}

async function writeAutoMaintState(env, nextState) {
  inMemoryAutoMaintState = { ...nextState };
  if (env?.MAINTENANCE_KV && typeof env.MAINTENANCE_KV.put === "function") {
    try {
      await env.MAINTENANCE_KV.put(KV_STATE_KEY, JSON.stringify(inMemoryAutoMaintState));
    } catch {
      // Keep isolate memory updated even if KV write fails
    }
  }
  return inMemoryAutoMaintState;
}

export function resetInMemoryAutoMaintState() {
  inMemoryAutoMaintState = createInitialAutoMaintState();
}

export function evaluateHealthTransition(state, anyHealthy, healthyOrigin, now, config) {
  const next = { ...createInitialAutoMaintState(), ...state, lastCheckedAt: now };

  if (anyHealthy) {
    next.lastHealthyOrigin = healthyOrigin || next.lastHealthyOrigin;
    next.consecutiveFailures = 0;
    next.firstFailureAt = null;

    if (next.autoMaintenance) {
      next.consecutiveSuccesses += 1;
      if (next.consecutiveSuccesses >= config.recoveryThreshold) {
        next.autoMaintenance = false;
        next.consecutiveSuccesses = 0;
        next.activatedAt = null;
        next.maintenanceUntil = null;
      }
    } else {
      next.consecutiveSuccesses = 0;
    }
    return next;
  }

  // Both upstreams failed health verification
  next.consecutiveSuccesses = 0;
  if (!next.firstFailureAt) {
    next.firstFailureAt = now;
  }
  next.consecutiveFailures += 1;

  const elapsedSinceFirstFailure = now - next.firstFailureAt;
  if (
    !next.autoMaintenance &&
    next.consecutiveFailures >= config.failureThreshold &&
    elapsedSinceFirstFailure >= config.confirmationPeriodMs
  ) {
    next.autoMaintenance = true;
    next.activatedAt = now;
    next.maintenanceUntil = now + config.durationMs;
  }

  return next;
}

function parseOrigins(raw, fallback) {
  const list = String(raw || "")
    .split(",")
    .map((u) => u.trim().replace(/\/+$/, ""))
    .filter((u) => /^https?:\/\//i.test(u));
  return list.length > 0 ? Array.from(new Set(list)) : fallback;
}

function buildCorsFallbackHeaders(request, env, extraHeaders = {}) {
  const allowed = parseOrigins(env.ALLOWED_ORIGINS, DEFAULT_ALLOWED_ORIGINS);
  const reqOrigin = (request.headers.get("Origin") || "").trim().replace(/\/+$/, "");
  const headers = new Headers({
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ...extraHeaders
  });
  if (reqOrigin && (allowed.includes(reqOrigin) || /^http:\/\/localhost(:\d+)?$/i.test(reqOrigin))) {
    headers.set("Access-Control-Allow-Origin", reqOrigin);
    headers.set("Access-Control-Allow-Credentials", "true");
    headers.set("Vary", "Origin");
  }
  return headers;
}

function getCookieValue(request, name) {
  const cookieHeader = request.headers.get("Cookie") || "";
  for (const part of cookieHeader.split(";")) {
    const [k, ...rest] = part.trim().split("=");
    if (k === name) return rest.join("=").trim();
  }
  return "";
}

function pickUpstreamOrder(origins, request) {
  if (origins.length <= 1) return { order: origins, chosenIdx: 0 };
  const rawIdx = getCookieValue(request, STICKY_COOKIE_NAME);
  const parsedIdx = rawIdx !== "" ? Number(rawIdx) : NaN;
  const startIdx =
    Number.isInteger(parsedIdx) && parsedIdx >= 0 && parsedIdx < origins.length
      ? parsedIdx
      : Math.floor(Math.random() * origins.length);
  return {
    order: [...origins.slice(startIdx), ...origins.slice(0, startIdx)],
    chosenIdx: startIdx
  };
}

function buildUpstreamRequest(requestClone, targetUrl) {
  const headers = new Headers(requestClone.headers);
  // Render routes virtual hosts using the HTTP Host header; remove browser's worker host so fetch() sets upstream host.
  headers.delete("host");
  headers.set("X-Forwarded-Host", new URL(requestClone.url).host);
  headers.set("X-Forwarded-Proto", "https");

  const init = {
    method: requestClone.method,
    headers,
    redirect: "manual"
  };

  if (requestClone.method !== "GET" && requestClone.method !== "HEAD") {
    init.body = requestClone.body;
  }

  return new Request(targetUrl, init);
}

async function fetchWithTimeout(req, timeoutMs, fetchImpl = fetch) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort("Upstream timeout"), timeoutMs);
  try {
    return await fetchImpl(req, { signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

function cloneResponseWithLbHeaders(upstreamRes, upstreamOrigin, failoverUsed, nodeIndex) {
  const headers = new Headers(upstreamRes.headers);
  headers.set("X-LB-Upstream", upstreamOrigin);
  if (failoverUsed) {
    headers.set("X-LB-Failover", "true");
  }

  // Ensure any upstream Set-Cookie targeting *.onrender.com binds host-only to the Load Balancer origin instead.
  if (typeof upstreamRes.headers.getSetCookie === "function") {
    const cookies = upstreamRes.headers.getSetCookie();
    if (cookies.length > 0) {
      headers.delete("Set-Cookie");
      for (const cookieStr of cookies) {
        const cleaned = cookieStr.replace(/;\s*Domain=[^;]+/gi, "");
        headers.append("Set-Cookie", cleaned);
      }
    }
  }

  if (Number.isInteger(nodeIndex) && nodeIndex >= 0) {
    headers.append(
      "Set-Cookie",
      `${STICKY_COOKIE_NAME}=${nodeIndex}; Path=/; Max-Age=86400; HttpOnly; Secure; SameSite=None`
    );
  }

  return new Response(upstreamRes.body, {
    status: upstreamRes.status,
    statusText: upstreamRes.statusText,
    headers
  });
}

export async function probeUpstreamsHealth(origins, timeoutMs, fetchImpl = fetch) {
  const checks = await Promise.all(
    origins.map(async (origin) => {
      const started = Date.now();
      try {
        const res = await fetchWithTimeout(
          new Request(`${origin}/healthz`, { method: "GET" }),
          Math.min(timeoutMs, 10000),
          fetchImpl
        );
        const latencyMs = Date.now() - started;
        let data = null;
        try {
          data = await res.json();
        } catch {
          data = null;
        }
        return {
          origin,
          ok: res.ok,
          status: res.status,
          latencyMs,
          server: res.headers.get("X-Served-By") || data?.server || null,
          mongoReady: data?.mongoReady ?? null,
          redisReady: data?.redisReady ?? null
        };
      } catch (err) {
        return {
          origin,
          ok: false,
          status: 503,
          latencyMs: Date.now() - started,
          error: err?.message || "Unreachable"
        };
      }
    })
  );
  const firstHealthy = checks.find((c) => c.ok) || null;
  return {
    checks,
    anyHealthy: Boolean(firstHealthy),
    healthyOrigin: firstHealthy?.origin || null
  };
}

export async function runHealthVerification(env, origins, timeoutMs, now = Date.now(), fetchImpl = fetch) {
  const config = getAutoMaintConfig(env);
  const currentState = await readAutoMaintState(env);
  const probe = await probeUpstreamsHealth(origins, timeoutMs, fetchImpl);
  const nextState = evaluateHealthTransition(
    currentState,
    probe.anyHealthy,
    probe.healthyOrigin,
    now,
    config
  );
  await writeAutoMaintState(env, nextState);
  return { state: nextState, probe };
}

function buildAutoMaintenanceStatusResponse(request, env, state) {
  return new Response(
    JSON.stringify({
      statusCode: 200,
      success: true,
      message: "Automatic maintenance active",
      data: {
        maintenance: true,
        autoMaintenance: true,
        manualMaintenance: false,
        razorpayEnabled: false,
        aiEnabled: false,
        uploadsEnabled: false,
        pausedEventIds: [],
        title: "We're temporarily unavailable.",
        message: "Our servers are experiencing an interruption. We're working to bring EventHub back.",
        maintenanceUntil: state.maintenanceUntil
      }
    }),
    {
      status: 200,
      headers: buildCorsFallbackHeaders(request, env, {
        "X-LB-Auto-Maintenance": "true"
      })
    }
  );
}

async function handleLbHealth(origins, timeoutMs, env, fetchImpl = fetch) {
  const { state, probe } = await runHealthVerification(env, origins, timeoutMs, Date.now(), fetchImpl);
  const checks = probe.checks;
  const anyHealthy = probe.anyHealthy;
  return new Response(
    JSON.stringify(
      {
        ok: anyHealthy,
        loadBalancer: "cloudflare-worker",
        healthyCount: checks.filter((c) => c.ok).length,
        totalCount: checks.length,
        autoMaintenance: state.autoMaintenance,
        consecutiveFailures: state.consecutiveFailures,
        consecutiveSuccesses: state.consecutiveSuccesses,
        maintenanceUntil: state.maintenanceUntil,
        upstreams: checks,
        timestamp: new Date().toISOString()
      },
      null,
      2
    ),
    {
      status: anyHealthy ? 200 : 503,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store"
      }
    }
  );
}

export default {
  async scheduled(_event, env) {
    const origins = parseOrigins(env.BACKEND_ORIGINS, DEFAULT_ORIGINS);
    const timeoutMs = Math.max(5000, Number(env.FAILOVER_TIMEOUT_MS) || 25000);
    await runHealthVerification(env, origins, timeoutMs, Date.now());
  },

  async fetch(request, env, ctx, fetchImpl = fetch) {
    const origins = parseOrigins(env.BACKEND_ORIGINS, DEFAULT_ORIGINS);
    const timeoutMs = Math.max(5000, Number(env.FAILOVER_TIMEOUT_MS) || 25000);
    const config = getAutoMaintConfig(env);
    const url = new URL(request.url);
    const now = Date.now();

    if (url.pathname === "/lb-health" && request.method === "GET") {
      return handleLbHealth(origins, timeoutMs, env, fetchImpl);
    }

    let maintState = await readAutoMaintState(env);

    // During active automatic maintenance, periodically re-verify backend health independently
    if (maintState.autoMaintenance && now - maintState.lastCheckedAt >= config.healthCheckIntervalMs) {
      const verification = await runHealthVerification(env, origins, timeoutMs, now, fetchImpl);
      maintState = verification.state;
    }

    // Serve independent automatic maintenance status so Frontend stays in maintenance even when both Render nodes are down
    if (maintState.autoMaintenance && url.pathname === "/api/v1/public/status" && request.method === "GET") {
      return buildAutoMaintenanceStatusResponse(request, env, maintState);
    }

    const { order: orderedOrigins } = pickUpstreamOrder(origins, request);
    let lastResponse = null;
    let lastError = null;

    for (let i = 0; i < orderedOrigins.length; i++) {
      const origin = orderedOrigins[i];
      const originIdx = origins.indexOf(origin);
      const hasMoreFallbacks = i < orderedOrigins.length - 1;
      const targetUrl = `${origin}${url.pathname}${url.search}`;

      try {
        // Clone before dispatching so fallback attempt still has unread request body stream (e.g. FormData/JSON).
        const reqAttempt = hasMoreFallbacks ? request.clone() : request;
        const upstreamReq = buildUpstreamRequest(reqAttempt, targetUrl);
        const res = await fetchWithTimeout(upstreamReq, timeoutMs, fetchImpl);

        if (RETRYABLE_GATEWAY_STATUSES.has(res.status) && hasMoreFallbacks) {
          lastResponse = res;
          try {
            await res.body?.cancel();
          } catch {}
          continue;
        }

        // At least one upstream responded cleanly (or with non-gateway status); reset failure streak if needed
        if (!RETRYABLE_GATEWAY_STATUSES.has(res.status) && (maintState.consecutiveFailures > 0 || maintState.autoMaintenance)) {
          const next = evaluateHealthTransition(maintState, true, origin, now, config);
          if (ctx?.waitUntil) {
            ctx.waitUntil(writeAutoMaintState(env, next));
          } else {
            await writeAutoMaintState(env, next);
          }
        }

        return cloneResponseWithLbHeaders(res, origin, i > 0, originIdx);
      } catch (err) {
        lastError = err;
        if (hasMoreFallbacks) continue;
      }
    }

    // Both upstreams failed for this request: run throttled /healthz verification (never trigger on 1 transient error)
    if (now - maintState.lastCheckedAt >= Math.min(config.healthCheckIntervalMs, 15000) || maintState.consecutiveFailures === 0) {
      const verification = await runHealthVerification(env, origins, timeoutMs, now, fetchImpl);
      maintState = verification.state;
      if (maintState.autoMaintenance && url.pathname === "/api/v1/public/status" && request.method === "GET") {
        return buildAutoMaintenanceStatusResponse(request, env, maintState);
      }
    }

    if (lastResponse) {
      const lastOrigin = orderedOrigins[orderedOrigins.length - 1];
      return cloneResponseWithLbHeaders(lastResponse, lastOrigin, true, origins.indexOf(lastOrigin));
    }

    return new Response(
      JSON.stringify({
        success: false,
        statusCode: 503,
        autoMaintenance: maintState.autoMaintenance,
        message: "All backend servers are temporarily waking up or unreachable. Please retry in a few seconds.",
        error: lastError?.message || "Upstream unavailable"
      }),
      {
        status: 503,
        headers: buildCorsFallbackHeaders(request, env)
      }
    );
  }
};
