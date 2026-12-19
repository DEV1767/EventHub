import crypto from "crypto"
import fs from "fs"
import mongoose from "mongoose"
import Joi from "joi"
import { IssueIncident } from "../models/issueIncident.models.js"
import { IssueReport } from "../models/issueReport.models.js"
import User from "../models/user.models.js"
import Admin from "../models/admin.model.js"
import { getAlertLogModel } from "../models/log/alertLog.model.js"
import { connectLogDb } from "../config/logDb.js"
import { ApiError, ApiResponse } from "../utils/apiHandler.js"
import asyncHandler from "../utils/asyncHandler.js"
import { uploadOnCloudinary } from "../utils/cloudinary.js"
import { getReliableClientIp } from "../services/opsConfig.service.js"
import { withAudit } from "../services/audit.service.js"

const ISSUE_CATEGORIES = [
    "Technical error",
    "Registration problem",
    "Payment problem",
    "AI chatbot problem",
    "Event information incorrect",
    "Login/authentication problem",
    "Other"
]

const ISSUE_SEVERITIES = ["critical", "high", "medium", "low", "informational"]
const ISSUE_STATUSES = ["open", "investigating", "resolved"]

const sanitizeSensitiveText = (input = "") => {
    return String(input || "")
        .replace(/Bearer\s+[A-Za-z0-9\-._~+/]+=*/gi, "Bearer [REDACTED]")
        .replace(/(password|passwd|pwd|secret|token|accessToken|refreshToken|apiKey|authorization|razorpay_signature|upi)\s*[:=]\s*["']?[^"'\s,&]+["']?/gi, "$1=[REDACTED]")
        .replace(/([?&](?:token|accessToken|refreshToken|key|secret|password)=)[^&#]+/gi, "$1[REDACTED]")
        .trim()
}

const sanitizeUrl = (rawUrl = "") => {
    const cleaned = sanitizeSensitiveText(rawUrl)
    try {
        const parsed = new URL(cleaned)
        for (const key of Array.from(parsed.searchParams.keys())) {
            if (/token|password|secret|key|auth|sig/i.test(key)) {
                parsed.searchParams.set(key, "[REDACTED]")
            }
        }
        return parsed.toString().slice(0, 1000)
    } catch {
        return cleaned.slice(0, 1000)
    }
}

const generateReportId = () => {
    const d = new Date()
    const ymd = `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, "0")}${String(d.getUTCDate()).padStart(2, "0")}`
    const rand = crypto.randomBytes(3).toString("hex").toUpperCase()
    return `ISS-${ymd}-${rand}`
}

export const computeIssueFingerprint = ({
    source = "manual",
    category = "Technical error",
    errorMessage = "",
    stackTrace = "",
    apiEndpoint = "",
    httpStatus = null,
    route = "",
    title = ""
}) => {
    const normErr = sanitizeSensitiveText(errorMessage)
        .toLowerCase()
        .replace(/[0-9a-f]{24}/g, "<id>")
        .replace(/\b\d{4,}\b/g, "<num>")
        .slice(0, 180)
    const firstFrame = String(stackTrace || "")
        .split("\n")
        .map((l) => l.trim())
        .find((l) => l.startsWith("at ")) || ""
    const normEndpoint = String(apiEndpoint || "")
        .split("?")[0]
        .replace(/[0-9a-f]{24}/gi, ":id")
        .toLowerCase()
    const normRoute = String(route || "").split("?")[0].replace(/[0-9a-f]{24}/gi, ":id").toLowerCase()

    const basis =
        normErr || normEndpoint || httpStatus
            ? `tech|${category}|${normEndpoint}|${httpStatus || ""}|${normErr}|${firstFrame.slice(0, 100)}|${normRoute}`
            : `manual|${source}|${category}|${normRoute}|${String(title || "").toLowerCase().trim().slice(0, 120)}`

    return crypto.createHash("sha256").update(basis).digest("hex").slice(0, 20)
}

export const classifyIssueSeverity = ({
    category = "Technical error",
    httpStatus = null,
    errorMessage = "",
    source = "manual"
}) => {
    const status = Number(httpStatus) || 0
    const msg = String(errorMessage || "").toLowerCase()

    if (
        status >= 500 ||
        (category === "Payment problem" && (status >= 400 || /fail|error|crash|deduct|stuck/.test(msg))) ||
        (category === "Registration problem" && (status >= 500 || /crash|unhandled|cannot read/.test(msg))) ||
        /uncaught|typeerror|referenceerror|out of memory/.test(msg)
    ) {
        return "critical"
    }
    if (
        category === "Login/authentication problem" ||
        category === "AI chatbot problem" ||
        category === "Payment problem" ||
        status === 429 ||
        status === 408 ||
        /timeout|timed out|failed to fetch/.test(msg)
    ) {
        return "high"
    }
    if (
        category === "Registration problem" ||
        category === "Event information incorrect" ||
        category === "Technical error" ||
        status >= 400
    ) {
        return "medium"
    }
    if (source === "auto") return "low"
    return "informational"
}

const manualIssueSchema = Joi.object({
    category: Joi.string().valid(...ISSUE_CATEGORIES).default("Other"),
    title: Joi.string().trim().max(240).allow(""),
    description: Joi.string().trim().min(5).max(4000).required(),
    expectedBehaviour: Joi.string().trim().max(2000).allow(""),
    actualBehaviour: Joi.string().trim().max(2000).allow(""),
    pageUrl: Joi.string().max(1000).allow(""),
    route: Joi.string().max(300).allow(""),
    browserInfo: Joi.string().max(400).allow(""),
    deviceInfo: Joi.string().max(200).allow(""),
    errorMessage: Joi.string().max(1500).allow(""),
    stackTrace: Joi.string().max(6000).allow(""),
    apiEndpoint: Joi.string().max(400).allow(""),
    httpStatus: Joi.number().integer().min(100).max(599).allow(null, ""),
    requestId: Joi.string().max(120).allow("")
})

const autoIssueSchema = Joi.object({
    category: Joi.string().valid(...ISSUE_CATEGORIES).default("Technical error"),
    title: Joi.string().trim().max(240).allow(""),
    description: Joi.string().trim().max(4000).allow(""),
    pageUrl: Joi.string().max(1000).allow(""),
    route: Joi.string().max(300).allow(""),
    browserInfo: Joi.string().max(400).allow(""),
    deviceInfo: Joi.string().max(200).allow(""),
    errorMessage: Joi.string().trim().min(1).max(1500).required(),
    stackTrace: Joi.string().max(6000).allow(""),
    apiEndpoint: Joi.string().max(400).allow(""),
    httpStatus: Joi.number().integer().min(100).max(599).allow(null, ""),
    requestId: Joi.string().max(120).allow("")
})

const maybeNotifyAdminForIncident = async (incident, { isNewCritical, isReopenedCritical }) => {
    if (!isNewCritical && !isReopenedCritical) return
    const now = Date.now()
    if (incident.lastNotifiedAt && now - new Date(incident.lastNotifiedAt).getTime() < 15 * 60 * 1000) {
        return
    }
    try {
        await connectLogDb()
        const AlertLog = getAlertLogModel()
        const reason = isReopenedCritical
            ? `Previously resolved critical issue reappeared (${incident.primaryReportId})`
            : `New critical issue reported (${incident.primaryReportId})`
        await AlertLog.create({
            type: "HIGH_ERROR_RATE",
            routePattern: incident.sampleError?.apiEndpoint || incident.sampleError?.route || "/issues",
            message: `${reason}: ${incident.title}`,
            errorRatePercent: 100,
            totalRequests: incident.occurrenceCount,
            errorRequests: incident.occurrenceCount,
            windowStart: incident.firstOccurrence,
            windowEnd: incident.lastOccurrence,
            notifiedVia: ["in_app"]
        })
        incident.lastNotifiedAt = new Date(now)
        await incident.save()
    } catch {
        // Non-blocking notification failure must not fail report submission
    }
}

const recordIssueCore = async ({ req, payload, source = "manual", screenshotUrl = "", screenshotPublicId = "" }) => {
    const clientIp = getReliableClientIp(req) || "unknown"
    let reporterUser = null
    if (req.optionalUser?._id && mongoose.isValidObjectId(req.optionalUser._id)) {
        reporterUser = await User.findById(req.optionalUser._id)
            .select("_id name email role")
            .lean()
            .catch(() => null)
    }

    const reporterKey = reporterUser?._id ? `user:${reporterUser._id}` : `ip:${clientIp}`
    const cleanErrMsg = sanitizeSensitiveText(payload.errorMessage || "")
    const cleanStack = sanitizeSensitiveText(payload.stackTrace || "")
    const cleanEndpoint = sanitizeUrl(payload.apiEndpoint || "")
    const cleanPageUrl = sanitizeUrl(payload.pageUrl || "")
    const cleanRoute = String(payload.route || "").slice(0, 300)
    const httpStatus = payload.httpStatus ? Number(payload.httpStatus) : null

    const computedTitle =
        String(payload.title || "").trim() ||
        (cleanErrMsg ? cleanErrMsg.slice(0, 120) : String(payload.description || "").slice(0, 120)) ||
        `${payload.category} report`

    const fingerprint = computeIssueFingerprint({
        source,
        category: payload.category,
        errorMessage: cleanErrMsg,
        stackTrace: cleanStack,
        apiEndpoint: cleanEndpoint,
        httpStatus,
        route: cleanRoute,
        title: computedTitle
    })

    const severity = classifyIssueSeverity({
        category: payload.category,
        httpStatus,
        errorMessage: cleanErrMsg || payload.description,
        source
    })

    const now = new Date()
    let incident = await IssueIncident.findOne({ fingerprint })
    let isNewCritical = false
    let isReopenedCritical = false

    // Prevent automatic error flooding: if the same reporterKey hit this auto fingerprint within 5 min, only bump count
    if (source === "auto" && incident) {
        const recentDup = await IssueReport.findOne({
            fingerprint,
            reporterKey,
            source: "auto",
            createdAt: { $gte: new Date(Date.now() - 5 * 60 * 1000) }
        })
            .select("reportId")
            .lean()

        if (recentDup) {
            await IssueIncident.updateOne(
                { _id: incident._id },
                {
                    $inc: { occurrenceCount: 1 },
                    $set: { lastOccurrence: now }
                }
            )
            return {
                reportId: recentDup.reportId,
                incidentId: incident._id,
                deduplicated: true,
                status: incident.status
            }
        }
    }

    const reportId = generateReportId()

    if (!incident) {
        incident = await IssueIncident.create({
            fingerprint,
            primaryReportId: reportId,
            title: computedTitle.slice(0, 240),
            category: payload.category,
            severity,
            status: "open",
            source,
            occurrenceCount: 1,
            affectedUserKeys: [reporterKey],
            affectedUserCount: 1,
            firstOccurrence: now,
            lastOccurrence: now,
            sampleError: {
                errorMessage: cleanErrMsg.slice(0, 500),
                apiEndpoint: cleanEndpoint.slice(0, 300),
                httpStatus,
                route: cleanRoute
            },
            auditHistory: [
                {
                    action: "incident.created",
                    field: "status",
                    toValue: "open",
                    note: `Initial ${source} report (${reportId})`,
                    adminName: reporterUser?.name || "System"
                }
            ]
        })
        if (severity === "critical") isNewCritical = true
    } else {
        const wasResolvedCritical = incident.status === "resolved" && incident.severity === "critical"
        const hasReporter = incident.affectedUserKeys.includes(reporterKey)
        if (!hasReporter && incident.affectedUserKeys.length < 500) {
            incident.affectedUserKeys.push(reporterKey)
        }
        incident.affectedUserCount = Math.max(incident.affectedUserCount, incident.affectedUserKeys.length)
        incident.occurrenceCount += 1
        incident.lastOccurrence = now
        if (incident.status === "resolved") {
            incident.status = "open"
            incident.reopenedCount = (incident.reopenedCount || 0) + 1
            incident.resolvedAt = null
            incident.resolutionTimeMs = null
            incident.auditHistory.push({
                action: "incident.reopened",
                field: "status",
                fromValue: "resolved",
                toValue: "open",
                note: `Reoccurred via ${source} report (${reportId})`,
                adminName: "System"
            })
            if (wasResolvedCritical) isReopenedCritical = true
        }
        await incident.save()
    }

    const report = await IssueReport.create({
        reportId,
        incidentId: incident._id,
        fingerprint,
        source,
        category: payload.category,
        severity: incident.severity,
        status: incident.status,
        title: computedTitle.slice(0, 240),
        description: sanitizeSensitiveText(payload.description || cleanErrMsg || computedTitle).slice(0, 4000),
        expectedBehaviour: sanitizeSensitiveText(payload.expectedBehaviour || "").slice(0, 2000),
        actualBehaviour: sanitizeSensitiveText(payload.actualBehaviour || "").slice(0, 2000),
        screenshotUrl,
        screenshotPublicId,
        pageUrl: cleanPageUrl,
        route: cleanRoute,
        browserInfo: String(payload.browserInfo || req.headers["user-agent"] || "").slice(0, 400),
        deviceInfo: String(payload.deviceInfo || "").slice(0, 200),
        errorMessage: cleanErrMsg.slice(0, 1500),
        stackTrace: cleanStack.slice(0, 6000),
        apiEndpoint: cleanEndpoint.slice(0, 400),
        httpStatus,
        requestId: String(payload.requestId || req.headers["x-request-id"] || "").slice(0, 120),
        userId: reporterUser?._id || null,
        reporterName: reporterUser?.name || "",
        reporterEmail: reporterUser?.email || "",
        reporterRole: reporterUser?.role || req.optionalUser?.role || "guest",
        reporterKey
    })

    if (!incident.latestReportObjectId) {
        incident.latestReportObjectId = report._id
        await incident.save().catch(() => {})
    }

    await maybeNotifyAdminForIncident(incident, { isNewCritical, isReopenedCritical })

    return {
        reportId: report.reportId,
        incidentId: incident._id,
        deduplicated: false,
        status: incident.status
    }
}

export const submitIssueReport = asyncHandler(async (req, res) => {
    const file = req.file || null
    try {
        const { error, value } = manualIssueSchema.validate(req.body || {}, {
            abortEarly: false,
            stripUnknown: true
        })
        if (error) {
            throw new ApiError(400, error.details.map((d) => d.message).join("; "))
        }

        let screenshotUrl = ""
        let screenshotPublicId = ""
        if (file?.path) {
            const uploaded = await uploadOnCloudinary(file.path, "eventhub-issues")
            if (uploaded?.secure_url || uploaded?.url) {
                screenshotUrl = uploaded.secure_url || uploaded.url
                screenshotPublicId = uploaded.public_id || ""
            }
        }

        const result = await recordIssueCore({
            req,
            payload: value,
            source: "manual",
            screenshotUrl,
            screenshotPublicId
        })

        return res.status(201).json(
            new ApiResponse(
                201,
                {
                    reportId: result.reportId,
                    status: result.status
                },
                "Issue report submitted successfully. Thank you for helping us improve EventHub."
            )
        )
    } finally {
        if (file?.path) {
            fs.promises.unlink(file.path).catch(() => {})
        }
    }
})

export const submitAutoErrorReport = asyncHandler(async (req, res) => {
    const { error, value } = autoIssueSchema.validate(req.body || {}, {
        abortEarly: false,
        stripUnknown: true
    })
    if (error) {
        throw new ApiError(400, error.details.map((d) => d.message).join("; "))
    }

    const result = await recordIssueCore({
        req,
        payload: value,
        source: "auto"
    })

    return res.status(202).json(
        new ApiResponse(202, { reportId: result.reportId, deduplicated: result.deduplicated }, "Diagnostic recorded")
    )
})

const buildIncidentFilter = (query = {}) => {
    const filter = {}
    if (query.severity && ISSUE_SEVERITIES.includes(query.severity)) filter.severity = query.severity
    if (query.category && ISSUE_CATEGORIES.includes(query.category)) filter.category = query.category
    if (query.status && ISSUE_STATUSES.includes(query.status)) filter.status = query.status
    if (query.from || query.to) {
        filter.lastOccurrence = {}
        if (query.from) {
            const d = new Date(query.from)
            if (!Number.isNaN(d.getTime())) filter.lastOccurrence.$gte = d
        }
        if (query.to) {
            const d = new Date(query.to)
            if (!Number.isNaN(d.getTime())) {
                d.setHours(23, 59, 59, 999)
                filter.lastOccurrence.$lte = d
            }
        }
        if (Object.keys(filter.lastOccurrence).length === 0) delete filter.lastOccurrence
    }
    if (query.q && String(query.q).trim()) {
        const escaped = String(query.q).trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
        const regex = new RegExp(escaped, "i")
        filter.$or = [
            { primaryReportId: regex },
            { title: regex },
            { "sampleError.errorMessage": regex },
            { "sampleError.apiEndpoint": regex },
            { fingerprint: regex }
        ]
    }
    return filter
}

export const getAdminIssueReports = asyncHandler(async (req, res) => {
    const page = Math.max(1, Number(req.query.page) || 1)
    const limit = Math.min(50, Math.max(5, Number(req.query.limit) || 20))
    const filter = buildIncidentFilter(req.query)

    const startOfToday = new Date()
    startOfToday.setHours(0, 0, 0, 0)
    const staleHighCutoff = new Date(Date.now() - 24 * 60 * 60 * 1000)

    const [
        incidents,
        totalFiltered,
        totalReportsCount,
        openCount,
        criticalCount,
        highCount,
        resolvedCount,
        todayCount,
        staleHighCount,
        reopenedCriticalCount,
        admins
    ] = await Promise.all([
        IssueIncident.find(filter)
            .sort({ lastOccurrence: -1 })
            .skip((page - 1) * limit)
            .limit(limit)
            .populate("latestReportObjectId", "reporterName reporterEmail reporterRole reportId")
            .lean(),
        IssueIncident.countDocuments(filter),
        IssueReport.countDocuments({}),
        IssueIncident.countDocuments({ status: { $in: ["open", "investigating"] } }),
        IssueIncident.countDocuments({ severity: "critical", status: { $ne: "resolved" } }),
        IssueIncident.countDocuments({ severity: "high", status: { $ne: "resolved" } }),
        IssueIncident.countDocuments({ status: "resolved" }),
        IssueReport.countDocuments({ createdAt: { $gte: startOfToday } }),
        IssueIncident.countDocuments({
            severity: "high",
            status: { $ne: "resolved" },
            firstOccurrence: { $lte: staleHighCutoff }
        }),
        IssueIncident.countDocuments({
            severity: "critical",
            status: { $ne: "resolved" },
            reopenedCount: { $gt: 0 }
        }),
        Admin.find({ isActive: true }).select("_id name email").lean().catch(() => [])
    ])

    return res.status(200).json(
        new ApiResponse(
            200,
            {
                summary: {
                    totalReports: totalReportsCount,
                    openIncidents: openCount,
                    criticalOpen: criticalCount,
                    highOpen: highCount,
                    resolvedIncidents: resolvedCount,
                    reportsToday: todayCount,
                    staleHighOpen: staleHighCount,
                    reopenedCritical: reopenedCriticalCount
                },
                incidents,
                admins,
                pagination: {
                    page,
                    limit,
                    total: totalFiltered,
                    totalPages: Math.max(1, Math.ceil(totalFiltered / limit))
                }
            },
            "Issue reports fetched"
        )
    )
})

export const getAdminIssueAnalytics = asyncHandler(async (req, res) => {
    const days = Math.min(90, Math.max(1, Number(req.query.days) || 14))
    const fromDate = req.query.from ? new Date(req.query.from) : new Date(Date.now() - days * 24 * 60 * 60 * 1000)
    const toDate = req.query.to ? new Date(req.query.to) : new Date()
    if (!Number.isNaN(toDate.getTime())) toDate.setHours(23, 59, 59, 999)

    const reportDateMatch = {
        createdAt: {
            $gte: Number.isNaN(fromDate.getTime()) ? new Date(Date.now() - 14 * 86400000) : fromDate,
            $lte: Number.isNaN(toDate.getTime()) ? new Date() : toDate
        }
    }
    const incidentDateMatch = {
        lastOccurrence: reportDateMatch.createdAt
    }

    const [overTime, bySeverity, byCategory, openVsResolved, topErrors, resolutionTrend] = await Promise.all([
        IssueReport.aggregate([
            { $match: reportDateMatch },
            {
                $group: {
                    _id: { $dateToString: { format: "%Y-%m-%d", date: "$createdAt" } },
                    count: { $sum: 1 }
                }
            },
            { $sort: { _id: 1 } }
        ]),
        IssueIncident.aggregate([
            { $match: incidentDateMatch },
            { $group: { _id: "$severity", count: { $sum: 1 }, occurrences: { $sum: "$occurrenceCount" } } }
        ]),
        IssueIncident.aggregate([
            { $match: incidentDateMatch },
            { $group: { _id: "$category", count: { $sum: 1 }, occurrences: { $sum: "$occurrenceCount" } } },
            { $sort: { occurrences: -1 } }
        ]),
        IssueIncident.aggregate([
            { $match: incidentDateMatch },
            { $group: { _id: "$status", count: { $sum: 1 } } }
        ]),
        IssueIncident.find(incidentDateMatch)
            .sort({ occurrenceCount: -1 })
            .limit(8)
            .select("primaryReportId title severity category occurrenceCount affectedUserCount status")
            .lean(),
        IssueIncident.aggregate([
            {
                $match: {
                    status: "resolved",
                    resolvedAt: reportDateMatch.createdAt,
                    resolutionTimeMs: { $gt: 0 }
                }
            },
            {
                $group: {
                    _id: { $dateToString: { format: "%Y-%m-%d", date: "$resolvedAt" } },
                    avgHours: { $avg: { $divide: ["$resolutionTimeMs", 3600000] } },
                    resolvedCount: { $sum: 1 }
                }
            },
            { $sort: { _id: 1 } }
        ])
    ])

    return res.status(200).json(
        new ApiResponse(
            200,
            {
                overTime,
                bySeverity,
                byCategory,
                openVsResolved,
                topErrors,
                resolutionTrend
            },
            "Issue analytics fetched"
        )
    )
})

export const getAdminIssueDetail = asyncHandler(async (req, res) => {
    const { id } = req.params
    const incident = mongoose.isValidObjectId(id)
        ? await IssueIncident.findById(id).lean()
        : await IssueIncident.findOne({ primaryReportId: id }).lean()

    if (!incident) {
        throw new ApiError(404, "Issue incident not found")
    }

    const relatedReports = await IssueReport.find({ fingerprint: incident.fingerprint })
        .sort({ createdAt: -1 })
        .limit(25)
        .lean()

    return res.status(200).json(
        new ApiResponse(200, { incident, relatedReports }, "Issue detail fetched")
    )
})

export const updateAdminIssue = asyncHandler(async (req, res) => {
    const { id } = req.params
    const { severity, status, assignedAdminId, note = "", reason = "" } = req.body || {}

    const incident = mongoose.isValidObjectId(id)
        ? await IssueIncident.findById(id)
        : await IssueIncident.findOne({ primaryReportId: id })

    if (!incident) {
        throw new ApiError(404, "Issue incident not found")
    }

    const adminName = req.admin?.name || req.admin?.email || "Admin"
    const adminId = req.admin?._id || null

    const { result } = await withAudit({
        req,
        action: "issue.update",
        target: { type: "issue_incident", id: String(incident._id) },
        reason: reason || note || "Admin updated issue incident",
        stepUp: false,
        getBefore: async () => ({
            severity: incident.severity,
            status: incident.status,
            assignedAdminId: incident.assignedAdminId ? String(incident.assignedAdminId) : null
        }),
        perform: async () => {
            if (severity && ISSUE_SEVERITIES.includes(severity) && severity !== incident.severity) {
                incident.auditHistory.push({
                    action: "severity.change",
                    field: "severity",
                    fromValue: incident.severity,
                    toValue: severity,
                    adminId,
                    adminName
                })
                incident.severity = severity
            }

            if (status && ISSUE_STATUSES.includes(status) && status !== incident.status) {
                const prevStatus = incident.status
                incident.auditHistory.push({
                    action: status === "resolved" ? "status.resolved" : prevStatus === "resolved" ? "status.reopened" : "status.change",
                    field: "status",
                    fromValue: prevStatus,
                    toValue: status,
                    adminId,
                    adminName
                })
                incident.status = status
                if (status === "resolved") {
                    incident.resolvedAt = new Date()
                    incident.resolutionTimeMs = Math.max(1000, incident.resolvedAt.getTime() - new Date(incident.firstOccurrence).getTime())
                } else {
                    if (prevStatus === "resolved") {
                        incident.reopenedCount = (incident.reopenedCount || 0) + 1
                    }
                    incident.resolvedAt = null
                    incident.resolutionTimeMs = null
                }
            }

            if (assignedAdminId !== undefined) {
                if (!assignedAdminId) {
                    if (incident.assignedAdminId) {
                        incident.auditHistory.push({
                            action: "assignment.change",
                            field: "assignedAdminId",
                            fromValue: incident.assignedAdminName || String(incident.assignedAdminId),
                            toValue: "Unassigned",
                            adminId,
                            adminName
                        })
                    }
                    incident.assignedAdminId = null
                    incident.assignedAdminName = ""
                } else if (mongoose.isValidObjectId(assignedAdminId)) {
                    const targetAdmin = await Admin.findById(assignedAdminId).select("_id name email").lean()
                    if (targetAdmin) {
                        const targetLabel = targetAdmin.name || targetAdmin.email
                        incident.auditHistory.push({
                            action: "assignment.change",
                            field: "assignedAdminId",
                            fromValue: incident.assignedAdminName || "Unassigned",
                            toValue: targetLabel,
                            adminId,
                            adminName
                        })
                        incident.assignedAdminId = targetAdmin._id
                        incident.assignedAdminName = targetLabel
                    }
                }
            }

            if (note && String(note).trim()) {
                const cleanNote = String(note).trim().slice(0, 2000)
                incident.internalNotes.push({
                    note: cleanNote,
                    adminId,
                    adminName
                })
                incident.auditHistory.push({
                    action: "note.added",
                    field: "internalNotes",
                    note: cleanNote.slice(0, 200),
                    adminId,
                    adminName
                })
            }

            await incident.save()
            await IssueReport.updateMany(
                { fingerprint: incident.fingerprint },
                { $set: { status: incident.status, severity: incident.severity } }
            ).catch(() => {})

            return {
                severity: incident.severity,
                status: incident.status,
                assignedAdminId: incident.assignedAdminId ? String(incident.assignedAdminId) : null
            }
        },
        getAfter: async (afterState) => afterState
    })

    const updated = await IssueIncident.findById(incident._id).lean()
    return res.status(200).json(new ApiResponse(200, { incident: updated, result }, "Issue updated"))
})
