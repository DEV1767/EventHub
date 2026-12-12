import "./../src/config/loadEnv.js"
import assert from "node:assert/strict"
import crypto from "node:crypto"
import { connect_db } from "../src/models/db.js"
import { ConnectRedis } from "../src/config/redis.js"
import redisClient from "../src/config/redis.js"
import User from "../src/models/user.models.js"
import Event from "../src/models/event.models.js"
import Team from "../src/models/team.models.js"
import Coordinator from "../src/models/coordinator.models.js"
import { getAiQueryLogModel } from "../src/models/log/aiQueryLog.model.js"
import { setCache, deleteCachePattern } from "../src/utils/redis.helpers.js"
import { deletFromCloudinary } from "../src/utils/cloudinary.js"
import app from "../app.js"

// 1x1 valid transparent PNG for testing multer + Cloudinary payment screenshot upload
const TINY_PNG_BYTES = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
    "base64"
)

const seedOtp = (prefix, email, otp) => {
    const hash = crypto
        .createHmac("sha256", process.env.ACCESS_TOKEN_SECRET)
        .update(`${prefix}${String(email).toLowerCase().trim()}:${String(otp).trim()}`)
        .digest("hex")
    return hash
}

class VirtualSession {
    constructor(baseUrl, label) {
        this.baseUrl = baseUrl
        this.label = label
        this.cookies = new Map()
    }

    _updateCookies(res) {
        const rawSetCookies = typeof res.headers.getSetCookie === "function"
            ? res.headers.getSetCookie()
            : []
        for (const header of rawSetCookies) {
            const pair = header.split(";")[0]
            const eqIdx = pair.indexOf("=")
            if (eqIdx > 0) {
                const name = pair.slice(0, eqIdx).trim()
                const val = pair.slice(eqIdx + 1).trim()
                if (val) this.cookies.set(name, val)
                else this.cookies.delete(name)
            }
        }
    }

    async request(method, path, body = undefined, isMultipart = false) {
        const headers = {}
        if (this.cookies.size > 0) {
            headers.Cookie = Array.from(this.cookies.entries())
                .map(([k, v]) => `${k}=${v}`)
                .join("; ")
        }
        let payload = body
        if (body !== undefined && !isMultipart && !(body instanceof FormData)) {
            headers["Content-Type"] = "application/json"
            payload = JSON.stringify(body)
        }
        const res = await fetch(`${this.baseUrl}${path}`, {
            method,
            headers,
            body: payload
        })
        this._updateCookies(res)
        const text = await res.text()
        let json = null
        try {
            json = JSON.parse(text)
        } catch {
            json = { raw: text }
        }
        return { status: res.status, ok: res.ok, body: json }
    }
}

