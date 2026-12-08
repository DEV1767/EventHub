import mongoose from "mongoose"
import { getLogDbConnection } from "../../config/logDb.js"
import { ERROR_CATEGORIES } from "../../utils/errorClassifier.js"

export const ErrorGroupSchema = new mongoose.Schema(
    {
        fingerprint: {
            type: String,
            required: true,
            trim: true
        },
        category: {
            type: String,
            enum: ERROR_CATEGORIES,
            default: "Other"
        },
        message: {
            type: String,
            default: ""
        },
        route: {
            type: String,
            default: ""
        },
        routesAffected: {
            type: [String],
            default: []
        },
        status: {
            type: Number,
            default: 500
        },
        count: {
            type: Number,
            default: 0
        },
        firstSeen: {
            type: Date,
            default: Date.now
        },
        lastSeen: {
            type: Date,
            default: Date.now
        },
        sampleRequestIds: {
            type: [String],
            default: []
        },
        resolved: {
            type: Boolean,
            default: false
        },
        pinned: {
            type: Boolean,
            default: false
        },
        expireAt: {
            type: Date
        }
    },
    {
        collection: "error_groups",
        autoIndex: false,
        versionKey: false
    }
)

export const getErrorGroupModel = () => {
    const conn = getLogDbConnection()
    return conn.models.ErrorGroup || conn.model("ErrorGroup", ErrorGroupSchema)
}

export default getErrorGroupModel
