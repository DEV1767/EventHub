import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import jwt from "jsonwebtoken"
import mongoose from "mongoose"

process.env.ACCESS_TOKEN_SECRET ||= "test-access-secret-32-chars-minimum-1234"
process.env.REFRESH_TOKEN_SECRET ||= "test-refresh-secret-32-chars-minimum-123"
process.env.ADMIN_JWT_SECRET ||= "test-admin-secret-32-chars-minimum-12345"
process.env.ADMIN_OTP_PEPPER ||= "test-admin-pepper-32-chars-minimum-12345"
process.env.BANK_ENCRYPTION_KEY ||= "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
process.env.QR_HMAC_SECRET ||= "test-qr-secret-32-chars-minimum-1234567"
process.env.INTERNAL_API_KEY ||= "test-internal-api-key-32-chars-min-1234"

import {
    RegisterUserSchema,
    CreateStaffUserSchema,
    UpdateUserProfileSchema
} from "../src/validators/joi.validators.js"
import { signQrPassParams, verifyQrPayload, generateRegistrationQR } from "../src/utils/qr.js"
import { ACTIONS, getActionDefinition } from "../src/admin/actions.js"
import { verifyJWT, blockRestrictedIfLoggedIn, invalidateAuthUserCache } from "../src/middlewares/auth.middleware.js"
import { validateRequiredSecrets } from "../src/config/validateEnv.js"
import {
    getRagThreadHistory,
    appendRagThreadTurn,
    sanitizeRagThreadId
} from "../src/services/nodeRagService.js"
import { handleQStashNotification } from "../src/controllers/webhook.controllers.js"
import { qstashReceiver } from "../src/config/qstash.js"
import { hashToken } from "../src/utils/Invitationutils.js"
import User from "../src/models/user.models.js"
import Team from "../src/models/team.models.js"
import Event from "../src/models/event.models.js"
import Coordinator from "../src/models/coordinator.models.js"
import Expense from "../src/models/expense.models.js"
import redisClient from "../src/config/redis.js"

const memRedis = new Map()
let mockRedisOpen = true
Object.defineProperty(redisClient, "isOpen", { get: () => mockRedisOpen, configurable: true })
redisClient.connect = async () => {
    if (!mockRedisOpen) throw new Error("Simulated Redis offline")
}
redisClient.get = async (k) => memRedis.get(k) ?? null
redisClient.mGet = async (keys) => keys.map((k) => memRedis.get(k) ?? null)
redisClient.set = async (k, v, opts) => {
    if (opts?.NX && memRedis.has(k)) return null
    memRedis.set(k, String(v))
    return "OK"
}
redisClient.del = async (keys) => {
    if (Array.isArray(keys)) {
        for (const k of keys) memRedis.delete(k)
        return keys.length
    }
    return memRedis.delete(keys) ? 1 : 0
}
redisClient.expire = async () => 1

const runMiddleware = (mw, req) =>
    new Promise((resolve) => {
        const headers = {}
        const res = {
            setHeader(k, v) { headers[k] = v },
            statusCode: 200,
            status(code) { this.statusCode = code; return this },
            json(body) { resolve({ done: true, statusCode: this.statusCode, body, headers }) }
        }
        mw(req, res, (err) => resolve({ err: err || null, headers, res }))
    })

test("V-01: RegisterUserSchema rejects role=organiser/admin; UpdateUserProfileSchema rejects role", () => {
    const base = {
        name: "Test Student",
        email: "student@example.com",
        phonenumber: "9876543210",
        collegename: "JNNCE",
        password: "Password@123",
        otp: "123456"
    }
    assert.equal(RegisterUserSchema.validate(base).error, undefined)
    assert.ok(RegisterUserSchema.validate({ ...base, role: "organiser" }).error)
    assert.ok(RegisterUserSchema.validate({ ...base, role: "admin" }).error)
    assert.ok(UpdateUserProfileSchema.validate({ name: "Test", role: "admin" }).error)
    assert.equal(CreateStaffUserSchema.validate({
        name: "Prof Organiser",
        email: "organiser@example.com",
        phonenumber: "9876543211",
        collegename: "JNNCE",
        password: "Password@123",
        role: "organiser"
    }).error, undefined)
})