async function runVirtualUserSuite() {
    const runTag = `e2e_${Date.now()}`
    const college = "mit"
    const facultyEmail = `${runTag}_faculty@mit.edu`
    const leadEmail = `${runTag}_lead@mit.edu`
    const teammateEmail = `${runTag}_friend@mit.edu`
    const coordEmail = `${runTag}_coord@mit.edu`

    const createdUserIds = []
    const createdEventIds = []
    const createdTeamIds = []
    const cloudinaryPublicIds = []
    const redisCleanupKeys = [
        `otp:${facultyEmail}`, `otp_verified:${facultyEmail}`, `otp_attempts:${facultyEmail}`,
        `otp:${leadEmail}`, `otp_verified:${leadEmail}`, `otp_attempts:${leadEmail}`,
        `otp:${teammateEmail}`, `otp_verified:${teammateEmail}`, `otp_attempts:${teammateEmail}`,
        `otp:${coordEmail}`, `otp_verified:${coordEmail}`, `otp_attempts:${coordEmail}`,
        `reset_otp:${facultyEmail}`, `reset_otp_attempts:${facultyEmail}`, `reset_otp_cooldown:${facultyEmail}`, `reset_otp_count:${facultyEmail}`,
        `login_fail:${facultyEmail}`, `login_fail:${leadEmail}`, `login_fail:${teammateEmail}`, `login_fail:${coordEmail}`
    ]

    await connect_db()
    await ConnectRedis()

    const server = app.listen(0)
    const port = server.address().port
    const baseUrl = `http://127.0.0.1:${port}/api/v1`

    const facultyClient = new VirtualSession(baseUrl, "Faculty")
    const leadClient = new VirtualSession(baseUrl, "StudentLead")
    const teammateClient = new VirtualSession(baseUrl, "Teammate")
    const coordClient = new VirtualSession(baseUrl, "Coordinator")

    try {
        console.log("\n=== 1. Virtual User Account Creation & Forgot Password Flow ===")

        const registerVirtualUser = async (client, { name, email, phoneSuffix, role, department }) => {
            const otp = "246810"
            await setCache(`otp_verified:${email}`, seedOtp("", email, otp), 300)
            const res = await client.request("POST", "/users/register", {
                name,
                email,
                phonenumber: `9${phoneSuffix}`,
                collegename: college.toUpperCase(),
                password: "Password@123",
                role,
                department,
                otp
            })
            assert.equal(res.status, 201, `${name} register failed: ${JSON.stringify(res.body)}`)
            const userId = res.body?.data?._id
            assert(userId, `${name} missing _id`)
            createdUserIds.push(userId)
            return res.body.data
        }

        await registerVirtualUser(facultyClient, {
            name: "Virtual Faculty",
            email: facultyEmail,
            phoneSuffix: String(Date.now()).slice(-9),
            role: "faculty",
            department: "CSE"
        })

        // Verify Forgot Password OTP reset for Virtual Faculty
        const resetOtp = "735190"
        await setCache(`reset_otp:${facultyEmail}`, seedOtp("reset:", facultyEmail, resetOtp), 600)
        await setCache(`reset_otp_attempts:${facultyEmail}`, "0", 600)

        const resetRes = await facultyClient.request("POST", "/users/reset-password-otp", {
            email: facultyEmail,
            otp: resetOtp,
            password: "FacultyNewPass@456"
        })
        assert.equal(resetRes.status, 200, `Reset OTP failed: ${JSON.stringify(resetRes.body)}`)

        const facLogin = await facultyClient.request("POST", "/users/login", {
            email: facultyEmail,
            password: "FacultyNewPass@456"
        })
        assert.equal(facLogin.status, 200, `Faculty login after reset failed: ${JSON.stringify(facLogin.body)}`)
        assert.equal(facLogin.body?.data?.user?.collegename, "mit")
        console.log("  [PASS] Faculty registered, reset password via OTP, and logged in.")

        const leadPhone = String(Date.now() + 1).slice(-9)
        const leadUser = await registerVirtualUser(leadClient, {
            name: "Virtual Lead",
            email: leadEmail,
            phoneSuffix: leadPhone,
            role: "student",
            department: "AIML"
        })
        await User.findByIdAndUpdate(leadUser._id, {
            idCard: { url: "https://example.com/virtual-lead-id.png", public_id: "" }
        })
        const leadLogin = await leadClient.request("POST", "/users/login", {
            email: leadEmail,
            password: "Password@123"
        })
        assert.equal(leadLogin.status, 200, "Lead login failed")

        const coordPhone = String(Date.now() + 2).slice(-9)
        await registerVirtualUser(coordClient, {
            name: "Virtual Coordinator",
            email: coordEmail,
            phoneSuffix: coordPhone,
            role: "student",
            department: "CSE"
        })
        const coordLogin = await coordClient.request("POST", "/users/login", {
            email: coordEmail,
            password: "Password@123"
        })
        assert.equal(coordLogin.status, 200, "Coordinator login failed")
        console.log("  [PASS] Student Lead & Coordinator accounts created and signed in.")

        console.log("\n=== 2. Faculty Event Creation, Edit Persistence & Two-Stage Fee Config ===")
        const now = Date.now()
        const createRes = await facultyClient.request("POST", "/events", {
            title: `${runTag} AI Summit`,
            description: "Virtual end-to-end hackathon test event with two-stage fees and custom tracks.",
            category: "Hackathon",
            department: "CSE",
            venue: "MIT Main Hall",
            registrationStartDate: new Date(now - 60000).toISOString(),
            registrationEndDate: new Date(now + 3600 * 1000).toISOString(),
            startDate: new Date(now + 7200 * 1000).toISOString(),
            endDate: new Date(now + 14400 * 1000).toISOString(),
            participationType: "Team",
            minTeamSize: 2,
            maxTeamSize: 4,
            maxParticipants: 50,
            registrationFee: 100,
            paymentUpiId: "mithack@okicici",
            eligibility: "MIT Engineering Students",
            certificate: { isProvided: false, type: "None" },
            prizes: {
                first: 5000,
                second: 0,
                third: 0,
                totalPool: 5000,
                tiers: [{ label: "1st Prize", amount: 5000, rewardNote: "Cash" }]
            },
            collectWinnerBankDetails: true,
            rules: ["Bring valid College ID card"],
            budget: { totalAllocated: 10000, categories: [] },
            formConfiguration: {
                requireUsn: false,
                requirePhone: false,
                requireDepartment: true,
                requireRole: false,
                collectDomainTrack: true,
                tracks: ["AI & Health", "GreenTech"],
                collectProjectConcept: false,
                requireProjectConcept: false
            },
            submissionSettings: {
                isRequired: true,
                submissionMode: "drive_only",
                requirePostShortlistConfirmation: true,
                facultyNote: "Share pitch link: https://drive.google.com/file/d/1AbCdEfGhIjKlMnOpQrStUvWxYz123456/view?usp=sharing",
                initialRegistrationFee: 100,
                finalParticipationFee: 200
            },
            isAiChatEnabled: false,
            isMealDistributionEnabled: true
        })
        assert.equal(createRes.status, 201, `Create event failed: ${JSON.stringify(createRes.body)}`)
        const event1 = createRes.body.data
        createdEventIds.push(event1._id)
        redisCleanupKeys.push(`event:${event1._id}`)

        // Re-fetch event & verify unchecked options remained false/unchecked
        const fetchEv1 = await facultyClient.request("GET", `/events/${event1._id}`)
        assert.equal(fetchEv1.status, 200)
        assert.equal(fetchEv1.body.data.certificate.isProvided, false, "Unchecked certificate reverted!")
        assert.equal(fetchEv1.body.data.formConfiguration.requireUsn, false, "Unchecked requireUsn reverted!")
        assert.equal(fetchEv1.body.data.formConfiguration.collectProjectConcept, false)
        assert.deepEqual(fetchEv1.body.data.formConfiguration.tracks, ["AI & Health", "GreenTech"])
        assert.equal(fetchEv1.body.data.registrationFee, 100)
        assert.equal(fetchEv1.body.data.submissionSettings.initialRegistrationFee, 100)
        assert.equal(fetchEv1.body.data.submissionSettings.finalParticipationFee, 200)
        assert.equal(fetchEv1.body.data.submissionSettings.submissionMode, "drive_only")

        // Edit event (unchecking meal distribution & confirming form flags stay false)
        const updRes = await facultyClient.request("PUT", `/events/${event1._id}`, {
            isMealDistributionEnabled: false
        })
        assert.equal(updRes.status, 200, `Update event failed: ${JSON.stringify(updRes.body)}`)
        assert.equal(updRes.body.data.isMealDistributionEnabled, false)
        assert.equal(updRes.body.data.certificate.isProvided, false)
        assert.equal(updRes.body.data.formConfiguration.requireUsn, false)

        // Create second free prize event to verify saved bank reuse & free registration QR generation
        const createRes2 = await facultyClient.request("POST", "/events", {
            title: `${runTag} Quick Sprint`,
            description: "Second prize event to verify saved payout bank reuse and free entry QR.",
            category: "Technical",
            department: "CSE",
            venue: "MIT Lab 2",
            registrationStartDate: new Date(now - 60000).toISOString(),
            registrationEndDate: new Date(now + 3600 * 1000).toISOString(),
            startDate: new Date(now + 7200 * 1000).toISOString(),
            endDate: new Date(now + 14400 * 1000).toISOString(),
            participationType: "Individual",
            maxParticipants: 40,
            registrationFee: 0,
            prizes: { first: 1000, totalPool: 1000, tiers: [{ label: "Winner", amount: 1000 }] },
            collectWinnerBankDetails: true,
            rules: ["Individual entry"],
            budget: { totalAllocated: 2000, categories: [] },
            submissionSettings: { isRequired: false, initialRegistrationFee: 0, finalParticipationFee: 0 },
            isAiChatEnabled: true
        })
        assert.equal(createRes2.status, 201, `Create event2 failed: ${JSON.stringify(createRes2.body)}`)
        const event2 = createRes2.body.data
        createdEventIds.push(event2._id)
        redisCleanupKeys.push(`event:${event2._id}`)

        // Faculty invites Coordinator with submission review permission
        const invRes = await facultyClient.request("POST", `/events/${event1._id}/coordinators`, {
            studentEmail: coordEmail,
            roleTrack: "Finance & PPT Coordinator",
            canReviewSubmissions: true
        })
        assert.equal(invRes.status, 201, `Invite coordinator failed: ${JSON.stringify(invRes.body)}`)
        console.log("  [PASS] Events created/updated; unchecked options & custom tracks persisted; coordinator assigned.")

        console.log("\n=== 3. Team Registration, Direct File Block, Payment-Gated PPT & Saved Bank ===")
        // Invalid direct PPT file upload must be rejected
        const badDirectFileForm = new FormData()
        badDirectFileForm.append("teamName", `${runTag} BadDirectFile`)
        badDirectFileForm.append("domainTrack", "AI & Health")
        badDirectFileForm.append("submissionDocument", new Blob([Buffer.from("dummy-ppt")], { type: "application/pdf" }), "deck.pdf")
        badDirectFileForm.append("members", JSON.stringify([{ name: "Friend", email: teammateEmail, collegeId: "1MJ23AI002" }]))
        const badDirectRes = await leadClient.request("POST", `/teams/events/${event1._id}/register`, badDirectFileForm, true)
        assert.equal(badDirectRes.status, 400, "Expected direct PPT upload to fail with 400")

        // Valid Paid Team Registration (₹100 initial UPI proof + saved bank + pre-registered teammate email)
        const regForm = new FormData()
        regForm.append("teamName", `${runTag} Matrix`)
        regForm.append("domainTrack", "AI & Health")
        regForm.append("paymentMethod", "manual_upi")
        regForm.append("transactionId", "412345678901")
        regForm.append("paymentScreenshot", new Blob([TINY_PNG_BYTES], { type: "image/png" }), "upi-proof.png")
        regForm.append("winnerBankDetails", JSON.stringify({
            accountHolderName: "Virtual Lead",
            accountNumber: "123456789012",
            ifscCode: "SBIN0001234",
            bankName: "State Bank of India"
        }))
        regForm.append("members", JSON.stringify([
            { name: "Friend User", email: teammateEmail, collegeId: "1MJ23AI099", department: "AIML" }
        ]))

        const regRes = await leadClient.request("POST", `/teams/events/${event1._id}/register`, regForm, true)
        assert.equal(regRes.status, 201, `Team register failed: ${JSON.stringify(regRes.body)}`)
        const team1 = regRes.body.data
        createdTeamIds.push(team1._id)
        if (team1.paymentScreenshot?.public_id) cloudinaryPublicIds.push(team1.paymentScreenshot.public_id)

        assert.equal(team1.eventId?.title, event1.title, "Populated eventId.title missing on register response!")
        assert.equal(team1.domainTrack, "AI & Health")
        assert.equal(team1.paymentStatus, "pending")
        assert.equal(team1.submissionStatus, "awaiting_payment")
        assert.equal(team1.registrationStatus, "pending")
        assert.equal(team1.qrCode, "", "QR must stay locked while payment/PPT pending")

        // Ensure PPT Drive submission is BLOCKED before payment verification
        const earlyPptRes = await leadClient.request("PATCH", `/teams/${team1._id}/submit-ppt`, {
            submissionDriveUrl: "https://drive.google.com/file/d/earlyTestDeck/view"
        })
        assert.equal(earlyPptRes.status, 400, "PPT submission must be rejected before payment verification!")

        // Ensure QR pass endpoint rejects unconfirmed paid+PPT team
        const earlyQrRes = await leadClient.request("GET", `/teams/${team1._id}/qr-pass`)
        assert.equal(earlyQrRes.status, 400, "Unconfirmed team QR pass must be rejected with 400!")

        // Ensure savedPayoutBank was persisted on Lead's User profile and works on Event 2
        const meRes = await leadClient.request("GET", "/users/me")
        assert.equal(meRes.status, 200)
        assert.equal(meRes.body.data?.savedPayoutBank?.accountNumberLast4, "9012")
        assert.equal(meRes.body.data?.savedPayoutBank?.ifscCode, "SBIN0001234")

        const reg2Res = await leadClient.request("POST", `/teams/events/${event2._id}/register`, {
            teamName: `${runTag} Solo`,
            paymentMethod: "free",
            winnerBankDetails: { useSavedBank: true }
        })
        assert.equal(reg2Res.status, 201, `Saved bank event2 register failed: ${JSON.stringify(reg2Res.body)}`)
        const team2 = reg2Res.body.data
        createdTeamIds.push(team2._id)
        assert.equal(team2.registrationStatus, "confirmed")
        assert(team2.qrCode.startsWith("data:image/png;base64,"), "Free event QR code must generate immediately!")

        const decBankRes = await facultyClient.request("GET", `/teams/${team2._id}/winner-bank`)
        assert.equal(decBankRes.status, 200)
        assert.equal(decBankRes.body.data.accountNumber, "123456789012", "Reused saved bank failed decryption!")
        console.log("  [PASS] Paid registration locked QR/PPT until verified; saved bank reused cleanly; free event generated real QR.")

        console.log("\n=== 4. Teammate Post-Registration Signup Sync ===")
        const matePhone = String(Date.now() + 3).slice(-9)
        const mateUser = await registerVirtualUser(teammateClient, {
            name: "Virtual Friend",
            email: teammateEmail,
            phoneSuffix: matePhone,
            role: "student",
            department: "AIML"
        })
        const mateLogin = await teammateClient.request("POST", "/users/login", {
            email: teammateEmail,
            password: "Password@123"
        })
        assert.equal(mateLogin.status, 200)

        const mateRegs = await teammateClient.request("GET", "/teams/my-registrations")
        assert.equal(mateRegs.status, 200)
        const foundTeamOnMate = mateRegs.body.data.find(t => String(t._id) === String(team1._id))
        assert(foundTeamOnMate, "Newly registered teammate did not see pre-registered team in my-registrations!")
        const matchedMember = foundTeamOnMate.members.find(m => m.email === teammateEmail)
        assert.equal(String(matchedMember?.userId), String(mateUser._id), "Teammate userId was not linked on signup!")
        console.log("  [PASS] Friend who signed up AFTER registration sees pre-registered team & event immediately.")

        console.log("\n=== 5. Coordinator Verifies Payment -> Drive PPT Unlocks -> Shortlist -> Final Fee -> QR & Gate Check-In ===")
        // Coordinator verifies initial payment -> unlocks PPT Drive upload (registration stays pending until PPT shortlist + final fee)
        const verifyPayRes = await coordClient.request("PATCH", `/teams/${team1._id}/verify-payment`, {
            status: "verified"
        })
        assert.equal(verifyPayRes.status, 200, `Verify payment failed: ${JSON.stringify(verifyPayRes.body)}`)
        assert.equal(verifyPayRes.body.data.paymentStatus, "verified")
        assert.equal(verifyPayRes.body.data.submissionStatus, "awaiting_submission")
        assert.equal(verifyPayRes.body.data.registrationStatus, "pending")

        // Non-Drive URL must fail
        const badUrlRes = await leadClient.request("PATCH", `/teams/${team1._id}/submit-ppt`, {
            submissionDriveUrl: "https://example.com/not-drive.pptx"
        })
        assert.equal(badUrlRes.status, 400, "Expected non-Google-Drive link rejection")

        // Valid Google Drive URL succeeds
        const pptRes = await leadClient.request("PATCH", `/teams/${team1._id}/submit-ppt`, {
            submissionDriveUrl: "https://drive.google.com/file/d/1ValidVirtualPitchDeckId/view?usp=sharing"
        })
        assert.equal(pptRes.status, 200, `Submit PPT failed: ${JSON.stringify(pptRes.body)}`)
        assert.equal(pptRes.body.data.submissionStatus, "pending")

        // Coordinator shortlists PPT -> Final Fee ₹200 required
        const shortlistRes = await coordClient.request("PATCH", `/teams/${team1._id}/review-submission`, {
            status: "shortlisted",
            feedback: "Strong AI pitch deck"
        })
        assert.equal(shortlistRes.status, 200, `Shortlist failed: ${JSON.stringify(shortlistRes.body)}`)
        assert.equal(shortlistRes.body.data.submissionStatus, "shortlisted")
        assert.equal(shortlistRes.body.data.finalPayment.status, "pending")
        assert.equal(shortlistRes.body.data.finalPayment.amount, 200)
        assert.equal(shortlistRes.body.data.registrationStatus, "pending")

        // Lead pays Final Fee (₹200) -> Faculty verifies -> Registration confirmed + QR generated
        const finalForm = new FormData()
        finalForm.append("transactionId", "512345678902")
        finalForm.append("paymentScreenshot", new Blob([TINY_PNG_BYTES], { type: "image/png" }), "final-proof.png")
        const finalPayRes = await leadClient.request("POST", `/teams/${team1._id}/final-payment`, finalForm, true)
        assert.equal(finalPayRes.status, 200, `Submit final payment failed: ${JSON.stringify(finalPayRes.body)}`)
        if (finalPayRes.body?.data?.finalPayment?.paymentScreenshot?.public_id) {
            cloudinaryPublicIds.push(finalPayRes.body.data.finalPayment.paymentScreenshot.public_id)
        }

        const verifyFinalRes = await facultyClient.request("PATCH", `/teams/${team1._id}/verify-final-payment`, {
            status: "verified"
        })
        assert.equal(verifyFinalRes.status, 200, `Verify final payment failed: ${JSON.stringify(verifyFinalRes.body)}`)
        assert.equal(verifyFinalRes.body.data.finalPayment.status, "verified")
        assert.equal(verifyFinalRes.body.data.registrationStatus, "confirmed")
        assert(verifyFinalRes.body.data.qrCode.startsWith("data:image/png;base64,"), "Final verified team missing QR code!")

        // Both Lead and Teammate can fetch QR pass
        const mateQrRes = await teammateClient.request("GET", `/teams/${team1._id}/qr-pass`)
        assert.equal(mateQrRes.status, 200, `Teammate QR pass failed: ${JSON.stringify(mateQrRes.body)}`)
        assert(mateQrRes.body.data.qrCode.startsWith("data:image/png;base64,"))

        // Coordinator verifies QR at gate using registration number
        redisCleanupKeys.push(
            `event:${event1._id}:pending_checkin`,
            `event:${event1._id}:checked_in`,
            `event:${event1._id}:teams`
        )
        const checkinRes = await coordClient.request("POST", "/teams/verify-qr-checkin", {
            eventId: event1._id,
            qrData: team1.registrationNumber
        })
        assert.equal(checkinRes.status, 200, `Gate QR check-in failed: ${JSON.stringify(checkinRes.body)}`)
        assert.equal(checkinRes.body.data.teamId, String(team1._id))
        console.log("  [PASS] Coordinator payment verification, gated Drive PPT, shortlist, final fee, QR pass, and check-in succeeded.")

        console.log("\n=== 6. Free + PPT Flow, Meal Pass Claim, RAG Chat Guard, Export & Soft Delete Cascade ===")
        // 6a. Free + PPT Required flow (event3)
        const createRes3 = await facultyClient.request("POST", "/events", {
            title: `${runTag} Free Pitch`,
            description: "Free entry event requiring Google Drive pitch submission before shortlist confirmation.",
            category: "Hackathon",
            department: "AIML",
            venue: "MIT Auditorium",
            registrationStartDate: new Date(now - 60000).toISOString(),
            registrationEndDate: new Date(now + 3600 * 1000).toISOString(),
            startDate: new Date(now + 7200 * 1000).toISOString(),
            endDate: new Date(now + 14400 * 1000).toISOString(),
            participationType: "Individual",
            maxParticipants: 30,
            registrationFee: 0,
            rules: ["Submit Drive pitch deck"],
            budget: { totalAllocated: 1000, categories: [] },
            submissionSettings: {
                isRequired: true,
                submissionMode: "drive_only",
                initialRegistrationFee: 0,
                finalParticipationFee: 0
            }
        })
        assert.equal(createRes3.status, 201, `Create event3 failed: ${JSON.stringify(createRes3.body)}`)
        const event3 = createRes3.body.data
        createdEventIds.push(event3._id)
        redisCleanupKeys.push(`event:${event3._id}`)

        // Register without Drive URL must return 400
        const missingDriveRes = await leadClient.request("POST", `/teams/events/${event3._id}/register`, {
            teamName: `${runTag} MissingDeck`,
            paymentMethod: "free"
        })
        assert.equal(missingDriveRes.status, 400, "Free+PPT event must reject registration without Google Drive link!")

        // Register with Drive URL creates pending submission -> Faculty shortlist auto-confirms with QR
        const reg3Res = await leadClient.request("POST", `/teams/events/${event3._id}/register`, {
            teamName: `${runTag} PitchLead`,
            paymentMethod: "free",
            submissionDriveUrl: "https://drive.google.com/file/d/1FreePitchDeckId/view?usp=sharing"
        })
        assert.equal(reg3Res.status, 201, `Free+PPT register failed: ${JSON.stringify(reg3Res.body)}`)
        const team3 = reg3Res.body.data
        createdTeamIds.push(team3._id)
        assert.equal(team3.registrationStatus, "pending")
        assert.equal(team3.submissionStatus, "pending")
        assert.equal(team3.qrCode, "")

        const shortlistFreeRes = await facultyClient.request("PATCH", `/teams/${team3._id}/review-submission`, {
            status: "shortlisted",
            feedback: "Great pitch"
        })
        assert.equal(shortlistFreeRes.status, 200, `Free+PPT shortlist failed: ${JSON.stringify(shortlistFreeRes.body)}`)
        assert.equal(shortlistFreeRes.body.data.registrationStatus, "confirmed")
        assert(shortlistFreeRes.body.data.qrCode.startsWith("data:image/png;base64,"), "Free+PPT shortlist must generate QR!")

        // 6b. Meal pass preview & member claim on event2 / team2
        redisCleanupKeys.push(`event:${event2._id}:meal:lunch:claimed`)
        const mealPreviewRes = await facultyClient.request("POST", "/teams/claim-meal-pass", {
            qrData: team2.registrationNumber,
            eventId: event2._id,
            slotId: "lunch",
            action: "preview"
        })
        assert.equal(mealPreviewRes.status, 200, `Meal preview failed: ${JSON.stringify(mealPreviewRes.body)}`)
        assert.equal(mealPreviewRes.body.data.mode, "select_members")
        assert(Array.isArray(mealPreviewRes.body.data.members) && mealPreviewRes.body.data.members.length >= 1)
        const targetMemberKey = mealPreviewRes.body.data.members[0].memberKey

        const mealClaimRes = await facultyClient.request("POST", "/teams/claim-meal-pass", {
            qrData: team2.registrationNumber,
            eventId: event2._id,
            slotId: "lunch",
            memberKeys: [targetMemberKey]
        })
        assert.equal(mealClaimRes.status, 200, `Meal claim failed: ${JSON.stringify(mealClaimRes.body)}`)
        assert.equal(mealClaimRes.body.data.claimed, true)

        const dupMealRes = await facultyClient.request("POST", "/teams/claim-meal-pass", {
            qrData: team2.registrationNumber,
            eventId: event2._id,
            slotId: "lunch",
            memberKeys: [targetMemberKey]
        })
        assert.equal(dupMealRes.status, 400, "Duplicate meal claim must be rejected with 400!")

        // 6c. AI RAG chat guard (disabled on event1 -> 403, enabled on event2 -> 200)
        const disabledRagRes = await leadClient.request("POST", "/ai/rag/chat", {
            eventId: event1._id,
            query: "hello"
        })
        assert.equal(disabledRagRes.status, 403, "Disabled event AI chat must return 403!")

        const activeRagRes = await leadClient.request("POST", "/ai/rag/chat", {
            eventId: event2._id,
            query: "hello"
        })
        assert.equal(activeRagRes.status, 200, `Active event AI chat failed: ${JSON.stringify(activeRagRes.body)}`)
        assert(typeof activeRagRes.body.data?.answer === "string" && activeRagRes.body.data.answer.length > 0)

        // 6d. Export event1 data & Soft-delete cascade verification
        const exportRes = await facultyClient.request("GET", `/events/${event1._id}/export`)
        assert.equal(exportRes.status, 200, `Event export failed: ${JSON.stringify(exportRes.body)}`)
        assert.equal(exportRes.body.data.summary.confirmedTeams, 1)
        assert.equal(exportRes.body.data.summary.checkedInTeams, 1)
        assert(exportRes.body.data.teams.some(t => t.teamId === String(team1._id)))

        const delEventRes = await facultyClient.request("DELETE", `/events/${event1._id}`)
        assert.equal(delEventRes.status, 200, `Soft delete event failed: ${JSON.stringify(delEventRes.body)}`)

        const leadRegsAfterDel = await leadClient.request("GET", "/teams/my-registrations")
        assert.equal(leadRegsAfterDel.status, 200)
        assert(!leadRegsAfterDel.body.data.some(t => String(t._id) === String(team1._id)), "Deleted event team leaked in Lead my-registrations!")

        const mateRegsAfterDel = await teammateClient.request("GET", "/teams/my-registrations")
        assert.equal(mateRegsAfterDel.status, 200)
        assert(!mateRegsAfterDel.body.data.some(t => String(t._id) === String(team1._id)), "Deleted event team leaked in Teammate my-registrations!")
        console.log("  [PASS] Free+PPT flow, meal pass claim, RAG chat guard, event export, and soft-delete cascade verified.")

        console.log("\nVIRTUAL_USER_E2E_ALL_PASSED")
    } catch (err) {
        console.error("VIRTUAL_USER_E2E_FAILED:", err)
        process.exitCode = 1
    } finally {
        console.log("\n=== Cleanup Virtual Test Records ===")
        if (createdTeamIds.length > 0) {
            await Team.deleteMany({ _id: { $in: createdTeamIds } }).setOptions({ withDeleted: true }).catch(() => {})
        }
        if (createdEventIds.length > 0) {
            await Coordinator.deleteMany({ eventId: { $in: createdEventIds } }).catch(() => {})
            await Event.deleteMany({ _id: { $in: createdEventIds } }).setOptions({ withDeleted: true }).catch(() => {})
            const AiQueryLog = getAiQueryLogModel()
            await AiQueryLog?.deleteMany({ eventId: { $in: createdEventIds.map(String) } }).catch(() => {})
        }
        if (createdUserIds.length > 0) {
            await User.deleteMany({ _id: { $in: createdUserIds } }).setOptions({ withDeleted: true }).catch(() => {})
        }
        for (const pubId of cloudinaryPublicIds) {
            await deletFromCloudinary(pubId).catch(() => {})
        }
        if (redisCleanupKeys.length > 0 && redisClient.isOpen) {
            await redisClient.del(redisCleanupKeys).catch(() => {})
        }
        await deleteCachePattern("events:*").catch(() => {})
        server.close()
        process.exit(process.exitCode || 0)
    }
}

runVirtualUserSuite()
