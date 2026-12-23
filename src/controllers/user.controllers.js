import fs from "fs"
import jwt from "jsonwebtoken"
import crypto from "crypto"
import User from "../models/user.models.js"
import Team from "../models/team.models.js"
import Coordinator from "../models/coordinator.models.js"
import {hashToken} from "../utils/Invitationutils.js"
import { encryptAccountNumber } from "../utils/crypto.js"
import { ApiError, ApiResponse } from "../utils/apiHandler.js"
import asyncHandler from "../utils/asyncHandler.js"
import { deletFromCloudinary, uploadOnCloudinary } from "../utils/cloudinary.js"
import { getCache, setCache, setCacheNx, deleteCache, incrCache } from "../utils/redis.helpers.js"
import { sendDirectEmail } from "../utils/email.js"
import { invalidateAuthUserCache } from "../middlewares/auth.middleware.js"
import { buildOtpEmailHtml, buildPasswordResetEmailHtml, buildPasswordResetOtpEmailHtml } from "../utils/emailTemplates.js"
import {
     SendOtpSchema,
     VerifyOtpSchema,
     RegisterUserSchema,
     RegisterOrganiserSchema,
     CreateStaffUserSchema,
     LoginUserSchema,
     UpdateUserProfileSchema,
     changePasswordSchema,
     forgotPasswordSchema,
     resetPasswordSchema,
     resetPasswordOtpSchema,
     coordinatorOnboardSchema 
 } from "../validators/joi.validators.js"



const buildCookieOptions = (req, maxAge) => {
    const isHttps =
        process.env.NODE_ENV === "production" ||
        Boolean(req?.secure) ||
        String(req?.headers?.["x-forwarded-proto"] || "").toLowerCase().includes("https")
    return {
        httpOnly: true,
        secure: isHttps,
        sameSite: isHttps ? "none" : "lax",
        ...(maxAge ? { maxAge } : {})
    }
}

const sanitizePublicUser = (doc) => {
    if (!doc) return null
    const plain = typeof doc.toObject === "function" ? doc.toObject() : { ...doc }
    delete plain.password
    delete plain.refreshToken
    delete plain.__v
    delete plain.needsReview
    delete plain.reviewedAt
    delete plain.reviewedBy
    delete plain.statusChangedBy
    delete plain.statusSource
    delete plain.statusChangedAt
    delete plain.isDeleted
    delete plain.deletedAt
    delete plain.deletedBy
    delete plain.deleteReason
    delete plain.purgeAt
    if (!plain.statusReason) delete plain.statusReason
    if (!plain.statusUntil) delete plain.statusUntil
    if (!plain.statusRef) delete plain.statusRef
    if (plain.subscription && typeof plain.subscription === "object") {
        plain.subscription = { ...plain.subscription }
        delete plain.subscription.notes
    }
    return plain
}

const MAX_OTP_ATTEMPTS = 5
const MAX_OTP_SENDS_PER_WINDOW = 3
const MAX_LOGIN_ATTEMPTS = 5
const OTP_TTL_SECONDS = 300
const OTP_VERIFIED_TTL_SECONDS = 900
const OTP_SEND_COOLDOWN_SECONDS = 60
const OTP_SEND_WINDOW_SECONDS = 900
const LOGIN_LOCK_SECONDS = 900

const hashOtp = (email, otp) =>
    crypto
        .createHmac("sha256", process.env.ACCESS_TOKEN_SECRET)
        .update(`${String(email).toLowerCase().trim()}:${String(otp).trim()}`)
        .digest("hex")

const DUMMY_BCRYPT_HASH = "$2b$10$CwTycUXWue0Thq9StjUM0uJ8u1sI8l9lK8uA/8hQ/u8r9tT2v7Y/2"

const verifyStoredOtpOrThrow = async (email, rawOtp) => {
    const attemptKey = `otp_attempts:${email}`
    const otpKey = `otp:${email}`

    // Atomic attempt reservation BEFORE comparing OTP (eliminates TOCTOU race)
    const attemptNum = await incrCache(attemptKey, OTP_TTL_SECONDS)
    if (attemptNum === null || attemptNum > MAX_OTP_ATTEMPTS) {
        await Promise.all([deleteCache(otpKey), deleteCache(attemptKey)])
        throw new ApiError(429, "Too many invalid OTP attempts. Please request a new OTP.")
    }

    const cachedHash = await getCache(otpKey)
    const providedHash = hashOtp(email, rawOtp)
    const cachedBuf = Buffer.from(String(cachedHash || "0".repeat(providedHash.length)), "utf8")
    const providedBuf = Buffer.from(providedHash, "utf8")
    const isMatch =
        Boolean(cachedHash) &&
        cachedBuf.length === providedBuf.length &&
        crypto.timingSafeEqual(cachedBuf, providedBuf)

    if (!isMatch) {
        if (attemptNum >= MAX_OTP_ATTEMPTS) {
            await Promise.all([deleteCache(otpKey), deleteCache(attemptKey)])
            throw new ApiError(429, "Too many invalid OTP attempts. Your OTP has been invalidated.")
        }
        // Uniform error message avoids secondary oracle on whether an OTP was stored
        throw new ApiError(400, "Invalid or expired OTP. Please check and try again.")
    }
}


