class ApiError extends Error {
    constructor(
        statusCode,
        message="Something went  wrong",
        errors=[],
        stack="",
        meta=null
    ){
        super(message)
        this.statusCode=statusCode
        this.data=null
        this.message=message
        this.success=false
        this.errors=errors
        if (meta && typeof meta === "object") {
            if (meta.code) this.code = meta.code
            if (meta.ref !== undefined) this.ref = meta.ref
        }

        if(stack){
            this.stack=stack
        }else{
            Error.captureStackTrace(this,this.constructor)
        }
    }
}


class ApiResponse {
    constructor(statusCode, data, message = "Success") {
        this.statusCode = statusCode
        this.data = data
        this.message = message
        this.success = statusCode < 400
    }
}


export { ApiError, ApiResponse }
export default { ApiError, ApiResponse }