import crypto from "crypto"

const getConfig = () => {
    const apiKey = (process.env.LANGSMITH_API_KEY || process.env.LANGCHAIN_API_KEY || "").trim()
    const explicit = (process.env.LANGSMITH_TRACING || process.env.LANGCHAIN_TRACING_V2 || "").trim().toLowerCase()
    const enabled = Boolean(apiKey) && explicit !== "false"
    const endpoint = (process.env.LANGSMITH_ENDPOINT || process.env.LANGCHAIN_ENDPOINT || "https://api.smith.langchain.com")
        .trim()
        .replace(/\/$/, "")
    const agentId = (process.env.LANGSMITH_AGENT_ID || "eventhub").trim()
    const environment = (process.env.LANGSMITH_AGENT_ENVIRONMENT || process.env.NODE_ENV || "development").trim()
    const project = (process.env.LANGSMITH_PROJECT || process.env.LANGCHAIN_PROJECT || agentId || "eventhub-ai").trim()
    return { enabled, apiKey, endpoint, project, agentId, environment }
}

const formatDottedSegment = (date, id) => {
    const pad = (n, len = 2) => String(n).padStart(len, "0")
    const stamp =
        date.getUTCFullYear() +
        pad(date.getUTCMonth() + 1) +
        pad(date.getUTCDate()) +
        "T" +
        pad(date.getUTCHours()) +
        pad(date.getUTCMinutes()) +
        pad(date.getUTCSeconds()) +
        pad(date.getUTCMilliseconds() * 1000, 6) +
        "Z"
    return `${stamp}${id}`
}

const postRun = async (cfg, path, method, body) => {
    try {
        await fetch(`${cfg.endpoint}${path}`, {
            method,
            headers: {
                "Content-Type": "application/json",
                "x-api-key": cfg.apiKey
            },
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(4000)
        })
    } catch {
        // Non-blocking observability: never fail user queries if LangSmith is unreachable
    }
}

/**
 * Lightweight, non-blocking LangSmith REST tracer for Node.js RAG and Agent pipelines.
 */
export const createLangSmithTrace = ({
    name,
    runType = "chain",
    inputs = {},
    tags = [],
    metadata = {}
}) => {
    const cfg = getConfig()
    if (!cfg.enabled) {
        return {
            enabled: false,
            startChild: () => ({ finish: () => {} }),
            finish: () => {}
        }
    }

    const rootId = crypto.randomUUID()
    const rootStart = new Date()
    const rootOrder = formatDottedSegment(rootStart, rootId)

    const rootCreate = postRun(cfg, "/runs", "POST", {
        id: rootId,
        name,
        run_type: runType,
        inputs,
        start_time: rootStart.toISOString(),
        trace_id: rootId,
        dotted_order: rootOrder,
        session_name: cfg.project,
        tags: [...tags, cfg.agentId, cfg.environment].filter(Boolean),
        extra: {
            metadata: {
                agent_id: cfg.agentId,
                environment: cfg.environment,
                ...metadata
            }
        }
    })

    const startChild = ({ name: childName, runType: childType = "chain", inputs: childInputs = {}, metadata: childMeta = {} }) => {
        const childId = crypto.randomUUID()
        const childStart = new Date()
        const childOrder = `${rootOrder}.${formatDottedSegment(childStart, childId)}`

        const childCreate = rootCreate.then(() =>
            postRun(cfg, "/runs", "POST", {
                id: childId,
                name: childName,
                run_type: childType,
                inputs: childInputs,
                start_time: childStart.toISOString(),
                trace_id: rootId,
                parent_run_id: rootId,
                dotted_order: childOrder,
                session_name: cfg.project,
                extra: { metadata: childMeta }
            })
        )

        return {
            finish: ({ outputs = {}, error = null, extra = null } = {}) => {
                void childCreate.then(() =>
                    postRun(cfg, `/runs/${childId}`, "PATCH", {
                        end_time: new Date().toISOString(),
                        outputs,
                        ...(error ? { error: String(error) } : {}),
                        ...(extra ? { extra } : {})
                    })
                )
            }
        }
    }

    return {
        enabled: true,
        startChild,
        finish: ({ outputs = {}, error = null } = {}) => {
            void rootCreate.then(() =>
                postRun(cfg, `/runs/${rootId}`, "PATCH", {
                    end_time: new Date().toISOString(),
                    outputs,
                    ...(error ? { error: String(error) } : {})
                })
            )
        }
    }
}
