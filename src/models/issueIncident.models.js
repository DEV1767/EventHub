import mongoose from "mongoose"

const auditEntrySchema = new mongoose.Schema(
    {
        action: { type: String, required: true },
        field: { type: String, default: "" },
        fromValue: { type: String, default: "" },
        toValue: { type: String, default: "" },
        note: { type: String, default: "" },
        adminId: { type: mongoose.Schema.Types.ObjectId, ref: "Admin", default: null },
        adminName: { type: String, default: "System" },
        createdAt: { type: Date, default: Date.now }
    },
    { _id: true }
)

const internalNoteSchema = new mongoose.Schema(
    {
        note: { type: String, required: true, trim: true, maxlength: 2000 },
        adminId: { type: mongoose.Schema.Types.ObjectId, ref: "Admin", default: null },
        adminName: { type: String, default: "Admin" },
        createdAt: { type: Date, default: Date.now }
    },
    { _id: true }
)

const issueIncidentSchema = new mongoose.Schema(
    {
        fingerprint: { type: String, required: true, unique: true, index: true },
        primaryReportId: { type: String, required: true, index: true },
        title: { type: String, required: true, trim: true, maxlength: 240 },
        category: {
            type: String,
            enum: [
                "Technical error",
                "Registration problem",
                "Payment problem",
                "AI chatbot problem",
                "Event information incorrect",
                "Login/authentication problem",
                "Other"
            ],
            default: "Technical error",
            index: true
        },
        severity: {
            type: String,
            enum: ["critical", "high", "medium", "low", "informational"],
            default: "medium",
            index: true
        },
        status: {
            type: String,
            enum: ["open", "investigating", "resolved"],
            default: "open",
            index: true
        },
        source: {
            type: String,
            enum: ["manual", "auto"],
            default: "manual"
        },
        occurrenceCount: { type: Number, default: 1, min: 1 },
        affectedUserKeys: { type: [String], default: [] },
        affectedUserCount: { type: Number, default: 1, min: 1 },
        firstOccurrence: { type: Date, default: Date.now, index: true },
        lastOccurrence: { type: Date, default: Date.now, index: true },
        resolvedAt: { type: Date, default: null },
        resolutionTimeMs: { type: Number, default: null },
        reopenedCount: { type: Number, default: 0 },
        assignedAdminId: { type: mongoose.Schema.Types.ObjectId, ref: "Admin", default: null, index: true },
        assignedAdminName: { type: String, default: "" },
        latestReportObjectId: { type: mongoose.Schema.Types.ObjectId, ref: "IssueReport", default: null },
        sampleError: {
            errorMessage: { type: String, default: "" },
            apiEndpoint: { type: String, default: "" },
            httpStatus: { type: Number, default: null },
            route: { type: String, default: "" }
        },
        lastNotifiedAt: { type: Date, default: null },
        internalNotes: { type: [internalNoteSchema], default: [] },
        auditHistory: { type: [auditEntrySchema], default: [] }
    },
    { timestamps: true }
)

issueIncidentSchema.index({ status: 1, severity: 1, lastOccurrence: -1 })
issueIncidentSchema.index({ category: 1, lastOccurrence: -1 })
issueIncidentSchema.index({ lastOccurrence: -1 })

export const IssueIncident =
    mongoose.models.IssueIncident || mongoose.model("IssueIncident", issueIncidentSchema)