test("V-02: QR expiry is generated, 32-hex HMAC-signed, mandatory, and meal claims fail closed atomically", async () => {
    const tid = new mongoose.Types.ObjectId().toString()
    const eid = new mongoose.Types.ObjectId().toString()
    const validParams = signQrPassParams(tid, "REG-1001", eid)
    assert.equal(typeof validParams.exp, "number")
    assert.equal(validParams.sig.length, 32)
    assert.equal(verifyQrPayload(validParams).isValid, true)

    // Missing exp rejected
    assert.equal(verifyQrPayload({ tid: validParams.tid, reg: validParams.reg, eid: validParams.eid, sig: validParams.sig }).isValid, false)
    // Forged future exp rejected
    assert.equal(verifyQrPayload({ ...validParams, exp: validParams.exp + 999999 }).isValid, false)
    // Expired QR rejected
    const expired = signQrPassParams(tid, "REG-1001", eid, Date.now() - 10_000)
    assert.equal(verifyQrPayload(expired).isValid, false)
    // Tampered tid / eid / unsigned raw ID rejected
    assert.equal(verifyQrPayload({ ...validParams, tid: new mongoose.Types.ObjectId().toString() }).isValid, false)
    assert.equal(verifyQrPayload(tid).isValid, false)

    const qrDataUrl = await generateRegistrationQR(tid, "REG-1001", eid)
    assert.ok(qrDataUrl.startsWith("data:image/png;base64,"))

    // Verify team.controllers.js fail-closed meal claim & atomic check-in
    const teamSrc = fs.readFileSync(path.resolve("src/controllers/team.controllers.js"), "utf8")
    assert.ok(!teamSrc.includes("let added = 1"), "claimMealPass must never default added = 1")
    assert.ok(teamSrc.includes("$not: { $elemMatch: { slotId, memberKey: member.memberKey } }"), "claimMealPass must use atomic Mongo duplicate guard")
    assert.ok(teamSrc.includes("Invalid or unknown meal slot"), "claimMealPass must reject unknown slotId")
    assert.ok(teamSrc.includes("A valid eventId is required for QR check-in"), "verifyQrCheckIn must require eventId")
    assert.ok(teamSrc.includes("checkedIn: { $ne: true }"), "verifyQrCheckIn must be atomic")
})

test("V-03: Expense separation of duties, per-category budget cap, and atomic settlement", async () => {
    const { approveOrRejectExpense, settleExpensePayment } = await import("../src/controllers/expense.controllers.js")
    const claimantId = new mongoose.Types.ObjectId()
    const eventId = new mongoose.Types.ObjectId()
    const expenseId = new mongoose.Types.ObjectId()

    const origFindById = Expense.findById
    Expense.findById = () => ({
        populate: async () => ({
            _id: expenseId,
            coordinatorId: claimantId,
            organiserId: claimantId,
            assignedApproverRole: "organiser",
            eventId: { _id: eventId, createdBy: claimantId, collegename: "JNNCE", budget: {} },
            approvalStatus: "pending",
            requestedAmount: 500
        })
    })
    try {
        const resApprove = await runMiddleware(approveOrRejectExpense, {
            params: { expenseId: expenseId.toString() },
            body: { action: "approve", approvedAmount: 500 },
            user: { _id: claimantId, role: "organiser", collegename: "JNNCE" }
        })
        assert.equal(resApprove.err?.statusCode, 403)
        assert.match(resApprove.err?.message || "", /Separation of duties/i)

        Expense.findById = async () => ({
            _id: expenseId,
            coordinatorId: claimantId,
            organiserId: claimantId,
            eventId,
            approvalStatus: "approved",
            approvedAmount: 500,
            paymentStatus: "unpaid"
        })
        const resSettle = await runMiddleware(settleExpensePayment, {
            params: { expenseId: expenseId.toString() },
            body: { settlementTransactionId: "TXN123456789" },
            user: { _id: claimantId, role: "organiser", collegename: "JNNCE" }
        })
        assert.equal(resSettle.err?.statusCode, 403)
    } finally {
        Expense.findById = origFindById
    }

    const expSrc = fs.readFileSync(path.resolve("src/controllers/expense.controllers.js"), "utf8")
    assert.ok(expSrc.includes('"budget.categories.$.spentAmount"'), "approveOrRejectExpense must atomically enforce category budget cap")
    assert.ok(expSrc.includes('paymentStatus: { $ne: "paid" }'), "settleExpensePayment must transition atomically")
})

