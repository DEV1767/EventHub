import crypto from "crypto"
import fs from "fs"
import os from "os"
import path from "path"
import multer from "multer"
import { ApiError } from "../utils/apiHandler.js"

const tempDir = path.join(os.tmpdir(), "eventhub-uploads")

if (!fs.existsSync(tempDir)) {
    fs.mkdirSync(tempDir, { recursive: true })
}

const TYPE_SPECS = {
    "image/jpeg": { exts: [".jpg", ".jpeg"], defaultExt: ".jpg" },
    "image/png": { exts: [".png"], defaultExt: ".png" },
    "image/webp": { exts: [".webp"], defaultExt: ".webp" },
    "application/pdf": { exts: [".pdf"], defaultExt: ".pdf" },
    "application/vnd.ms-powerpoint": { exts: [".ppt"], defaultExt: ".ppt" },
    "application/vnd.openxmlformats-officedocument.presentationml.presentation": {
        exts: [".pptx"],
        defaultExt: ".pptx"
    }
}

const IMAGE_MIMES = ["image/jpeg", "image/png", "image/webp"]
const IMAGE_OR_PDF_MIMES = [...IMAGE_MIMES, "application/pdf"]
const PDF_ONLY_MIMES = ["application/pdf"]
const ALL_ALLOWED_MIMES = Object.keys(TYPE_SPECS)

const collectUploadedFiles = (req) => {
    const files = []
    if (req.file) files.push(req.file)
    if (Array.isArray(req.files)) {
        files.push(...req.files)
    } else if (req.files && typeof req.files === "object") {
        for (const list of Object.values(req.files)) {
            if (Array.isArray(list)) files.push(...list)
        }
    }
    return files
}

const cleanupFiles = (files) => {
    for (const f of files) {
        if (f?.path) {
            fs.promises.unlink(f.path).catch(() => {})
        }
    }
}

const matchesMagicBytes = (filePath, mimetype) => {
    let fd
    try {
        fd = fs.openSync(filePath, "r")
        const buf = Buffer.alloc(16)
        const bytesRead = fs.readSync(fd, buf, 0, 16, 0)
        if (bytesRead < 4) return false

        if (mimetype === "image/jpeg") {
            return buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff
        }
        if (mimetype === "image/png") {
            return bytesRead >= 8 &&
                buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 &&
                buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a
        }
        if (mimetype === "image/webp") {
            return bytesRead >= 12 &&
                buf.subarray(0, 4).toString("ascii") === "RIFF" &&
                buf.subarray(8, 12).toString("ascii") === "WEBP"
        }
        if (mimetype === "application/pdf") {
            return bytesRead >= 5 && buf.subarray(0, 5).toString("ascii") === "%PDF-"
        }
        if (mimetype === "application/vnd.ms-powerpoint") {
            return bytesRead >= 8 &&
                buf[0] === 0xd0 && buf[1] === 0xcf && buf[2] === 0x11 && buf[3] === 0xe0 &&
                buf[4] === 0xa1 && buf[5] === 0xb1 && buf[6] === 0x1a && buf[7] === 0xe1
        }
        if (mimetype === "application/vnd.openxmlformats-officedocument.presentationml.presentation") {
            return buf[0] === 0x50 && buf[1] === 0x4b && (buf[2] === 0x03 || buf[2] === 0x05 || buf[2] === 0x07)
        }
        return false
    } catch {
        return false
    } finally {
        if (fd !== undefined) {
            try { fs.closeSync(fd) } catch {}
        }
    }
}

const storage = multer.diskStorage({
    destination: (_req, _file, cb) => {
        cb(null, tempDir)
    },
    filename: (_req, file, cb) => {
        const spec = TYPE_SPECS[file.mimetype]
        const ext = path.extname(file.originalname || "").toLowerCase()
        const safeExt = spec && spec.exts.includes(ext) ? ext : (spec?.defaultExt || ".bin")
        cb(null, `${crypto.randomUUID()}${safeExt}`)
    }
})

/**
 * Builds a hardened Multer wrapper with MIME/extension allowlists, magic-byte validation,
 * tight size caps, and automatic temp-file cleanup outside public/.
 */
export const MAX_IMAGE_SIZE_BYTES = 200 * 1024 // 200 KB hard cap for all image uploads

export const createUploadMiddleware = ({
    allowedMimes = ALL_ALLOWED_MIMES,
    maxSizeBytes = 10 * 1024 * 1024,
    maxImageSizeBytes = MAX_IMAGE_SIZE_BYTES
} = {}) => {
    const allowedSet = new Set(allowedMimes)
    const instance = multer({
        storage,
        fileFilter: (_req, file, cb) => {
            const spec = TYPE_SPECS[file.mimetype]
            const ext = path.extname(file.originalname || "").toLowerCase()
            if (!allowedSet.has(file.mimetype) || !spec || !spec.exts.includes(ext)) {
                return cb(new ApiError(400, `Unsupported file type or extension: ${ext || file.mimetype}`))
            }
            cb(null, true)
        },
        limits: {
            fileSize: maxSizeBytes,
            fieldSize: 2 * 1024 * 1024
        }
    })

    const wrap = (multerMiddleware) => (req, res, next) => {
        multerMiddleware(req, res, (err) => {
            const files = collectUploadedFiles(req)
            const runCleanup = () => cleanupFiles(files)
            res.once("finish", runCleanup)
            res.once("close", runCleanup)

            if (err) {
                runCleanup()
                if (err instanceof multer.MulterError) {
                    if (err.code === "LIMIT_FILE_SIZE" && maxSizeBytes <= MAX_IMAGE_SIZE_BYTES) {
                        return next(new ApiError(400, "Image size must not exceed 200KB"))
                    }
                    return next(new ApiError(400, err.message))
                }
                return next(err)
            }

            for (const f of files) {
                if (!matchesMagicBytes(f.path, f.mimetype)) {
                    runCleanup()
                    return next(new ApiError(400, "File content does not match its declared file type"))
                }
                if (IMAGE_MIMES.includes(f.mimetype) && f.size > maxImageSizeBytes) {
                    runCleanup()
                    const limitLabel = maxImageSizeBytes >= 1024 * 1024
                        ? `${Math.round(maxImageSizeBytes / (1024 * 1024))} MB`
                        : `${Math.round(maxImageSizeBytes / 1024)}KB`
                    return next(new ApiError(400, `Image size must not exceed ${limitLabel}`))
                }
            }

            return next()
        })
    }

    return {
        single: (field) => wrap(instance.single(field)),
        array: (field, maxCount) => wrap(instance.array(field, maxCount)),
        fields: (fields) => wrap(instance.fields(fields))
    }
}

export const uploadImage = createUploadMiddleware({
    allowedMimes: IMAGE_MIMES,
    maxSizeBytes: MAX_IMAGE_SIZE_BYTES
})

export const uploadImageOrPdf = createUploadMiddleware({
    allowedMimes: IMAGE_OR_PDF_MIMES,
    maxSizeBytes: 5 * 1024 * 1024
})

export const uploadPdf = createUploadMiddleware({
    allowedMimes: PDF_ONLY_MIMES,
    maxSizeBytes: 10 * 1024 * 1024
})

export const uploadBillPdf = createUploadMiddleware({
    allowedMimes: IMAGE_OR_PDF_MIMES,
    maxSizeBytes: 2 * 1024 * 1024,
    maxImageSizeBytes: 2 * 1024 * 1024
})

export const upload = createUploadMiddleware({
    allowedMimes: ALL_ALLOWED_MIMES,
    maxSizeBytes: 15 * 1024 * 1024
})

export default upload
