import { Router } from "express"
import {
    adminLogin,
    adminLogout,
    getAdminMe,
    requestStepUp,
    verifyStepUp,
    getAdminAuditLogs,
    runSelfTestDangerous
} from "../controllers/adminAuth.controllers.js"
import {
    getAdminOverview,
    getAdminEndpoints,
    getAdminErrorGroups,
    getAdminLogs,
    getAdminLogDetail,
    getAdminEmails,
    resendAdminEmail,
    deleteSingleLog,
    pinLog,
    unpinLog,
    resolveErrorGroup,
    unresolveErrorGroup,
    deleteLogsByFilter,
    clearAllLogs,
    purgeLogsDatabase,
    continueLogDeleteJob,
    normalizeLogDeleteFilter,
    getAdminAiLogs,
    testAdminRagHealth,
    refreshAdminCacheHandler
} from "../controllers/adminMonitor.controllers.js"
import {
    detectPatchSensitiveRequirement,
    globalAdminSearch,
    listAdminRecords,
    getAdminRecordDetail,
    getAdminRecordImpact,
    patchAdminRecord,
    softDeleteAdminRecord,
    restoreAdminRecord,
    purgeAdminRecord,
    executeBulkAdminAction,
    suspendUser,
    restrictUser,
    unsuspendUser,
    forceLogoutUser,
    resendUserVerification,
    triggerUserPasswordReset,
    confirmStuckRegistration,
    recountEventTeamsHandler,
    recalculateEventBudgetHandler,
    updateUserSubscriptionHandler,
    updateEventSubscriptionHandler,
    adjustUserWalletHandler,
    getWalletRazorpayMonitorHandler
} from "../controllers/adminManagement.controllers.js"
import {
    getAdminInquiriesHandler,
    updateAdminInquiryHandler,
    deleteAdminInquiryHandler
} from "../controllers/contactBooking.controllers.js"
import {
    getLiveOpsDashboard,
    getRateLimitConfig,
    updateRateLimitConfig,
    addWhitelistEntry,
    removeWhitelistEntry,
    banIpAddress,
    unblockIpAddress,
    getNeedsReviewUsers,
    resolveNeedsReviewUser,
    toggleSwitchesHandler,
    getAlertsAndThresholds,
    updateAlertThresholds,
    getBillingConfigHandler,
    updateBillingConfigHandler,
    getServerLoadMonitorHandler,
    clearServerLoadMonitorHandler
} from "../controllers/adminOps.controllers.js"
import {
    getAdminIssueReports,
    getAdminIssueAnalytics,
    getAdminIssueDetail,
    updateAdminIssue
} from "../controllers/issueReport.controllers.js"
import {
    adminCors,
    adminNoStore,
    adminIpAllowlist,
    adminLoginRateLimiter,
    adminSessionRateLimiter,
    adminAuth,
    requireStepUp
} from "../middlewares/adminAuth.middleware.js"
import { hashTarget } from "../services/audit.service.js"
import { ApiError } from "../utils/apiHandler.js"

const router = Router()

router.use(adminCors, adminNoStore, adminIpAllowlist)

// Phase 2: Auth & Step-Up
router.post("/auth/login", adminLoginRateLimiter, adminLogin)
router.post("/auth/logout", adminAuth, adminSessionRateLimiter, adminLogout)
router.get("/auth/me", adminAuth, adminSessionRateLimiter, getAdminMe)
router.get("/me", adminAuth, adminSessionRateLimiter, getAdminMe)
router.post("/stepup/request", adminAuth, adminSessionRateLimiter, requestStepUp)
router.post("/stepup/verify", adminAuth, adminSessionRateLimiter, verifyStepUp)
router.get("/audit", adminAuth, adminSessionRateLimiter, getAdminAuditLogs)
router.post("/cache/refresh", adminAuth, adminSessionRateLimiter, refreshAdminCacheHandler)