export const sendRegistrationOTP = asyncHandler(async (req, res) => {
    const { error, value } = SendOtpSchema.validate(req.body)
    if (error) {
        throw new ApiError(400, error.details[0].message)
    }

    const { email } = value

    const cooldownKey = `otp_cooldown:${email}`
    const sendCountKey = `otp_send_count:${email}`

    // Atomic cooldown & send-count enforcement
    const gotCooldown = await setCacheNx(cooldownKey, "1", OTP_SEND_COOLDOWN_SECONDS)
    if (!gotCooldown) {
        throw new ApiError(429, `Please wait ${OTP_SEND_COOLDOWN_SECONDS} seconds before requesting another OTP.`)
    }

    const sentCount = await incrCache(sendCountKey, OTP_SEND_WINDOW_SECONDS)
    if (sentCount === null || sentCount > MAX_OTP_SENDS_PER_WINDOW) {
        throw new ApiError(
            429,
            `OTP send limit reached (max ${MAX_OTP_SENDS_PER_WINDOW} OTPs per 15 minutes). Please check your inbox/spam or try again later.`
        )
    }

    const unifiedResponse = (resObj) =>
        resObj.status(200).json(
            new ApiResponse(
                200,
                {
                    cooldownSeconds: OTP_SEND_COOLDOWN_SECONDS,
                    expiryMinutes: 5,
                    remainingSends: Math.max(0, MAX_OTP_SENDS_PER_WINDOW - sentCount)
                },
                "If this email is eligible for registration, a 6-digit OTP has been sent."
            )
        )

    const existingUser = await User.findOne({ email }).select("_id").lean()
    if (existingUser) {
        // Constant-shape response to prevent account enumeration
        hashOtp(email, "000000")
        return unifiedResponse(res)
    }

    const otp = crypto.randomInt(100000, 999999).toString()
    const otpHash = hashOtp(email, otp)

    const cached = await setCache(`otp:${email}`, otpHash, OTP_TTL_SECONDS)
    if (!cached) {
        await deleteCache(cooldownKey)
        throw new ApiError(500, "Unable to save verification session in Redis. Please try again.")
    }
    await setCache(`otp_attempts:${email}`, "0", OTP_TTL_SECONDS)

    const emailResult = await sendDirectEmail({
        to: email,
        subject: "EventHub Registration Verification OTP",
        html: buildOtpEmailHtml({ otp, expiryMinutes: 5 }),
        telemetry: { type: "OTP_SENT", requestId: req.requestId || "" }
    })

    if (!emailResult?.success) {
        await Promise.all([
            deleteCache(`otp:${email}`),
            deleteCache(`otp_attempts:${email}`),
            deleteCache(cooldownKey)
        ])
    }

    return unifiedResponse(res)
})

export const verifyRegistrationOTP = asyncHandler(async (req, res) => {
    const { error, value } = VerifyOtpSchema.validate(req.body)
    if (error) {
        throw new ApiError(400, error.details[0].message)
    }

    const { email, otp } = value
    await verifyStoredOtpOrThrow(email, otp)
    await setCache(`otp_verified:${email}`, hashOtp(email, otp), OTP_VERIFIED_TTL_SECONDS)

    return res.status(200).json(
        new ApiResponse(200, { verified: true }, "OTP verified successfully")
    )
})

const buildDuplicateAccountMessage = (existingUser, email, phonenumber) => {
    const emailMatches = existingUser.email === email
    const phoneMatches = existingUser.phonenumber === phonenumber
    if (emailMatches && phoneMatches) {
        return "An account already exists with this email and phone number. Please log in instead."
    }
    if (emailMatches) {
        return "An account already exists with this email address. Please log in instead."
    }
    return "An account already exists with this phone number. Please use a different number or log in."
}

export const registerUser = asyncHandler(async (req, res) => {
    const { error, value } = RegisterUserSchema.validate(req.body)
    if (error) {
        throw new ApiError(400, error.details[0].message)
    }

    const { name, email, phonenumber, collegename, password, department, otp } = value
    const safeRole = "student"

    const verifiedHash = await getCache(`otp_verified:${email}`)
    if (verifiedHash) {
        const providedHash = hashOtp(email, otp)
        const cachedBuf = Buffer.from(String(verifiedHash), "utf8")
        const providedBuf = Buffer.from(providedHash, "utf8")
        const isMatch = cachedBuf.length === providedBuf.length && crypto.timingSafeEqual(cachedBuf, providedBuf)
        if (!isMatch) {
            await verifyStoredOtpOrThrow(email, otp)
        }
    } else {
        await verifyStoredOtpOrThrow(email, otp)
    }

    const existingUser = await User.findOne({
        $or: [{ email }, { phonenumber }]
    })

    if (existingUser) {
        throw new ApiError(409, buildDuplicateAccountMessage(existingUser, email, phonenumber))
    }

    const user = await User.create({
        name,
        email,
        phonenumber,
        collegename,
        password,
        role: safeRole,
        department: department || "",
        isVerified: true
    })

    await deleteCache(`otp:${email}`)
    await deleteCache(`otp_verified:${email}`)
    await deleteCache(`otp_attempts:${email}`)

    const cleanEmail = String(email || "").toLowerCase().trim()
    if (cleanEmail) {
        await Team.updateMany(
            { "members.email": cleanEmail },
            { $set: { "members.$[m].userId": user._id } },
            { arrayFilters: [{ "m.email": cleanEmail }] }
        ).catch(() => {})
    }

    const createdUser = sanitizePublicUser(
        await User.findById(user._id).select("-password -refreshToken")
    )

    return res.status(201).json(
        new ApiResponse(201, createdUser, "User registered successfully")
    )
})

