import jwt from "jsonwebtoken"
import User from "../models/user.models.js"
import {ApiError} from "../utils/apiHandler.js"
import asyncHandler from "../utils/asyncHandler.js"


export const verifyJWT = asyncHandler(async (req, res, next) => {
    const authHeader = req.header("Authorization")
    const bearerToken = authHeader?.startsWith("Bearer ") ? authHeader.slice(7).trim() : ""
    const token = req.cookies?.accessToken || req.cookies?.token || bearerToken

    if (!token || token === "undefined" || token === "null") {
        throw new ApiError(401, "Unauthorized request: No token provided")
    }

    let decodeToken
    try {
        decodeToken = jwt.verify(token, process.env.ACCESS_TOKEN_SECRET)
    } catch (error) {
        throw new ApiError(401, "Invalid or expired access token")
    }

    const user = await User.findById(decodeToken?._id).select("-password -refreshToken")
    if (!user || user.accountStatus !== "active") {
        throw new ApiError(401, "Invalid or inactive user session")
    }

    req.user = user
    next()
})


export const authorizeRoles=(...allowedRoles)=>{
    return (req,res,next)=>{
        if(!req.user||!allowedRoles.includes(req.user.role)){
            throw new ApiError(403, "Access denied: Insufficient permissions")
        }
        next()
    }
}


export default{
    verifyJWT,
    authorizeRoles
}