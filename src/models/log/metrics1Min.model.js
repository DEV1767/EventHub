import mongoose from "mongoose"
import { getLogDbConnection } from "../../config/logDb.js"

const LatencyBucketsSchema = new mongoose.Schema(
    {
        le_10: { type: Number, default: 0 },
        le_25: { type: Number, default: 0 },
        le_50: { type: Number, default: 0 },
        le_100: { type: Number, default: 0 },
        le_250: { type: Number, default: 0 },
        le_500: { type: Number, default: 0 },
        le_1000: { type: Number, default: 0 },
        le_2500: { type: Number, default: 0 },
        le_5000: { type: Number, default: 0 },
        le_inf: { type: Number, default: 0 }
    },
    { _id: false }
)

export const Metrics1MinSchema = new mongoose.Schema(
    {
        minute: {
            type: Date,
            required: true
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
        count: {
            type: Number,
            default: 0
        },
        count2xx: {
            type: Number,
            default: 0
        },
        count3xx: {
            type: Number,
            default: 0
        },
        count4xx: {
            type: Number,
            default: 0
        },
        count5xx: {
            type: Number,
            default: 0
        },
        errorCount: {
            type: Number,
            default: 0
        },
        sumDurationMs: {
            type: Number,
            default: 0
        },
        maxDurationMs: {
            type: Number,
            default: 0
        },
        latencyBuckets: {
            type: LatencyBucketsSchema,
            default: () => ({})
        },
        lastErrorMessage: {
            type: String,
            default: ""
        },
        lastSeen: {
            type: Date,
            default: Date.now
        },
        expireAt: {
            type: Date
        }
    },
    {
        collection: "metrics_1min",
        autoIndex: false,
        versionKey: false
    }
)

export const getMetrics1MinModel = () => {
    const conn = getLogDbConnection()
    return conn.models.Metrics1Min || conn.model("Metrics1Min", Metrics1MinSchema)
}

export default getMetrics1MinModel