export const loginUser = asyncHandler(async (req, res) => {
    const { error, value } = LoginUserSchema.validate(req.body)
    if (error) {
        throw new ApiError(400, error.details[0].message)
    }

    const { email, password } = value
    const clientIp = req.ip || String(req.headers["x-forwarded-for"] || "").split(",")[0].trim() || "unknown"
    const failKey = `login_fail:${email}:${clientIp}`
    const failCount = Number(await getCache(failKey) || 0)
    if (failCount >= MAX_LOGIN_ATTEMPTS) {
        throw new ApiError(429, "Too many failed login attempts. Please try again in 15 minutes.")
    }

    const user = await User.findOne({ email }).select("+password")
    const isPasswordValid = user
        ? await user.isPasswordCorrect(password)
        : await new User({ password: DUMMY_BCRYPT_HASH }).isPasswordCorrect(password).catch(() => false) && false
    if (!user || !isPasswordValid) {
        await incrCache(failKey, LOGIN_LOCK_SECONDS)
        throw new ApiError(401, "Invalid email or password")
    }

    if (user.status && user.status !== "active" && user.statusUntil && Date.now() > new Date(user.statusUntil).getTime()) {
        user.status = "active"
        user.accountStatus = "active"
        user.statusReason = ""
        user.statusUntil = null
        user.statusSource = null
        user.statusRef = ""
        await user.save({ validateBeforeSave: false })
        await deleteCache(`block:user:${user._id}`)
        await invalidateAuthUserCache(user._id)
    }

    if (user.status === "suspended" || user.accountStatus === "suspended") {
        throw new ApiError(
            403,
            `Account is suspended. Reference code: ${user.statusRef || "N/A"}`,
            [],
            "",
            { code: "ACCOUNT_SUSPENDED", ref: user.statusRef || "" }
        )
    }

    if (user.accountStatus !== "active") {
        throw new ApiError(403, "Account is inactive or suspended")
    }

    await deleteCache(failKey)

    const accessToken = user.generateAccessToken()
    const refreshToken = user.generateRefreshToken()

    user.refreshToken = hashToken(refreshToken)
    await user.save({ validateBeforeSave: false })

    const loggedInUser = sanitizePublicUser(
        await User.findById(user._id).select("-password -refreshToken")
    )

    const accessOpts = buildCookieOptions(req, 60 * 60 * 1000)
    const refreshOpts = buildCookieOptions(req, 7 * 24 * 60 * 60 * 1000)

    return res
        .status(200)
        .cookie("accessToken", accessToken, accessOpts)
        .cookie("token", accessToken, accessOpts)
        .cookie("refreshToken", refreshToken, refreshOpts)
        .json(
            new ApiResponse(
                200,
                {
                    user: loggedInUser,
                    accessToken,
                    refreshToken
                },
                "User logged in successfully"
            )
        )
})

export const logoutUser = asyncHandler(async (req, res) => {
    const revokedAt = new Date()
    await User.findByIdAndUpdate(
        req.user._id,
        {
            $unset: { refreshToken: 1 },
            $set: { tokensValidAfter: revokedAt }
        },
        { returnDocument: 'after' }
    )
    await invalidateAuthUserCache(req.user._id, revokedAt.getTime())

    const clearOpts = buildCookieOptions(req)

    return res
        .status(200)
        .clearCookie("accessToken", clearOpts)
        .clearCookie("token", clearOpts)
        .clearCookie("refreshToken", clearOpts)
        .json(new ApiResponse(200, {}, "User logged out successfully"))
})

const LEGACY_PLAINTEXT_REFRESH_CUTOFF_MS = new Date("2027-01-31T23:59:59Z").getTime()

