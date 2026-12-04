import { ApiError } from "../utils/apiHandler.js"

const errorHandler = (err, req, res, next) => {
    let error = err

    if (!(error instanceof ApiError)) {
        const statusCode = error.statusCode || (error.name === "ValidationError" ? 400 : 500)
        const message = error.message || "Internal Server Error"
        error = new ApiError(statusCode, message, error?.errors || [], err.stack)
    }

    res.locals.errorMessage = error.message
    res.locals.errorStack = error.stack

    const isProd = process.env.NODE_ENV === "production"
    const isServerError = error.statusCode >= 500
    const response = {
        success: false,
        statusCode: error.statusCode,
        message: isProd && isServerError ? "Internal Server Error" : error.message,
        ...(isProd && isServerError ? {} : { errors: error.errors }),
        ...(process.env.NODE_ENV === "development" && { stack: error.stack })
    }

    return res.status(error.statusCode).json(response)
}

export { errorHandler }
export default errorHandler