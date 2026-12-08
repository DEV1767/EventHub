import mongoose from "mongoose"
import bcrypt from "bcrypt"

const BCRYPT_COST = 12

const AdminSchema = new mongoose.Schema(
    {
        email: {
            type: String,
            required: true,
            unique: true,
            lowercase: true,
            trim: true
        },
        otpEmail: {
            type: String,
            lowercase: true,
            trim: true,
            default: ""
        },
        passwordHash: {
            type: String,
            required: true,
            select: false
        },
        name: {
            type: String,
            required: true,
            trim: true
        },
        isActive: {
            type: Boolean,
            default: true,
            index: true
        },
        failedLogins: {
            type: Number,
            default: 0
        },
        lockedUntil: {
            type: Date,
            default: null
        },
        lastLoginAt: {
            type: Date,
            default: null
        },
        lastLoginIp: {
            type: String,
            trim: true,
            default: ""
        }
    },
    {
        collection: "admins",
        timestamps: true
    }
)

AdminSchema.methods.verifyPassword = async function (plainPassword) {
    if (!plainPassword || !this.passwordHash) return false
    return await bcrypt.compare(String(plainPassword), this.passwordHash)
}

AdminSchema.statics.hashPassword = async function (plainPassword) {
    return await bcrypt.hash(String(plainPassword), BCRYPT_COST)
}

export default mongoose.models.Admin || mongoose.model("Admin", AdminSchema)