export const refreshAccessToken = asyncHandler(async (req, res) => {
    const incomingRefreshToken = req.cookies?.refreshToken || req.body?.refreshToken
    if (!incomingRefreshToken || typeof incomingRefreshToken !== "string") {
        throw new ApiError(401, "Refresh token is missing")
    }

    try {
        const decodedToken = jwt.verify(incomingRefreshToken, process.env.REFRESH_TOKEN_SECRET, { algorithms: ["HS256"] })
        if (!decodedToken?._id || decodedToken?.typ === "access") {
            throw new ApiError(401, "Invalid refresh token")
        }

        const existingUser = await User.findById(decodedToken._id).select("status accountStatus tokensValidAfter").lean()
        if (!existingUser || existingUser.status === "suspended" || existingUser.accountStatus !== "active") {
            throw new ApiError(401, "Invalid refresh token")
        }

        if (existingUser.tokensValidAfter) {
            const validAfterMs = new Date(existingUser.tokensValidAfter).getTime()
            const tokenIssuedMs = typeof decodedToken?.iatMs === "number"
                ? decodedToken.iatMs
                : (typeof decodedToken?.iat === "number" ? decodedToken.iat * 1000 : 0)
            if (Number.isFinite(validAfterMs) && tokenIssuedMs <= validAfterMs) {
                throw new ApiError(401, "Refresh token has been revoked")
            }
        }

        const incomingHash = hashToken(incomingRefreshToken)
        const allowLegacyPlaintext = Date.now() <= LEGACY_PLAINTEXT_REFRESH_CUTOFF_MS
        const rotatedRefreshToken = jwt.sign(
            {
                _id: decodedToken._id,
                email: decodedToken.email,
                typ: "refresh",
                iatMs: Date.now()
            },
            process.env.REFRESH_TOKEN_SECRET,
            { expiresIn: process.env.REFRESH_TOKEN_EXPIRY || "7d", algorithm: "HS256" }
        )
        const rotatedRefreshHash = hashToken(rotatedRefreshToken)

        // Atomic single-use rotation FIRST, then mint access token from fresh DB document (no stale-role race)
        const tokenFilter = allowLegacyPlaintext
            ? { $or: [{ refreshToken: incomingHash }, { refreshToken: incomingRefreshToken }] }
            : { refreshToken: incomingHash }

        const rotated = await User.findOneAndUpdate(
            {
                _id: decodedToken._id,
                status: { $ne: "suspended" },
                accountStatus: "active",
                ...tokenFilter
            },
            { $set: { refreshToken: rotatedRefreshHash } },
            { new: true }
        ).select("-password -refreshToken")

        if (!rotated) {
            // Reuse or post-logout replay detected: revoke entire session family
            const revokedAt = new Date()
            await User.findByIdAndUpdate(decodedToken._id, {
                $unset: { refreshToken: 1 },
                $set: { tokensValidAfter: revokedAt }
            })
            await invalidateAuthUserCache(decodedToken._id, revokedAt.getTime())
            throw new ApiError(401, "Refresh token is expired or used")
        }

        const rotatedAccessToken = rotated.generateAccessToken()
        const accessOpts = buildCookieOptions(req, 60 * 60 * 1000)
        const refreshOpts = buildCookieOptions(req, 7 * 24 * 60 * 60 * 1000)

        return res
            .status(200)
            .cookie("accessToken", rotatedAccessToken, accessOpts)
            .cookie("token", rotatedAccessToken, accessOpts)
            .cookie("refreshToken", rotatedRefreshToken, refreshOpts)
            .json(
                new ApiResponse(
                    200,
                    {
                        accessToken: rotatedAccessToken,
                        refreshToken: rotatedRefreshToken
                    },
                    "Access token refreshed successfully"
                )
            )
    } catch (error) {
        if (error instanceof ApiError) throw error
        throw new ApiError(401, error?.message || "Invalid refresh token")
    }
})

export const getCurrentUser = asyncHandler(async (req, res) => {
    return res.status(200).json(
        new ApiResponse(200, sanitizePublicUser(req.user), "Current user fetched successfully")
    )
})

export const updateUserProfile=asyncHandler(async(req,res)=>{
    const { error, value } = UpdateUserProfileSchema.validate(req.body)
    if (error) {
        throw new ApiError(400, error.details[0].message)
    }
    const { name, department, phonenumber } = value

    const FOURTEEN_DAYS_MS = 14 * 24 * 60 * 60 * 1000
    let updateFields = {}

    if (name && name.trim() !== req.user.name?.trim()) {
        if (req.user.name && req.user.name.trim().length > 0) {
            throw new ApiError(403, "Your profile name is locked once set and cannot be changed.")
        }
        updateFields.name = name.trim()
        updateFields.lastNameUpdateAt = new Date()
    }

    if (department !== undefined) {
        updateFields.department = department
    }

    if (phonenumber) {
        const existingUser = await User.findOne({
            phonenumber,
            _id: { $ne: req.user._id }
        })

        if (existingUser) {
            throw new ApiError(409, "Phone number is already in use by another user")
        }
        updateFields.phonenumber = phonenumber
    }

    const updatedUser = sanitizePublicUser(
        await User.findByIdAndUpdate(
            req.user._id,
            {
                $set: updateFields
            },
            { returnDocument: 'after', runValidators: true }
        ).select("-password -refreshToken")
    )
    await invalidateAuthUserCache(req.user._id)

    return res.status(200).json(
        new ApiResponse(200,updatedUser,"Profile updated successfully")
    )
})

const DAY_MS = 24 * 60 * 60 * 1000
const MAX_PASSWORD_CHANGES_PER_DAY = 2

const enforceAndRecordDailyPasswordLimit = (user) => {
    const now = Date.now()
    const recent = (Array.isArray(user.passwordChangeTimestamps) ? user.passwordChangeTimestamps : [])
        .map((d) => new Date(d).getTime())
        .filter((ts) => Number.isFinite(ts) && now - ts < DAY_MS)
        .sort((a, b) => a - b)

    if (recent.length >= MAX_PASSWORD_CHANGES_PER_DAY) {
        const retryAfterMs = DAY_MS - (now - recent[0])
        const hoursLeft = Math.max(1, Math.ceil(retryAfterMs / (60 * 60 * 1000)))
        throw new ApiError(
            429,
            `You can only change or reset your password ${MAX_PASSWORD_CHANGES_PER_DAY} times per day. Please try again in ${hoursLeft} hour(s).`
        )
    }

    user.passwordChangeTimestamps = [...recent.map((ts) => new Date(ts)), new Date(now)].slice(-5)
}

