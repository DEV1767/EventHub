import { ApiError } from "../utils/apiHandler.js"
import INSTANCE_NAME from "../utils/serverIdentity.js"

const errorHandler = (err, req, res, next) => {
    let error = err

    if (!(error instanceof ApiError)) {
        const isDuplicateKey =
            error?.code === 11000 ||
            error?.cause?.code === 11000 ||
            /E11000 duplicate key/i.test(error?.message || "")

        if (isDuplicateKey) {
            const keyPattern = error?.keyPattern || error?.cause?.keyPattern || {}
            const msgRaw = String(error?.message || "")
            let dupMessage = "Duplicate entry: this record already exists"
            if (keyPattern.transactionId || /transactionId/i.test(msgRaw)) {
                dupMessage = "This transaction reference (UTR) has already been submitted"
            } else if (
                keyPattern.leaderId ||
                keyPattern.teamName ||
                /leaderId|teamName/i.test(msgRaw)
            ) {
                dupMessage = "You have already registered for this event or team name is taken"
            } else if (keyPattern.email || /email/i.test(msgRaw)) {
                dupMessage = "An account with this email already exists"
            }
            error = new ApiError(409, dupMessage, [], err.stack)
            error.name = "ConflictError"
        } else {
            const statusCode = error.statusCode || (error.name === "ValidationError" || error.name === "CastError" ? 400 : 500)
            const message = error.name === "CastError" ? "Invalid identifier format" : (error.message || "Internal Server Error")
            error = new ApiError(statusCode, message, error?.errors || [], err.stack)
            error.name = err.name || error.name
        }
    }

    res.locals.errorName = err?.name || error?.name || ""
    res.locals.errorMessage = error.message
    res.locals.errorStack = error.stack

    const isHostedRuntime = Boolean(process.env.RENDER || process.env.VERCEL)
    const isProd = process.env.NODE_ENV === "production" || isHostedRuntime
    const showDebugStack = !isProd && process.env.EXPOSE_ERROR_STACK === "true"
    const isServerError = error.statusCode >= 500
    const requestId = req.requestId || res.locals.requestId || null

    const response = {
        success: false,
        statusCode: error.statusCode,
        requestId,
        server: INSTANCE_NAME,
        ...(error.code ? { code: error.code } : {}),
        ...(error.ref ? { ref: error.ref } : {}),
        message: isProd && isServerError ? "Internal Server Error" : error.message,
        ...(isProd && isServerError ? {} : { errors: error.errors }),
        ...(showDebugStack ? { stack: error.stack } : {})
    }

    return res.status(error.statusCode).json(response)
}

export { errorHandler }
export default errorHandler