// Phase 3: Monitoring, Trace & Log Management
router.get("/overview", adminAuth, adminSessionRateLimiter, getAdminOverview)
router.get("/endpoints", adminAuth, adminSessionRateLimiter, getAdminEndpoints)
router.get("/error-groups", adminAuth, adminSessionRateLimiter, getAdminErrorGroups)
router.post("/error-groups/:id/resolve", adminAuth, adminSessionRateLimiter, resolveErrorGroup)
router.post("/error-groups/:id/unresolve", adminAuth, adminSessionRateLimiter, unresolveErrorGroup)

router.get("/emails", adminAuth, adminSessionRateLimiter, getAdminEmails)
router.get("/ai-logs", adminAuth, adminSessionRateLimiter, getAdminAiLogs)
router.post("/ai-logs/test-rag", adminAuth, adminSessionRateLimiter, testAdminRagHealth)
router.post("/emails/:emailLogId/resend", adminAuth, adminSessionRateLimiter, resendAdminEmail)

router.get("/logs", adminAuth, adminSessionRateLimiter, getAdminLogs)
router.get("/logs/:requestId", adminAuth, adminSessionRateLimiter, getAdminLogDetail)
router.delete(
    "/logs/:requestId",
    adminAuth,
    adminSessionRateLimiter,
    requireStepUp("log.deleteOne", (req) => ({ type: "log", id: String(req.params.requestId) })),
    deleteSingleLog
)
router.post("/logs/:requestId/pin", adminAuth, adminSessionRateLimiter, pinLog)
router.post("/logs/:requestId/unpin", adminAuth, adminSessionRateLimiter, unpinLog)

const requireStepUpForLogFilter = (req, res, next) => {
    if (req.body?.dryRun === true) return next()
    return requireStepUp("logs.deleteByFilter", (r) => {
        const normFilter = normalizeLogDeleteFilter(r.body?.filter || {})
        const filterHash = hashTarget({ type: "logsFilter", filter: normFilter })
        return { type: "logsFilter", filterHash }
    })(req, res, next)
}

router.post("/logs/delete-by-filter", adminAuth, adminSessionRateLimiter, requireStepUpForLogFilter, deleteLogsByFilter)
router.post(
    "/logs/clear-all",
    adminAuth,
    adminSessionRateLimiter,
    requireStepUp("logs.clearAll", (req) => ({
        type: "logsClearAll",
        includePinned: Boolean(req.body?.includePinned)
    })),
    clearAllLogs
)
router.post(
    "/logs/purge-db",
    adminAuth,
    adminSessionRateLimiter,
    requireStepUp("logs.purgeDb", () => ({ type: "logsPurgeDb" })),
    purgeLogsDatabase
)
router.post("/logs/jobs/:jobId/continue", adminAuth, adminSessionRateLimiter, continueLogDeleteJob)

// Phase 5: Live Ops, Rate Limits, Bans, Whitelist, Switches & Alerts
router.get("/ops/live", adminAuth, adminSessionRateLimiter, getLiveOpsDashboard)
router.get("/ops/rate-limits", adminAuth, adminSessionRateLimiter, getRateLimitConfig)
router.put("/ops/rate-limits", adminAuth, adminSessionRateLimiter, updateRateLimitConfig)
router.post("/ops/whitelist", adminAuth, adminSessionRateLimiter, addWhitelistEntry)
router.delete("/ops/whitelist", adminAuth, adminSessionRateLimiter, removeWhitelistEntry)
router.post("/ops/ban-ip", adminAuth, adminSessionRateLimiter, banIpAddress)
router.post("/ops/unblock-ip", adminAuth, adminSessionRateLimiter, unblockIpAddress)
router.get("/ops/needs-review", adminAuth, adminSessionRateLimiter, getNeedsReviewUsers)
router.post("/ops/needs-review/:userId/resolve", adminAuth, adminSessionRateLimiter, resolveNeedsReviewUser)
router.post(
    "/ops/switches",
    adminAuth,
    adminSessionRateLimiter,
    requireStepUp("switch.toggle", (req) => ({ type: "switches", keys: Object.keys(req.body || {}).sort() })),
    toggleSwitchesHandler
)
router.get("/ops/alerts", adminAuth, adminSessionRateLimiter, getAlertsAndThresholds)
router.put("/ops/alert-thresholds", adminAuth, adminSessionRateLimiter, updateAlertThresholds)
router.get("/ops/billing", adminAuth, adminSessionRateLimiter, getBillingConfigHandler)
router.put(
    "/ops/billing",
    adminAuth,
    adminSessionRateLimiter,
    requireStepUp("ops.billing.update", () => ({ type: "billingConfig" })),
    updateBillingConfigHandler
)
router.get("/ops/server-load", adminAuth, adminSessionRateLimiter, getServerLoadMonitorHandler)
router.post("/ops/server-load/clear", adminAuth, adminSessionRateLimiter, clearServerLoadMonitorHandler)