export const updateProfilePicture=asyncHandler(async(req,res)=>{
    const FOURTEEN_DAYS_MS = 14 * DAY_MS
    if (req.user.role !== "admin" && req.user.lastProfilePictureUpdateAt) {
        const timeDiff = Date.now() - new Date(req.user.lastProfilePictureUpdateAt).getTime()
        if (timeDiff < FOURTEEN_DAYS_MS) {
            const daysLeft = Math.max(1, Math.ceil((FOURTEEN_DAYS_MS - timeDiff) / DAY_MS))
            throw new ApiError(429, `You can only update your profile picture once every 14 days. You can update it again in ${daysLeft} day(s).`)
        }
    }

    const profilePictureLocalPath=req.file?.path
    if(!profilePictureLocalPath){
        throw new ApiError(400,"Profile picture file is missing")
    }

    const uploadedImage = await uploadOnCloudinary(profilePictureLocalPath, "eventhub/avatars")

    if(!uploadedImage?.url){
        throw new ApiError(500,"Failed to upload profile picture")
    }

    const user=await  User.findById(req.user._id)
    if(!user){
        throw new ApiError(404,"User not found")
    }
    
    if(user.profilePicture?.public_id){
        await deletFromCloudinary(user.profilePicture.public_id)
    }

    user.profilePicture={
        url:uploadedImage.url,
        public_id:uploadedImage.public_id
    }
    user.lastProfilePictureUpdateAt = new Date()

    await user.save({validateBeforeSave:false})
    await invalidateAuthUserCache(user._id)

    const updateUser = sanitizePublicUser(
        await User.findById(user._id).select("-password -refreshToken")
    )
    return res.status(200).json(
        new ApiResponse(200,updateUser,"Profile picture updated successfully")
    )
})

export const updateIdCard = asyncHandler(async (req, res) => {
    const idCardLocalPath = req.file?.path
    if (!idCardLocalPath) {
        throw new ApiError(400, "College ID card image file is required")
    }

    const user = await User.findById(req.user._id)
    if (!user) {
        throw new ApiError(404, "User not found")
    }

    if (user.idCard?.url) {
        throw new ApiError(403, "College ID card is already uploaded and cannot be changed.")
    }

    const uploadedImage = await uploadOnCloudinary(idCardLocalPath, "eventhub/id_cards")
    if (!uploadedImage?.url) {
        throw new ApiError(500, "Failed to upload ID card image to cloud storage")
    }

    user.idCard = {
        url: uploadedImage.url,
        public_id: uploadedImage.public_id
    }

    await user.save({ validateBeforeSave: false })
    await invalidateAuthUserCache(user._id)

    const updatedUser = sanitizePublicUser(
        await User.findById(user._id).select("-password -refreshToken")
    )
    return res.status(200).json(
        new ApiResponse(200, updatedUser, "College ID card uploaded and verified successfully")
    )
})

export const changeCurrentPassword = asyncHandler(async (req, res) => {
    const { error, value } = changePasswordSchema.validate(req.body)
    if (error) {
        throw new ApiError(400, error.details[0].message)
    }
    const { oldPassword, newPassword } = value
    const user = await User.findById(req.user._id).select("+password")
    if (!user) {
        throw new ApiError(404, "User not found")
    }

    const isPasswordCorrect = await user.isPasswordCorrect(oldPassword)
    if (!isPasswordCorrect) {
        throw new ApiError(400, "Invalid old password")
    }
    enforceAndRecordDailyPasswordLimit(user)
    const revokedAt = new Date()
    user.password = newPassword
    user.tokensValidAfter = revokedAt
    user.refreshToken = undefined
    await user.save()
    await invalidateAuthUserCache(user._id, revokedAt.getTime())
    const clearOpts = buildCookieOptions(req)
    return res
        .status(200)
        .clearCookie("accessToken", clearOpts)
        .clearCookie("token", clearOpts)
        .clearCookie("refreshToken", clearOpts)
        .json(new ApiResponse(200, {}, "Password changed successfully"))
})

export const forgotPassword = asyncHandler(async (req, res) => {
    const { error, value } = forgotPasswordSchema.validate(req.body)
    if (error) {
        throw new ApiError(400, error.details[0].message)
    }
    const { email } = value
    const user = await User.findOne({ email })
    if (user && user.accountStatus === "active") {
        const resetToken = user.generateTemporaryToken()
        await user.save({ validateBeforeSave: false })

        const frontendBase = (
            process.env.FRONTEND_URL ||
            (process.env.CORS_ORIGIN || "").split(",")[0] ||
            "http://localhost:5173"
        ).trim().replace(/\/$/, "")
        const resetUrl = `${frontendBase}/reset-password/${resetToken}`

        const emailResult = await sendDirectEmail({
            to: user.email,
            subject: "EventHub Password Reset Request",
            html: buildPasswordResetEmailHtml({ resetUrl, expiryMinutes: 20 }),
            telemetry: { type: "PASSWORD_RESET", requestId: req.requestId || "", refType: "user", refId: String(user._id) }
        })

        if (!emailResult?.success) {
            user.resetPasswordToken = undefined
            user.resetPasswordExpiry = undefined
            await user.save({ validateBeforeSave: false })
            const errDetails = emailResult?.error || "Unable to send reset email"
            const friendlyErr = /authorised_ips|unrecognised IP/i.test(errDetails)
                ? "Email provider blocked this server IP. Disable IP restriction in Brevo (Security > Authorised IPs)."
                : "Failed to deliver password reset email right now. Please try again shortly."
            throw new ApiError(502, friendlyErr)
        }
    }

    return res.status(200).json(
        new ApiResponse(
            200,
            {},
            "If an account with that email exists, a password reset link has been sent."
        )
    )
})