test("V-04, V-05, V-06 & V-18: Same-ms revocation, auth:revoked marker, HS384 rejection, and refresh security", async () => {
    memRedis.clear()
    mockRedisOpen = true

    const userId = new mongoose.Types.ObjectId()
    const now = Date.now()
    const sameMsToken = jwt.sign(
        { _id: userId, email: "jwt@example.com", role: "student", typ: "access", iatMs: now },
        process.env.ACCESS_TOKEN_SECRET,
        { algorithm: "HS256", expiresIn: "1h" }
    )
    const hs384Token = jwt.sign(
        { _id: userId, role: "student", typ: "access", iatMs: now + 1000 },
        process.env.ACCESS_TOKEN_SECRET,
        { algorithm: "HS384", expiresIn: "1h" }
    )
    const refreshAsAccess = jwt.sign(
        { _id: userId, email: "jwt@example.com", typ: "refresh", iatMs: now + 1000 },
        process.env.ACCESS_TOKEN_SECRET,
        { algorithm: "HS256", expiresIn: "1h" }
    )

    const origFindById = User.findById
    User.findById = () => ({
        select: () => ({
            lean: async () => ({
                _id: userId,
                email: "jwt@example.com",
                role: "student",
                collegename: "jnnce",
                status: "active",
                accountStatus: "active",
                tokensValidAfter: new Date(now)
            })
        })
    })
    try {
        // Same-ms token rejected in verifyJWT
        const rSameMs = await runMiddleware(verifyJWT, {
            header: (h) => (h === "Authorization" ? `Bearer ${sameMsToken}` : ""),
            cookies: {}
        })
        assert.equal(rSameMs.err?.statusCode, 401)

        // HS384 rejected in verifyJWT AND blockRestrictedIfLoggedIn
        const rHs384 = await runMiddleware(verifyJWT, {
            header: (h) => (h === "Authorization" ? `Bearer ${hs384Token}` : ""),
            cookies: {}
        })
        assert.equal(rHs384.err?.statusCode, 401)

        const optReq = { header: (h) => (h === "Authorization" ? `Bearer ${hs384Token}` : ""), cookies: {} }
        await runMiddleware(blockRestrictedIfLoggedIn, optReq)
        assert.equal(optReq.optionalUser, undefined, "blockRestrictedIfLoggedIn must reject HS384")

        // Revoked token in blockRestrictedIfLoggedIn does not populate optionalUser
        await invalidateAuthUserCache(userId, now + 500)
        const optRevokedReq = { header: (h) => (h === "Authorization" ? `Bearer ${sameMsToken}` : ""), cookies: {} }
        await runMiddleware(blockRestrictedIfLoggedIn, optRevokedReq)
        assert.equal(optRevokedReq.optionalUser, undefined, "blockRestrictedIfLoggedIn must honor auth:revoked marker")

        // Refresh token rejected as access token
        const rRefreshTyp = await runMiddleware(verifyJWT, {
            header: (h) => (h === "Authorization" ? `Bearer ${refreshAsAccess}` : ""),
            cookies: {}
        })
        assert.equal(rRefreshTyp.err?.statusCode, 401)
    } finally {
        User.findById = origFindById
    }

    // Refresh token hashing + cutoff + stale-role fix checks
    const userSrc = fs.readFileSync(path.resolve("src/controllers/user.controllers.js"), "utf8")
    assert.ok(userSrc.includes("LEGACY_PLAINTEXT_REFRESH_CUTOFF_MS"))
    assert.ok(userSrc.includes("const rotatedAccessToken = rotated.generateAccessToken()"))
    assert.equal(hashToken("sample").length, 64)

    // V-05: forceLogout, softDelete, bulk suspend set tokensValidAfter & clearUserCache calls ConnectRedis
    const adminMgmtSrc = fs.readFileSync(path.resolve("src/controllers/adminManagement.controllers.js"), "utf8")
    assert.ok(adminMgmtSrc.includes("doc.tokensValidAfter = new Date()"))
    const adminSvcSrc = fs.readFileSync(path.resolve("src/services/adminManagement.service.js"), "utf8")
    assert.ok(adminSvcSrc.includes("auth:revoked:"))
})

