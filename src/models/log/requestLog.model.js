import mongoose from "mongoose"
import { getLogDbConnection } from "../../config/logDb.js"
import { ERROR_CATEGORIES } from "../../utils/errorClassifier.js"

const TimingsSchema = new mongoose.Schema(
    {
        db: { type: Number, default: 0 },
        razorpay: { type: Number, default: 0 },
        cloudinary: { type: Number, default: 0 },
        gemini: { type: Number, default: 0 },
        qstash: { type: Number, default: 0 }
    },
    { _id: false }
)

export const RequestLogSchema = new mongoose.Schema(
    {
        requestId: {
            type: String,
            required: true,
            trim: true
        },
        method: {
            type: String,
            required: true,
            uppercase: true,
            trim: true
        },
        route: {
            type: String,
            required: true,
            trim: true
        },
        status: {
            type: Number,
            required: true
        },
        durationMs: {
            type: Number,
            required: true
        },
        actorType: {
            type: String,
            enum: ["user", "admin", "system", "anonymous"],
            default: "anonymous"
        },
        userId: {
            type: mongoose.Schema.Types.ObjectId,
            default: null
        },
        role: {
            type: String,
            trim: true,
            default: "anonymous"
        },
        ip: {
            type: String,
            trim: true,
            default: ""
        },
        serverName: {
            type: String,
            trim: true,
            default: ""
        },
        eventId: {
            type: mongoose.Schema.Types.ObjectId,
            default: null
        },
        refs: {
            registrationId: { type: String, default: "" },
            expenseId: { type: String, default: "" },
            eventId: { type: String, default: "" },
            userId: { type: String, default: "" }
        },
        errorMessage: {
            type: String,
            default: ""
        },
        stack: {
            type: String,
            default: ""
        },
        errorFingerprint: {
            type: String,
            default: ""
        },
        errorCategory: {
            type: String,
            enum: [...ERROR_CATEGORIES, null],
            default: null
        },
        timings: {
            type: TimingsSchema,
            default: () => ({ db: 0, razorpay: 0, cloudinary: 0, gemini: 0, qstash: 0 })
        },
        timestamp: {
            type: Date,
            default: Date.now
        },
        expireAt: {
            type: Date
        }
    },
    {
        collection: "request_logs",
        autoIndex: false,
        versionKey: false
    }
)

export const getRequestLogModel = () => {
    const conn = getLogDbConnection()
    return conn.models.RequestLog || conn.model("RequestLog", RequestLogSchema)
}

export default getRequestLogModel