const RESET_OTP_TTL_SECONDS = 600

export const sendPasswordResetOtp = asyncHandler(async (req, res) => {
    const { error, value } = forgotPasswordSchema.validate(req.body)
    if (error) {
        throw new ApiError(400, error.details[0].message)
    }
    const { email } = value

    const cooldownKey = `reset_otp_cooldown:${email}`
    const sendCountKey = `reset_otp_count:${email}`
    const otpKey = `reset_otp:${email}`
    const attemptKey = `reset_otp_attempts:${email}`

    // Apply atomic cooldown & send-count BEFORE checking account existence (prevents enumeration)
    const gotCooldown = await setCacheNx(cooldownKey, "1", OTP_SEND_COOLDOWN_SECONDS)
    if (!gotCooldown) {
        throw new ApiError(429, `Please wait ${OTP_SEND_COOLDOWN_SECONDS} seconds before requesting another OTP.`)
    }

    const sentCount = await incrCache(sendCountKey, OTP_SEND_WINDOW_SECONDS)
    if (sentCount === null || sentCount > MAX_OTP_SENDS_PER_WINDOW) {
        throw new ApiError(
            429,
            `OTP send limit reached (max ${MAX_OTP_SENDS_PER_WINDOW} OTPs per 15 minutes). Please check your inbox/spam or try again later.`
        )
    }

    const unifiedResetResponse = () =>
        res.status(200).json(
            new ApiResponse(
                200,
                {
                    cooldownSeconds: OTP_SEND_COOLDOWN_SECONDS,
                    expiryMinutes: 10,
                    remainingSends: Math.max(0, MAX_OTP_SENDS_PER_WINDOW - sentCount)
                },
                "If an active account with that email exists, a password reset OTP has been sent."
            )
        )

    const user = await User.findOne({ email })
    if (!user || user.accountStatus !== "active") {
        hashOtp(`reset:${email}`, "000000")
        return unifiedResetResponse()
    }

    const otp = crypto.randomInt(100000, 999999).toString()
    const otpHash = hashOtp(`reset:${email}`, otp)

    const cached = await setCache(otpKey, otpHash, RESET_OTP_TTL_SECONDS)
    if (!cached) {
        await deleteCache(cooldownKey)
        throw new ApiError(500, "Unable to save reset session in Redis. Please try again.")
    }

    await setCache(attemptKey, "0", RESET_OTP_TTL_SECONDS)

    const emailResult = await sendDirectEmail({
        to: user.email,
        subject: "EventHub Password Reset OTP",
        html: buildPasswordResetOtpEmailHtml({ otp, expiryMinutes: 10 }),
        telemetry: { type: "PASSWORD_RESET", requestId: req.requestId || "", refType: "user", refId: String(user._id) }
    })

    if (!emailResult?.success) {
        await Promise.all([
            deleteCache(otpKey),
            deleteCache(attemptKey),
            deleteCache(cooldownKey)
        ])
    }

    return unifiedResetResponse()
})

export const resetPasswordWithOtp = asyncHandler(async (req, res) => {
    const { error, value } = resetPasswordOtpSchema.validate(req.body)
    if (error) {
        throw new ApiError(400, error.details[0].message)
    }
    const { email, otp, password } = value

    const otpKey = `reset_otp:${email}`
    const attemptKey = `reset_otp_attempts:${email}`

    // Atomic attempt reservation BEFORE comparing OTP (eliminates TOCTOU race)
    const attemptNum = await incrCache(attemptKey, RESET_OTP_TTL_SECONDS)
    if (attemptNum === null || attemptNum > MAX_OTP_ATTEMPTS) {
        await Promise.all([deleteCache(otpKey), deleteCache(attemptKey)])
        throw new ApiError(429, "Too many failed OTP attempts. Please request a new password reset OTP.")
    }

    const cachedHash = await getCache(otpKey)
    const cachedStr = String(cachedHash || "")
    const providedHash = hashOtp(`reset:${email}`, otp)
    const isMatch =
        Boolean(cachedHash) &&
        cachedStr.length === providedHash.length &&
        crypto.timingSafeEqual(Buffer.from(cachedStr, "utf8"), Buffer.from(providedHash, "utf8"))

    if (!isMatch) {
        if (attemptNum >= MAX_OTP_ATTEMPTS) {
            await Promise.all([deleteCache(otpKey), deleteCache(attemptKey)])
            throw new ApiError(429, "Too many failed OTP attempts. Please request a new password reset OTP.")
        }
        throw new ApiError(400, `Invalid or expired OTP. ${MAX_OTP_ATTEMPTS - attemptNum} attempt(s) remaining.`)
    }

    const user = await User.findOne({ email }).select("+password")
    if (!user) {
        throw new ApiError(400, "Invalid or expired OTP.")
    }

    enforceAndRecordDailyPasswordLimit(user)
    const revokedAt = new Date()
    user.password = password
    user.resetPasswordToken = undefined
    user.resetPasswordExpiry = undefined
    user.tokensValidAfter = revokedAt
    user.refreshToken = undefined
    await user.save({ validateBeforeSave: false })
    await invalidateAuthUserCache(user._id, revokedAt.getTime())

    await Promise.all([
        deleteCache(otpKey),
        deleteCache(attemptKey),
        deleteCache(`reset_otp_cooldown:${email}`)
    ])

    const clearOpts = buildCookieOptions(req)
    return res
        .status(200)
        .clearCookie("accessToken", clearOpts)
        .clearCookie("token", clearOpts)
        .clearCookie("refreshToken", clearOpts)
        .json(new ApiResponse(200, {}, "Password reset successfully! You can now sign in with your new password."))
})