// Phase 4: Search, Fix Actions, User Status & Management CRUD
router.get("/search", adminAuth, adminSessionRateLimiter, globalAdminSearch)
router.get("/wallet-monitor", adminAuth, adminSessionRateLimiter, getWalletRazorpayMonitorHandler)
router.get("/inquiries", adminAuth, adminSessionRateLimiter, getAdminInquiriesHandler)
router.patch("/inquiries/:id", adminAuth, adminSessionRateLimiter, updateAdminInquiryHandler)

// User Issue Reports & Incident Monitoring
router.get("/issues", adminAuth, adminSessionRateLimiter, getAdminIssueReports)
router.get("/issues/analytics", adminAuth, adminSessionRateLimiter, getAdminIssueAnalytics)
router.get("/issues/:id", adminAuth, adminSessionRateLimiter, getAdminIssueDetail)
router.patch("/issues/:id", adminAuth, adminSessionRateLimiter, updateAdminIssue)
router.delete("/inquiries/:id", adminAuth, adminSessionRateLimiter, deleteAdminInquiryHandler)
router.get("/book-calls", adminAuth, adminSessionRateLimiter, getAdminInquiriesHandler)
router.patch("/book-calls/:id", adminAuth, adminSessionRateLimiter, updateAdminInquiryHandler)
router.delete("/book-calls/:id", adminAuth, adminSessionRateLimiter, deleteAdminInquiryHandler)

router.post(
    "/users/:id/suspend",
    adminAuth,
    adminSessionRateLimiter,
    requireStepUp("user.suspend", (req) => ({ type: "user", id: String(req.params.id) })),
    suspendUser
)
router.post(
    "/users/:id/restrict",
    adminAuth,
    adminSessionRateLimiter,
    requireStepUp("user.restrict", (req) => ({ type: "user", id: String(req.params.id) })),
    restrictUser
)
router.post(
    "/users/:id/unsuspend",
    adminAuth,
    adminSessionRateLimiter,
    requireStepUp("user.unsuspend", (req) => ({ type: "user", id: String(req.params.id) })),
    unsuspendUser
)
router.post(
    "/users/:id/force-logout",
    adminAuth,
    adminSessionRateLimiter,
    requireStepUp("user.forceLogout", (req) => ({ type: "user", id: String(req.params.id) })),
    forceLogoutUser
)
router.post("/users/:id/resend-verification", adminAuth, adminSessionRateLimiter, resendUserVerification)
router.post("/users/:id/trigger-password-reset", adminAuth, adminSessionRateLimiter, triggerUserPasswordReset)
router.post(
    "/users/:id/subscription",
    adminAuth,
    adminSessionRateLimiter,
    requireStepUp("user.subscription", (req) => ({ type: "user", id: String(req.params.id) })),
    updateUserSubscriptionHandler
)
router.post(
    "/users/:id/wallet",
    adminAuth,
    adminSessionRateLimiter,
    requireStepUp("user.wallet", (req) => ({ type: "user", id: String(req.params.id) })),
    adjustUserWalletHandler
)