test("V-07: All sensitive admin routes map to valid ACTIONS with requiresOtp=true; session resurrection & stepUp TOCTOU fixed", () => {
    const requiredOtpKeys = [
        "logs.purgeDb",
        "user.subscription",
        "user.wallet",
        "event.subscription",
        "registration.confirmStuck",
        "user.forceLogout",
        "user.suspend",
        "user.restrict",
        "user.unsuspend",
        "log.deleteOne",
        "record.restore",
        "switch.toggle",
        "ops.billing.update"
    ]
    for (const key of requiredOtpKeys) {
        const def = getActionDefinition(key)
        assert.ok(def, `Action key missing from src/admin/actions.js: ${key}`)
        assert.equal(def.requiresOtp, true, `Action ${key} must require Step-Up OTP`)
    }
    assert.ok(ACTIONS["logs.clearAll"].requiresOtp)

    const stepUpSrc = fs.readFileSync(path.resolve("src/services/stepUp.service.js"), "utf8")
    assert.ok(stepUpSrc.includes("adminRedisClient.incr(attemptKey)"), "Step-up OTP must use atomic INCR before compare")
    assert.ok(stepUpSrc.includes("bound.sessionId"), "Step-up tokens must be bound to adminSessionId")

    const sessionSrc = fs.readFileSync(path.resolve("src/services/adminSession.service.js"), "utf8")
    assert.ok(sessionSrc.includes('redis.call("EXISTS", KEYS[1])'), "getAndTouchAdminSession must use Lua EXISTS guard")
})

test("V-08 & V-09: Enumeration unified, atomic OTP send/attempt counters, onboardCoordinator rejects raw hash", () => {
    const userSrc = fs.readFileSync(path.resolve("src/controllers/user.controllers.js"), "utf8")
    assert.ok(userSrc.includes("setCacheNx(cooldownKey"), "OTP cooldown must use atomic SET NX")
    assert.ok(userSrc.includes("unifiedResetResponse"), "sendPasswordResetOtp must unify responses")
    assert.ok(userSrc.includes("DUMMY_BCRYPT_HASH"), "loginUser must run dummy bcrypt when user missing")
    assert.ok(!userSrc.includes("safeEqualStr(coordinatorInvite.invitationCode, invitationCode)"), "onboardCoordinator must not accept raw hash")
})

test("V-11 & V-12: Coordinator auth never trusts stale event.coordinators; isEnded uses real Event enum", () => {
    const expSrc = fs.readFileSync(path.resolve("src/controllers/expense.controllers.js"), "utf8")
    assert.ok(!expSrc.includes("event.coordinators.some("), "expense.controllers.js must not trust event.coordinators")
    assert.ok(expSrc.includes('["Completed", "Cancelled"].includes(event.status)'))
    const evSrc = fs.readFileSync(path.resolve("src/controllers/event.controllers.js"), "utf8")
    assert.ok(!evSrc.includes("inCoordinatorsList"), "canManageEventMentors must not trust event.coordinators")
    assert.ok(evSrc.includes('invitationStatus: "accepted"'))
    const teamSrc = fs.readFileSync(path.resolve("src/controllers/team.controllers.js"), "utf8")
    assert.ok(!teamSrc.includes("event.coordinators?.some("), "claimMealPass must not trust event.coordinators")
})

