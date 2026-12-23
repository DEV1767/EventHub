import fs from "fs"
import path from "path"
import mongoose from "mongoose"
import { Router } from "express"
import QRCode from "qrcode"
import Event from "../models/event.models.js"
import { getPublicSystemStatus } from "../controllers/adminOps.controllers.js"
import { submitPublicInquiryHandler } from "../controllers/contactBooking.controllers.js"
import { submitIssueReport, submitAutoErrorReport } from "../controllers/issueReport.controllers.js"
import { apiRateLimiter, inquiryRateLimiter } from "../middlewares/rateLimiter.middlewares.js"
import { blockRestrictedIfLoggedIn } from "../middlewares/auth.middleware.js"
import { uploadImage } from "../middlewares/multer.middlewares.js"
import { verifyQrPayload } from "../utils/qr.js"
import { ApiError } from "../utils/apiHandler.js"
import { getSignedCloudinaryDownloadUrl } from "../utils/cloudinary.js"

const router = Router()

router.get("/status", apiRateLimiter, getPublicSystemStatus)
router.post("/inquiries", inquiryRateLimiter, submitPublicInquiryHandler)
router.post("/bookings", inquiryRateLimiter, submitPublicInquiryHandler)
router.post("/book-call", inquiryRateLimiter, submitPublicInquiryHandler)
router.post("/issues", blockRestrictedIfLoggedIn, inquiryRateLimiter, uploadImage.single("screenshot"), submitIssueReport)
router.post("/issues/auto", blockRestrictedIfLoggedIn, inquiryRateLimiter, submitAutoErrorReport)

const SITE_OG_BANNER_PATH = path.resolve("public/og-banner.jpg")
const HOST_OG_BANNER_PATH = path.resolve("public/og-host-banner.jpg")

const escapeHtml = (val = "") =>
    String(val)
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#39;")

