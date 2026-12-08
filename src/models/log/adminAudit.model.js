import mongoose from "mongoose"
import { getLogDbConnection } from "../../config/logDb.js"

export const AdminAuditSchema = new mongoose.Schema(
    {
        actorType: {
            type: String,
            enum: ["admin", "system"],
            default: "admin",
            required: true
        },
        adminId: {
            type: mongoose.Schema.Types.ObjectId,
            default: null
        },
        adminEmail: {
            type: String,
            trim: true,
            lowercase: true,
            default: ""
        },
        action: {
            type: String,
            required: true,
            trim: true
        },
        target: {
            type: mongoose.Schema.Types.Mixed,
            default: () => ({ type: "system", id: "" })
        },
        before: {
            type: mongoose.Schema.Types.Mixed,
            default: null
        },
        after: {
            type: mongoose.Schema.Types.Mixed,
            default: null
        },
        diff: {
            type: mongoose.Schema.Types.Mixed,
            default: null
        },
        reason: {
            type: String,
            trim: true,
            default: ""
        },
        status: {
            type: String,
            enum: ["pending", "done", "failed", "unknown"],
            default: "pending"
        },
        error: {
            type: String,
            default: ""
        },
        ip: {
            type: String,
            trim: true,
            default: ""
        },
        userAgent: {
            type: String,
            trim: true,
            default: ""
        },
        requestId: {
            type: String,
            trim: true,
            default: ""
        },
        stepUp: {
            type: Boolean,
            default: false
        },
        createdAt: {
            type: Date,
            default: Date.now
        },
        completedAt: {
            type: Date,
            default: null
        }
    },
    {
        collection: "admin_audit",
        autoIndex: false,
        versionKey: false
    }
)

// Append-only protection: deny deletes on admin_audit
for (const op of ["deleteOne", "deleteMany", "findOneAndDelete", "findByIdAndDelete"]) {
    AdminAuditSchema.pre(op, function () {
        throw new Error("admin_audit is append-only and cannot be deleted")
    })
}

export const getAdminAuditModel = () => {
    const conn = getLogDbConnection()
    return conn.models.AdminAudit || conn.model("AdminAudit", AdminAuditSchema)
}

export default getAdminAuditModel