test("V-13: finalPayment.transactionId unique index, atomic verifyPayment/verifyFinalPayment, strict Razorpay notes, Draft block", () => {
    const teamModelSrc = fs.readFileSync(path.resolve("src/models/team.models.js"), "utf8")
    assert.ok(teamModelSrc.includes('"finalPayment.transactionId": 1'), "Unique partial index required on finalPayment.transactionId")
    const teamSrc = fs.readFileSync(path.resolve("src/controllers/team.controllers.js"), "utf8")
    assert.ok(teamSrc.includes('["Cancelled", "Completed", "Draft", "Deleted"].includes(event.status)'))
    assert.ok(teamSrc.includes("if (!orderNotesEvent || orderNotesEvent !== String(eventId))"))
    assert.ok(teamSrc.includes('"finalPayment.status": "pending"'))
    assert.ok(teamSrc.includes("capacityClaimed"))
})

test("V-14: getAllEvents & getEventById strip private/financial fields, block Drafts, and expose paymentUpiId only to auth users", async () => {
    memRedis.clear()
    const { getAllEvents, getEventById } = await import("../src/controllers/event.controllers.js")
    const eventId = new mongoose.Types.ObjectId()

    const mockEventDoc = {
        _id: eventId,
        title: "HACKSPRINT",
        status: "Upcoming",
        isPublished: true,
        isArchived: false,
        collegename: "jnnce",
        budget: { totalAllocated: 50000, totalSpent: 10000 },
        commissionRatePercent: 5,
        freeTeamLimit: 10,
        contactEmail: "private@jnnce.ac.in",
        contactPhone: "9999999999",
        paymentUpiId: "organiser@okaxis",
        paymentQrCode: { url: "https://example.com/qr.png" },
        createdBy: { _id: new mongoose.Types.ObjectId(), name: "Prof", email: "prof@jnnce.ac.in", phonenumber: "9000000000", department: "CSE" },
        coordinators: [{ _id: new mongoose.Types.ObjectId(), name: "Coord", email: "coord@jnnce.ac.in", phonenumber: "9111111111", department: "CSE" }],
        mentors: [{ name: "Mentor", email: "mentor@jnnce.ac.in", assignedBy: "secret", department: "AIML" }]
    }

    const origFind = Event.find
    const origCount = Event.countDocuments
    const origFindById = Event.findById
    const origCoordExists = Coordinator.exists
    Event.find = () => ({ populate: () => ({ populate: () => ({ sort: () => ({ skip: () => ({ limit: () => ({ lean: async () => [mockEventDoc] }) }) }) }) }) })
    Event.countDocuments = async () => 1
    Event.findById = () => ({ populate: () => ({ populate: () => ({ populate: () => ({ lean: async () => mockEventDoc }) }) }) })
    Coordinator.exists = async () => null

    try {
        const resList = await runMiddleware(getAllEvents, { query: {}, headers: {} })
        assert.equal(resList.statusCode, 200)
        const listEv = resList.body.data.events[0]
        for (const forbidden of ["budget", "paymentUpiId", "paymentQrCode", "contactEmail", "contactPhone", "commissionRatePercent", "freeTeamLimit"]) {
            assert.equal(listEv[forbidden], undefined, `getAllEvents must strip ${forbidden}`)
        }
        assert.equal(listEv.createdBy.email, undefined)
        assert.equal(listEv.coordinators[0].email, undefined)

        const resAnon = await runMiddleware(getEventById, { params: { id: eventId.toString() }, headers: {} })
        assert.equal(resAnon.body.data.paymentUpiId, undefined)
        assert.equal(resAnon.body.data.budget, undefined)

        const resAuth = await runMiddleware(getEventById, {
            params: { id: eventId.toString() },
            optionalUser: { _id: new mongoose.Types.ObjectId().toString(), role: "student", collegename: "jnnce" },
            headers: {}
        })
        assert.equal(resAuth.body.data.paymentUpiId, "organiser@okaxis", "Authorized logged-in student must receive paymentUpiId")
        assert.equal(resAuth.body.data.budget, undefined, "Student must NOT receive internal budget")
    } finally {
        Event.find = origFind
        Event.countDocuments = origCount
        Event.findById = origFindById
        Coordinator.exists = origCoordExists
    }
})