const formatCloudinaryOgImage = (rawUrl = "") => {
    const url = String(rawUrl || "").trim()
    if (!url || !/^https?:\/\//i.test(url)) return ""
    if (/res\.cloudinary\.com\/.+\/image\/upload\//i.test(url)) {
        return url.replace(
            "/image/upload/",
            "/image/upload/c_fill,w_1200,h_630,f_jpg,q_80/"
        )
    }
    return url
}

const getBaseUrls = (req) => {
    const frontendUrl = (process.env.FRONTEND_URL || "https://eventhub--web.vercel.app").replace(/\/+$/, "")
    const appUrl = (
        process.env.APP_URL ||
        `${req.protocol}://${req.get("host")}`
    ).replace(/\/+$/, "")
    return { frontendUrl, appUrl }
}

const buildOgHtml = ({ title, description, imageUrl, pageUrl, redirectUrl, siteName = "EventHub" }) => {
    const safeTitle = escapeHtml(title)
    const safeDesc = escapeHtml(description)
    const safeImg = escapeHtml(imageUrl)
    const safePage = escapeHtml(pageUrl)
    const safeRedirect = escapeHtml(redirectUrl || pageUrl)
    const safeSite = escapeHtml(siteName)
    return `<!doctype html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <title>${safeTitle}</title>
  <meta name="description" content="${safeDesc}" />
  <meta property="og:type" content="website" />
  <meta property="og:site_name" content="${safeSite}" />
  <meta property="og:url" content="${safePage}" />
  <meta property="og:title" content="${safeTitle}" />
  <meta property="og:description" content="${safeDesc}" />
  <meta property="og:image" content="${safeImg}" />
  <meta property="og:image:secure_url" content="${safeImg}" />
  <meta property="og:image:type" content="image/jpeg" />
  <meta property="og:image:width" content="1200" />
  <meta property="og:image:height" content="630" />
  <meta name="twitter:card" content="summary_large_image" />
  <meta name="twitter:title" content="${safeTitle}" />
  <meta name="twitter:description" content="${safeDesc}" />
  <meta name="twitter:image" content="${safeImg}" />
  <meta http-equiv="refresh" content="0;url=${safeRedirect}" />
</head>
<body>
  <p>Redirecting to <a href="${safeRedirect}">${safeTitle}</a>...</p>
</body>
</html>`
}

router.get("/og-banner.jpg", (_req, res) => {
    if (!fs.existsSync(SITE_OG_BANNER_PATH)) {
        return res.status(404).end()
    }
    res.setHeader("Content-Type", "image/jpeg")
    res.setHeader("Cache-Control", "public, max-age=86400")
    return res.sendFile(SITE_OG_BANNER_PATH)
})

router.get("/og-host-banner.jpg", (_req, res) => {
    if (!fs.existsSync(HOST_OG_BANNER_PATH)) {
        return res.status(404).end()
    }
    res.setHeader("Content-Type", "image/jpeg")
    res.setHeader("Cache-Control", "public, max-age=86400")
    return res.sendFile(HOST_OG_BANNER_PATH)
})

router.get("/host-preview", apiRateLimiter, (req, res) => {
    const { frontendUrl, appUrl } = getBaseUrls(req)
    const html = buildOgHtml({
        title: "Host Your Campus Event | EventHub",
        description: "Launch events at ₹0 upfront, collect fees straight into your UPI via Shareable QR, screen PPTs, automate student Q&A with AI, and verify gate & meal passes in seconds.",
        imageUrl: `${appUrl}/api/v1/public/og-host-banner.jpg`,
        pageUrl: `${frontendUrl}/host`,
        redirectUrl: `${frontendUrl}/host`
    })
    res.setHeader("Content-Type", "text/html; charset=utf-8")
    res.setHeader("Cache-Control", "public, max-age=300")
    return res.status(200).send(html)
})

router.get("/site-preview", apiRateLimiter, (req, res) => {
    const { frontendUrl, appUrl } = getBaseUrls(req)
    const html = buildOgHtml({
        title: "EventHub | Explore Events & Hackathons",
        description: "Discover college events, hackathons, and workshops — register your team in seconds and check in with instant QR passes.",
        imageUrl: `${appUrl}/api/v1/public/og-banner.jpg`,
        pageUrl: `${frontendUrl}/`,
        redirectUrl: `${frontendUrl}/`
    })
    res.setHeader("Content-Type", "text/html; charset=utf-8")
    res.setHeader("Cache-Control", "public, max-age=300")
    return res.status(200).send(html)
})

router.get("/event-preview/:eventId", apiRateLimiter, async (req, res, next) => {
    try {
        const { eventId } = req.params
        const { frontendUrl, appUrl } = getBaseUrls(req)
        const fallbackImg = `${appUrl}/api/v1/public/og-banner.jpg`

        const event = mongoose.isValidObjectId(eventId)
            ? await Event.findOne({
                _id: eventId,
                status: { $nin: ["Draft", "Deleted"] },
                isDeleted: { $ne: true }
            }).select("title description banner advertisementBanner category collegename venue startDate registrationFee participationType").lean()
            : null

        if (!event) {
            const html = buildOgHtml({
                title: "EventHub | Campus Events & Hackathons",
                description: "Discover college events, hackathons, and workshops — register your team in seconds and check in with instant QR passes.",
                imageUrl: fallbackImg,
                pageUrl: `${frontendUrl}/events`,
                redirectUrl: `${frontendUrl}/events`
            })
            res.setHeader("Content-Type", "text/html; charset=utf-8")
            return res.status(200).send(html)
        }

        const rawBanner = event.banner?.url || event.advertisementBanner?.url || ""
        const imageUrl = formatCloudinaryOgImage(rawBanner) || fallbackImg
        const parts = []
        if (event.startDate) {
            const d = new Date(event.startDate)
            if (!Number.isNaN(d.getTime())) {
                parts.push(d.toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric" }))
            }
        }
        if (event.venue || event.collegename) {
            parts.push(event.venue || event.collegename)
        }
        if (Number(event.registrationFee) > 0) {
            parts.push(`₹${Number(event.registrationFee)}`)
        } else {
            parts.push("Free Entry")
        }
        const rawDesc = String(event.description || "").replace(/\s+/g, " ").trim()
        const metaLine = parts.join(" · ")
        const combined = rawDesc ? `${metaLine} — ${rawDesc}` : metaLine
        const description = combined.length > 180 ? `${combined.slice(0, 177).trim()}...` : combined
        const eventUrl = `${frontendUrl}/events/${event._id}`

        const html = buildOgHtml({
            title: `${event.title} | EventHub`,
            description,
            imageUrl,
            pageUrl: eventUrl,
            redirectUrl: eventUrl
        })
        res.setHeader("Content-Type", "text/html; charset=utf-8")
        res.setHeader("Cache-Control", "public, max-age=300")
        return res.status(200).send(html)
    } catch (err) {
        return next(err)
    }
})

router.get("/events/:eventId/rulebook", apiRateLimiter, async (req, res, next) => {
    try {
        const { eventId } = req.params
        if (!mongoose.isValidObjectId(eventId)) {
            return next(new ApiError(400, "Invalid event ID"))
        }

        const event = await Event.findOne({
            _id: eventId,
            status: { $ne: "Deleted" },
            isDeleted: { $ne: true }
        }).select("title rulebookDocument").lean()

        const doc = event?.rulebookDocument
        if (!doc?.url) {
            return next(new ApiError(404, "Rulebook PDF not found for this event"))
        }

        const rawName = String(doc.originalName || `${event.title || "event"}-rulebook.pdf`)
            .replace(/[\r\n"\\/]+/g, "_")
            .replace(/[^A-Za-z0-9._() -]/g, "_")
            .trim()
        const safeFilename = rawName.toLowerCase().endsWith(".pdf") ? rawName : `${rawName || "rulebook"}.pdf`

        const isCloudinary = /^https?:\/\/res\.cloudinary\.com\//i.test(doc.url)
        const fetchUrl = isCloudinary && doc.public_id
            ? getSignedCloudinaryDownloadUrl({
                url: doc.url,
                publicId: doc.public_id,
                format: "pdf",
                attachment: true
            })
            : doc.url

        const upstream = await fetch(fetchUrl, { method: "GET" })
        if (!upstream.ok) {
            return next(new ApiError(502, "Unable to retrieve rulebook PDF from storage"))
        }

        const contentLength = Number(upstream.headers.get("content-length") || 0)
        if (contentLength > 10 * 1024 * 1024) {
            return next(new ApiError(413, "Rulebook PDF exceeds download size limit"))
        }

        const pdfBuffer = Buffer.from(await upstream.arrayBuffer())
        if (pdfBuffer.length > 10 * 1024 * 1024) {
            return next(new ApiError(413, "Rulebook PDF exceeds download size limit"))
        }

        res.setHeader("Content-Type", "application/pdf")
        res.setHeader("Content-Disposition", `attachment; filename="${safeFilename}"`)
        res.setHeader("X-Content-Type-Options", "nosniff")
        res.setHeader("Cache-Control", "public, max-age=86400, s-maxage=604800, stale-while-revalidate=86400")
        return res.status(200).send(pdfBuffer)
    } catch (err) {
        return next(new ApiError(500, err?.message || "Failed to download rulebook PDF"))
    }
})

router.get("/qr-pass.png", apiRateLimiter, async (req, res, next) => {
    try {
        const { tid, reg, eid, exp, sig } = req.query || {}
        const verification = verifyQrPayload({
            tid: String(tid || ""),
            reg: String(reg || ""),
            eid: String(eid || ""),
            exp: exp !== undefined ? Number(exp) : undefined,
            sig: String(sig || "")
        })
        if (!verification.isValid) {
            return res.status(403).json({ success: false, message: "Invalid or expired QR pass signature" })
        }
        const pngBuffer = await QRCode.toBuffer(JSON.stringify(verification.data), {
            type: "png",
            errorCorrectionLevel: "M",
            margin: 2,
            width: 360,
            color: { dark: "#000000", light: "#ffffff" }
        })
        res.setHeader("Content-Type", "image/png")
        res.setHeader("Cache-Control", "public, max-age=300")
        return res.status(200).send(pngBuffer)
    } catch (err) {
        return next(new ApiError(500, "Failed to render QR pass"))
    }
})

if (process.env.NODE_ENV === "development" && !process.env.RENDER && !process.env.VERCEL) {
    router.get("/_test-500", () => {
        throw new ApiError(500, "Intentional dev 500 error for alert testing")
    })
}

export default router
