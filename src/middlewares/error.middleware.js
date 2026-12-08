import { ApiError } from "../utils/apiHandler.js"

const errorHandler = (err, req, res, next) => {
    let error = err

    if (!(error instanceof ApiError)) {
        const statusCode = error.statusCode || (error.name === "ValidationError" ? 400 : 500)
        const message = error.message || "Internal Server Error"
        error = new ApiError(statusCode, message, error?.errors || [], err.stack)
        error.name = err.name || error.name
    }

    res.locals.errorName = err?.name || error?.name || ""
    res.locals.errorMessage = error.message
    res.locals.errorStack = error.stack

    const isProd = process.env.NODE_ENV === "production"
    const isServerError = error.statusCode >= 500
    const requestId = req.requestId || res.locals.requestId || null

    const response = {
        success: false,
        statusCode: error.statusCode,
        requestId,
        ...(error.code ? { code: error.code } : {}),
        ...(error.ref ? { ref: error.ref } : {}),
        message: isProd && isServerError ? "Internal Server Error" : error.message,
        ...(isProd && isServerError ? {} : { errors: error.errors }),
        ...(process.env.NODE_ENV === "development" && { stack: error.stack })
    }

    return res.status(error.statusCode).json(response)
}

export { errorHandler }
export default errorHandler