test("V-15: QStash webhook fails closed on missing message ID or Redis outage and deduplicates duplicates", async () => {
    memRedis.clear()
    mockRedisOpen = true
    const origVerify = qstashReceiver.verify
    qstashReceiver.verify = async () => true
    try {
        const callHook = (headers) => runMiddleware(handleQStashNotification, {
            headers: { "upstash-signature": "sig", ...headers },
            body: Buffer.from(JSON.stringify({ type: "noop", data: {} }))
        })

        // Missing message ID fails closed with 400
        const noId = await callHook({})
        assert.equal(noId.err?.statusCode, 400)

        // Duplicate delivery deduplicated
        const r1 = await callHook({ "upstash-message-id": "msg-abc" })
        const r2 = await callHook({ "upstash-message-id": "msg-abc" })
        assert.equal(r1.statusCode, 200)
        assert.equal(r2.body?.data?.duplicate, true)

        // Redis outage fails closed with 503
        mockRedisOpen = false
        const offline = await callHook({ "upstash-message-id": "msg-offline" })
        assert.equal(offline.err?.statusCode, 503)
    } finally {
        mockRedisOpen = true
        qstashReceiver.verify = origVerify
    }
})

test("V-16: Frontend eventExporter uses write-excel-file v4 .toFile() and neutralizes CSV formula injection", () => {
    const exporterSrc = fs.readFileSync("C:/Users/Shivam/Desktop/Frontend/src/utils/eventExporter.js", "utf8")
    assert.ok(exporterSrc.includes("writeXlsxFile(workbookSheets).toFile(fileName)"), "Must use write-excel-file v4 API")
    assert.ok(exporterSrc.includes("/^[=+\\-@\\t\\r]/"), "Must neutralize CSV/Excel formula prefixes")
})

test("V-17: Anonymous RAG users with identical threadId are isolated via signed session IDs; Drafts excluded", async () => {
    memRedis.clear()
    mockRedisOpen = true

    await appendRagThreadTurn({
        threadId: "shared_thread_1",
        eventId: "evt1",
        anonSessionId: "aaaaaaaaaaaaaaaaaaaaaaaa",
        userQuery: "Anon A secret",
        assistantAnswer: "Anon A reply"
    })
    const anonARead = await getRagThreadHistory({
        threadId: "shared_thread_1",
        eventId: "evt1",
        anonSessionId: "aaaaaaaaaaaaaaaaaaaaaaaa"
    })
    const anonBRead = await getRagThreadHistory({
        threadId: "shared_thread_1",
        eventId: "evt1",
        anonSessionId: "bbbbbbbbbbbbbbbbbbbbbbbb"
    })
    const emptyOwnerRead = await getRagThreadHistory({
        threadId: "shared_thread_1",
        eventId: "evt1"
    })
    assert.equal(anonARead.length, 2)
    assert.equal(anonBRead.length, 0, "Anon B must never see Anon A conversation")
    assert.equal(emptyOwnerRead.length, 0, "Empty owner must never access shared bucket")
    assert.equal(sanitizeRagThreadId("valid-thread-123"), "valid-thread-123")

    const aiSrc = fs.readFileSync(path.resolve("src/controllers/ai.controllers.js"), "utf8")
    assert.ok(aiSrc.includes("isPublished: true"))
    assert.ok(aiSrc.includes("resolveOrIssueAnonRagSession"))
})

test("V-18: validateEnv rejects identical access/refresh secrets; banner object URLs sanitized; CastError mapped to 400", () => {
    const origRefresh = process.env.REFRESH_TOKEN_SECRET
    process.env.REFRESH_TOKEN_SECRET = process.env.ACCESS_TOKEN_SECRET
    try {
        assert.throws(() => validateRequiredSecrets(), /distinct values/)
    } finally {
        process.env.REFRESH_TOKEN_SECRET = origRefresh
    }
    const errSrc = fs.readFileSync(path.resolve("src/middlewares/error.middleware.js"), "utf8")
    assert.ok(errSrc.includes('error.name === "CastError"'))
    const evSrc = fs.readFileSync(path.resolve("src/controllers/event.controllers.js"), "utf8")
    assert.ok(evSrc.includes('sanitizeOptionalHttpUrl(req.body.banner.url, "Banner URL")'))
})
