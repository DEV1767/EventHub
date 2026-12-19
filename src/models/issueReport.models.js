import mongoose from "mongoose"

const issueReportSchema = new mongoose.Schema(
    {
        reportId: { type: String, required: true, unique: true, index: true },
        incidentId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: "IssueIncident",
            required: true,
            index: true
        },
        fingerprint: { type: String, required: true, index: true },
        source: {
            type: String,
            enum: ["manual", "auto"],
            default: "manual",
            index: true
        },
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
        title: { type: String, required: true, trim: true, maxlength: 240 },
        description: { type: String, required: true, trim: true, maxlength: 4000 },
        expectedBehaviour: { type: String, default: "", trim: true, maxlength: 2000 },
        actualBehaviour: { type: String, default: "", trim: true, maxlength: 2000 },
        screenshotUrl: { type: String, default: "" },
        screenshotPublicId: { type: String, default: "" },
        pageUrl: { type: String, default: "", maxlength: 1000 },
        route: { type: String, default: "", maxlength: 300 },
        browserInfo: { type: String, default: "", maxlength: 400 },
        deviceInfo: { type: String, default: "", maxlength: 200 },
        errorMessage: { type: String, default: "", maxlength: 1500 },
        stackTrace: { type: String, default: "", maxlength: 6000 },
        apiEndpoint: { type: String, default: "", maxlength: 400 },
        httpStatus: { type: Number, default: null },
        requestId: { type: String, default: "", maxlength: 120, index: true },
        userId: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null, index: true },
        reporterName: { type: String, default: "" },
        reporterEmail: { type: String, default: "" },
        reporterRole: { type: String, default: "guest" },
        reporterKey: { type: String, default: "", index: true }
    },
    { timestamps: true }
)

issueReportSchema.index({ fingerprint: 1, createdAt: -1 })
issueReportSchema.index({ status: 1, severity: 1, createdAt: -1 })
issueReportSchema.index({ category: 1, createdAt: -1 })
issueReportSchema.index({ userId: 1, createdAt: -1 })

export const IssueReport =
    mongoose.models.IssueReport || mongoose.model("IssueReport", issueReportSchema)
