import crypto from "crypto"
import { createInitialTimings, runWithRequestContext } from "../utils/requestContext.js"

const SAFE_REQUEST_ID_REGEX = /^[a-zA-Z0-9_-]{8,64}$/

export const requestIdMiddleware = (req, res, next) => {
    const incomingId = req.headers["x-request-id"]
    const requestId =
        typeof incomingId === "string" && SAFE_REQUEST_ID_REGEX.test(incomingId.trim())
            ? incomingId.trim()
            : crypto.randomUUID()

    const context = {
        requestId,
        timings: createInitialTimings(),
        eventId: null
    }

    req.requestId = requestId
    req._timings = context.timings
    req._requestContext = context
    res.locals.requestId = requestId
    res.setHeader("X-Request-Id", requestId)

    return runWithRequestContext(context, () => next())
}

export default requestIdMiddleware
