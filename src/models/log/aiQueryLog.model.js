import mongoose from "mongoose"
import { getLogDbConnection } from "../../config/logDb.js"

export const AiQueryLogSchema = new mongoose.Schema(
    {
        kind: {
            type: String,
            enum: ["rag", "agent"],
            required: true
        },
        source: {
            type: String,
            trim: true,
            default: "node-rag"
        },
        eventId: {
            type: String,
            trim: true,
            default: ""
        },
        eventTitle: {
            type: String,
            trim: true,
            default: ""
        },
        userId: {
            type: String,
            trim: true,
            default: ""
        },
        userRole: {
            type: String,
            trim: true,
            default: "anonymous"
        },
        query: {
            type: String,
            default: ""
        },
        answer: {
            type: String,
            default: ""
        },
        toolUsed: {
            type: String,
            trim: true,
            default: ""
        },
        llmCalled: {
            type: Boolean,
            default: false
        },
        provider: {
            type: String,
            trim: true,
            default: ""
        },
        model: {
            type: String,
            trim: true,
            default: ""
        },
        promptTokens: {
            type: Number,
            default: 0
        },
        completionTokens: {
            type: Number,
            default: 0
        },
        totalTokens: {
            type: Number,
            default: 0
        },
        estimatedTokens: {
            type: Boolean,
            default: false
        },
        latencyMs: {
            type: Number,
            default: 0
        },
        status: {
            type: String,
            enum: ["success", "blocked", "fallback", "error"],
            default: "success"
        },
        errorMessage: {
            type: String,
            default: ""
        },
        requestId: {
            type: String,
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
        collection: "ai_query_logs",
        autoIndex: false,
        versionKey: false
    }
)

export const getAiQueryLogModel = () => {
    const conn = getLogDbConnection()
    return conn.models.AiQueryLog || conn.model("AiQueryLog", AiQueryLogSchema)
}

export default getAiQueryLogModel