router.post(
    "/registrations/:id/confirm-stuck",
    adminAuth,
    adminSessionRateLimiter,
    requireStepUp("registration.confirmStuck", (req) => ({ type: "registration", id: String(req.params.id) })),
    confirmStuckRegistration
)
router.post("/events/:id/recount-teams", adminAuth, adminSessionRateLimiter, recountEventTeamsHandler)
router.post("/events/:id/recalculate-budget", adminAuth, adminSessionRateLimiter, recalculateEventBudgetHandler)
router.post(
    "/events/:id/subscription",
    adminAuth,
    adminSessionRateLimiter,
    requireStepUp("event.subscription", (req) => ({ type: "event", id: String(req.params.id) })),
    updateEventSubscriptionHandler
)

router.post(
    "/bulk",
    adminAuth,
    adminSessionRateLimiter,
    (req, res, next) => {
        const typeKey = String(req.body?.type || "").toLowerCase()
        const op = String(req.body?.operation || "")
        const ids = Array.isArray(req.body?.ids) ? req.body.ids.map(String) : []
        return requireStepUp(`bulk.${typeKey}.${op}`, () => ({
            type: `bulk:${typeKey}`,
            operation: op,
            ids
        }))(req, res, next)
    },
    executeBulkAdminAction
)

const requireStepUpIfPatchSensitive = (req, res, next) => {
    const sensitiveAction = detectPatchSensitiveRequirement(req)
    if (!sensitiveAction) return next()
    const typeKey = String(req.params?.type || "").toLowerCase()
    const targetType = typeKey === "events" ? "event" : typeKey === "users" ? "user" : typeKey === "registrations" ? "registration" : "expense"
    return requireStepUp(sensitiveAction, (r) => ({ type: targetType, id: String(r.params.id) }))(req, res, next)
}

const requireStepUpForRecordOp = (op) => (req, res, next) => {
    const typeKey = String(req.params?.type || "").toLowerCase()
    const singularMap = { events: "event", users: "user", registrations: "registration", expenses: "expense" }
    const singular = singularMap[typeKey]
    if (!singular) return next(new ApiError(400, "Invalid resource type"))
    return requireStepUp(`${singular}.${op}`, (r) => ({ type: singular, id: String(r.params.id) }))(req, res, next)
}

router.get("/:type", adminAuth, adminSessionRateLimiter, listAdminRecords)
router.get("/:type/:id", adminAuth, adminSessionRateLimiter, getAdminRecordDetail)
router.get("/:type/:id/impact", adminAuth, adminSessionRateLimiter, getAdminRecordImpact)
router.patch("/:type/:id", adminAuth, adminSessionRateLimiter, requireStepUpIfPatchSensitive, patchAdminRecord)
router.delete("/:type/:id", adminAuth, adminSessionRateLimiter, requireStepUpForRecordOp("delete"), softDeleteAdminRecord)
router.post(
    "/:type/:id/restore",
    adminAuth,
    adminSessionRateLimiter,
    requireStepUp("record.restore", (req) => ({ type: String(req.params.type), id: String(req.params.id) })),
    restoreAdminRecord
)
router.delete("/:type/:id/purge", adminAuth, adminSessionRateLimiter, requireStepUpForRecordOp("purge"), purgeAdminRecord)

// Dev-only self-test routes
if (process.env.NODE_ENV === "development" && !process.env.RENDER && !process.env.VERCEL) {
    router.post(
        "/_selftest/dangerous",
        adminAuth,
        adminSessionRateLimiter,
        requireStepUp("selftest.dangerous", (req) => req.body?.target || { type: "selftest", id: "default" }),
        runSelfTestDangerous
    )
    router.get("/_selftest/throw-500", () => {
        throw new ApiError(500, "Intentional dev 500 error")
    })
}

export default router
