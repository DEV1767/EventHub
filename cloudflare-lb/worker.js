const DEFAULT_ORIGINS = [
  "https://eventhub-47wh.onrender.com",
  "https://eventhub-zwpd.onrender.com"
];

const DEFAULT_ALLOWED_ORIGINS = [
  "https://eventhub-eight-delta.vercel.app",
  "https://eventhubadmin.vercel.app"
];

const RETRYABLE_GATEWAY_STATUSES = new Set([502, 503, 504]);

function parseOrigins(raw, fallback) {
  const list = String(raw || "")
    .split(",")
    .map((u) => u.trim().replace(/\/+$/, ""))
    .filter((u) => /^https?:\/\//i.test(u));
  return list.length > 0 ? Array.from(new Set(list)) : fallback;
}

function buildCorsFallbackHeaders(request, env) {
  const allowed = parseOrigins(env.ALLOWED_ORIGINS, DEFAULT_ALLOWED_ORIGINS);
  const reqOrigin = (request.headers.get("Origin") || "").trim().replace(/\/+$/, "");
  const headers = new Headers({
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store"
  });
  if (reqOrigin && (allowed.includes(reqOrigin) || /^http:\/\/localhost(:\d+)?$/i.test(reqOrigin))) {
    headers.set("Access-Control-Allow-Origin", reqOrigin);
    headers.set("Access-Control-Allow-Credentials", "true");
    headers.set("Vary", "Origin");
  }
  return headers;
}

const STICKY_COOKIE_NAME = "eh_lb_node";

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

async function fetchWithTimeout(req, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort("Upstream timeout"), timeoutMs);
  try {
    return await fetch(req, { signal: controller.signal });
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

async function handleLbHealth(origins, timeoutMs) {
  const checks = await Promise.all(
    origins.map(async (origin) => {
      const started = Date.now();
      try {
        const res = await fetchWithTimeout(
          new Request(`${origin}/healthz`, { method: "GET" }),
          Math.min(timeoutMs, 10000)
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

  const anyHealthy = checks.some((c) => c.ok);
  return new Response(
    JSON.stringify(
      {
        ok: anyHealthy,
        loadBalancer: "cloudflare-worker",
        healthyCount: checks.filter((c) => c.ok).length,
        totalCount: checks.length,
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
  async fetch(request, env) {
    const origins = parseOrigins(env.BACKEND_ORIGINS, DEFAULT_ORIGINS);
    const timeoutMs = Math.max(5000, Number(env.FAILOVER_TIMEOUT_MS) || 25000);
    const url = new URL(request.url);

    if (url.pathname === "/lb-health" && request.method === "GET") {
      return handleLbHealth(origins, timeoutMs);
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
        const res = await fetchWithTimeout(upstreamReq, timeoutMs);

        if (RETRYABLE_GATEWAY_STATUSES.has(res.status) && hasMoreFallbacks) {
          lastResponse = res;
          try {
            await res.body?.cancel();
          } catch {}
          continue;
        }

        return cloneResponseWithLbHeaders(res, origin, i > 0, originIdx);
      } catch (err) {
        lastError = err;
        if (hasMoreFallbacks) continue;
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