export const resetPassword = asyncHandler(async (req, res) => {
    const { token } = req.params
    if (!token) {
        throw new ApiError(400, "Reset token is missing from URL parameter")
    }

    const { error, value } = resetPasswordSchema.validate(req.body)
    if (error) {
        throw new ApiError(400, error.details[0].message)
    }
    const { password } = value
    const hashedToken = crypto
        .createHash("sha256")
        .update(token)
        .digest("hex")

    const user = await User.findOne({
        resetPasswordToken: hashedToken,
        resetPasswordExpiry: { $gt: Date.now() }
    })

    if (!user) {
        throw new ApiError(400, "Token is invalid or has expired")
    }

    enforceAndRecordDailyPasswordLimit(user)
    const revokedAt = new Date()
    user.password = password
    user.resetPasswordToken = undefined
    user.resetPasswordExpiry = undefined
    user.tokensValidAfter = revokedAt
    user.refreshToken = undefined
    await user.save({ validateBeforeSave: false })
    await invalidateAuthUserCache(user._id, revokedAt.getTime())

    const clearOpts = buildCookieOptions(req)
    return res
        .status(200)
        .clearCookie("accessToken", clearOpts)
        .clearCookie("token", clearOpts)
        .clearCookie("refreshToken", clearOpts)
        .json(new ApiResponse(200, {}, "Password has been reset successfully"))
})

export const onboardCoordinator = asyncHandler(async (req, res) => {
    const { error, value } = coordinatorOnboardSchema.validate(req.body)
    if (error) {
        throw new ApiError(400, error.details[0].message)
    }

    const { eventId, invitationCode, bankDetails } = value
    const coordinatorInvite = await Coordinator.findOne({
        eventId,
        userId: req.user._id,
        invitationStatus: "pending"
    }).select("+invitationCode")

    if (!coordinatorInvite) {
        throw new ApiError(404, "No pending coordinator invitation found for this event")
    }
    if (coordinatorInvite.invitationExpiry && coordinatorInvite.invitationExpiry < new Date()) {
        coordinatorInvite.invitationStatus = "revoked"
        await coordinatorInvite.save()
        throw new ApiError(400, "Invitation has expired")
    }

    const reservedInvite = await Coordinator.findOneAndUpdate(
        {
            _id: coordinatorInvite._id,
            invitationStatus: "pending",
            attempts: { $lt: 5 }
        },
        { $inc: { attempts: 1 } },
        { new: true }
    ).select("+invitationCode")

    if (!reservedInvite) {
        await Coordinator.updateOne({ _id: coordinatorInvite._id }, { $set: { invitationStatus: "revoked" } })
        throw new ApiError(403, "Maximum verification attempts exceeded. Invitation revoked.")
    }

    const hashedInputCode = hashToken(invitationCode)
    const safeEqualStr = (a, b) => {
        const bufA = Buffer.from(String(a || ""), "utf8")
        const bufB = Buffer.from(String(b || ""), "utf8")
        return bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB)
    }
    // Only accept SHA-256 hash comparison; never accept raw stored hash directly
    const isCodeMatch = safeEqualStr(reservedInvite.invitationCode, hashedInputCode)

    if (!isCodeMatch) {
        if (reservedInvite.attempts >= 5) {
            await Coordinator.updateOne({ _id: reservedInvite._id }, { $set: { invitationStatus: "revoked" } })
            throw new ApiError(403, "Maximum verification attempts exceeded. Invitation revoked.")
        }
        throw new ApiError(400, "Invalid invitation code")
    }

    const encryptedAccountNumber = encryptAccountNumber(bankDetails.accountNumber)
    const user = await User.findById(req.user._id)
    user.bankDetails = {
        accountHolderName: bankDetails.accountHolderName,
        accountNumber: encryptedAccountNumber,
        ifscCode: bankDetails.ifscCode,
        bankName: bankDetails.bankName,
        upiId: bankDetails.upiId || "",
        isVerified: true
    }
    await user.save({ validateBeforeSave: false })

    coordinatorInvite.invitationStatus = "accepted"
    coordinatorInvite.acceptedAt = new Date()
    await coordinatorInvite.save()

    return res.status(200).json(
        new ApiResponse(200, {}, "Coordinator onboarded and verified successfully")
    )
})

