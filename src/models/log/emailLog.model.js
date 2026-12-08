import mongoose from "mongoose"
import { getLogDbConnection } from "../../config/logDb.js"

export const EmailLogSchema = new mongoose.Schema(
    {
        type: {
            type: String,
            required: true,
            trim: true,
            default: "GENERIC"
        },
        maskedRecipient: {
            type: String,
            required: true,
            trim: true
        },
        status: {
            type: String,
            enum: ["queued", "sent", "failed", "retried"],
            required: true
        },
        error: {
            type: String,
            default: ""
        },
        messageId: {
            type: String,
            default: ""
        },
        provider: {
            type: String,
            default: ""
        },
        retryCount: {
            type: Number,
            default: 0
        },
        requestId: {
            type: String,
            default: ""
        },
        refType: {
            type: String,
            trim: true,
            default: ""
        },
        refId: {
            type: String,
            trim: true,
            default: ""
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
        collection: "email_log",
        autoIndex: false,
        versionKey: false
    }
)

export const getEmailLogModel = () => {
    const conn = getLogDbConnection()
    return conn.models.EmailLog || conn.model("EmailLog", EmailLogSchema)
}

export default getEmailLogModel
