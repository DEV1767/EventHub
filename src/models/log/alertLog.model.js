import mongoose from "mongoose"
import { getLogDbConnection } from "../../config/logDb.js"

export const AlertLogSchema = new mongoose.Schema(
    {
        alertKey: {
            type: String,
            required: true,
            trim: true
        },
        category: {
            type: String,
            required: true,
            trim: true
        },
        severity: {
            type: String,
            enum: ["warning", "critical"],
            default: "warning"
        },
        title: {
            type: String,
            required: true
        },
        message: {
            type: String,
            required: true
        },
        metrics: {
            type: mongoose.Schema.Types.Mixed,
            default: {}
        },
        topErrorGroup: {
            type: mongoose.Schema.Types.Mixed,
            default: null
        },
        emailSent: {
            type: Boolean,
            default: false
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
        collection: "alerts_log",
        autoIndex: false,
        versionKey: false
    }
)

export const getAlertLogModel = () => {
    const conn = getLogDbConnection()
    return conn.models.AlertLog || conn.model("AlertLog", AlertLogSchema)
}

export default getAlertLogModel