export const registerOrganiser = asyncHandler(async (req, res) => {
    const uploadedPath = req.file?.path || ""
    const cleanupTempFile = () => {
        if (uploadedPath && fs.existsSync(uploadedPath)) {
            fs.unlinkSync(uploadedPath)
        }
    }

    try {
        const { error, value } = RegisterOrganiserSchema.validate(req.body)
        if (error) {
            cleanupTempFile()
            throw new ApiError(400, error.details[0].message)
        }

        if (!uploadedPath) {
            throw new ApiError(400, "Valid Organiser ID proof (image or PDF) is required")
        }

        const { name, email, phonenumber, collegename, password, department, employeeId, otp } = value

        // Verify email OTP (same flow as student signup)
        const verifiedHash = await getCache(`otp_verified:${email}`)
        if (verifiedHash) {
            const providedHash = hashOtp(email, otp)
            const cachedBuf = Buffer.from(String(verifiedHash), "utf8")
            const providedBuf = Buffer.from(providedHash, "utf8")
            const isMatch = cachedBuf.length === providedBuf.length && crypto.timingSafeEqual(cachedBuf, providedBuf)
            if (!isMatch) {
                await verifyStoredOtpOrThrow(email, otp)
            }
        } else {
            await verifyStoredOtpOrThrow(email, otp)
        }

        const existingUser = await User.findOne({
            $or: [{ email }, { phonenumber }]
        })
        if (existingUser) {
            cleanupTempFile()
            throw new ApiError(409, buildDuplicateAccountMessage(existingUser, email, phonenumber))
        }

        const uploadedId = await uploadOnCloudinary(uploadedPath, "eventhub/organiser-ids")
        if (!uploadedId?.url) {
            cleanupTempFile()
            throw new ApiError(502, "Failed to upload ID proof. Please try again.")
        }

        const created = await User.create({
            name,
            email,
            phonenumber,
            collegename,
            password,
            role: "organiser",
            department: department || "",
            employeeId: employeeId || "",
            idCard: {
                url: uploadedId.url,
                public_id: uploadedId.public_id
            },
            isVerified: true
        })

        await Promise.all([
            deleteCache(`otp:${email}`),
            deleteCache(`otp_verified:${email}`),
            deleteCache(`otp_attempts:${email}`)
        ])

        const safeUser = await User.findById(created._id).select("-password -refreshToken")
        return res.status(201).json(
            new ApiResponse(201, safeUser, "Organiser account created successfully. You can now sign in!")
        )
    } catch (err) {
        cleanupTempFile()
        throw err
    }
})

export const createPrivilegedUser = asyncHandler(async (req, res) => {
    const { error, value } = CreateStaffUserSchema.validate(req.body)
    if (error) {
        throw new ApiError(400, error.details[0].message)
    }

    const { name, email, phonenumber, collegename, password, role, department } = value
    const existingUser = await User.findOne({
        $or: [{ email }, { phonenumber }]
    })
    if (existingUser) {
        throw new ApiError(409, buildDuplicateAccountMessage(existingUser, email, phonenumber))
    }

    const created = await User.create({
        name,
        email,
        phonenumber,
        collegename,
        password,
        role,
        department: department || "",
        isVerified: true
    })

    const safeUser = await User.findById(created._id).select("-password -refreshToken")
    return res.status(201).json(
        new ApiResponse(201, safeUser, `${role} account created successfully`)
    )
})

const NOTICE_ID_RE = /^[a-z0-9:_-]{1,80}$/i
const MAX_STORED_NOTICE_IDS = 100

const sanitizeNoticeIds = (input) => {
    if (!Array.isArray(input)) return []
    const out = []
    for (const raw of input.slice(0, 50)) {
        const s = String(raw || "").trim()
        if (NOTICE_ID_RE.test(s)) out.push(s)
    }
    return out
}

/**
 * Sync read / dismissed notification IDs on the User doc for cross-device persistence.
 * Returned automatically via GET /api/v1/users/me (0 extra MongoDB reads on page load).
 * Capped at the latest 100 IDs per array (~2 KB max per user).
 */
export const updateNoticeState = asyncHandler(async (req, res) => {
    const readIds = sanitizeNoticeIds(req.body?.readIds)
    const unreadIds = sanitizeNoticeIds(req.body?.unreadIds)
    const dismissedIds = sanitizeNoticeIds(req.body?.dismissedIds)

    if (!readIds.length && !unreadIds.length && !dismissedIds.length) {
        throw new ApiError(400, "Provide at least one valid notice ID")
    }

    const user = await User.findById(req.user._id).select("readNoticeIds dismissedNoticeIds")
    if (!user) {
        throw new ApiError(404, "User not found")
    }

    const unreadSet = new Set(unreadIds)
    const nextRead = Array.from(
        new Set([...(user.readNoticeIds || []), ...readIds].filter((id) => !unreadSet.has(id)))
    ).slice(-MAX_STORED_NOTICE_IDS)

    const nextDismissed = Array.from(
        new Set([...(user.dismissedNoticeIds || []), ...dismissedIds])
    ).slice(-MAX_STORED_NOTICE_IDS)

    await User.updateOne(
        { _id: user._id },
        {
            $set: {
                readNoticeIds: nextRead,
                dismissedNoticeIds: nextDismissed
            }
        }
    )

    return res.status(200).json(
        new ApiResponse(
            200,
            { readNoticeIds: nextRead, dismissedNoticeIds: nextDismissed },
            "Notification preferences saved"
        )
    )
})