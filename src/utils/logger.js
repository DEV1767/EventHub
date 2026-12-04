import fs from "fs"
import path from "path"

const LOG_DIR = path.resolve(process.cwd(), "logs")
if (!fs.existsSync(LOG_DIR)) {
    try {
        fs.mkdirSync(LOG_DIR, { recursive: true })
    } catch {
        // Fallback if unable to create
    }
}

const AI_LOG_FILE = path.join(LOG_DIR, "ai_operations.log")
const SYSTEM_LOG_FILE = path.join(LOG_DIR, "eventhub.log")

function formatTimestamp() {
    return new Date().toISOString().replace("T", " ").substring(0, 19)
}

function appendToLogFile(filePath, message) {
    try {
        fs.appendFileSync(filePath, message + "\n", "utf8")
    } catch (err) {
        console.error("Failed to write to log file:", err.message)
    }
}

export const logger = {
    info: (tag, message) => {
        const line = `[${formatTimestamp()}] [INFO] [${tag}] ${message}`
        console.log(`\x1b[36m[${formatTimestamp()}]\x1b[0m \x1b[32m[INFO]\x1b[0m \x1b[33m[${tag}]\x1b[0m ${message}`)
        appendToLogFile(SYSTEM_LOG_FILE, line)
    },

    ai: (tag, message, details = null) => {
        const line = `[${formatTimestamp()}] [AI_PIPELINE] [${tag}] ${message}${details ? " | " + JSON.stringify(details) : ""}`
        console.log(`\x1b[36m[${formatTimestamp()}]\x1b[0m \x1b[35m[AI_PIPELINE]\x1b[0m \x1b[33m[${tag}]\x1b[0m ${message}`)
        if (details) {
            console.log(`   \x1b[90m↳ ${JSON.stringify(details, null, 2)}\x1b[0m`)
        }
        appendToLogFile(AI_LOG_FILE, line)
        appendToLogFile(SYSTEM_LOG_FILE, line)
    },

    warn: (tag, message) => {
        const line = `[${formatTimestamp()}] [WARN] [${tag}] ${message}`
        console.warn(`\x1b[36m[${formatTimestamp()}]\x1b[0m \x1b[33m[WARN]\x1b[0m \x1b[33m[${tag}]\x1b[0m ${message}`)
        appendToLogFile(SYSTEM_LOG_FILE, line)
        appendToLogFile(AI_LOG_FILE, line)
    },

    error: (tag, message, err = null) => {
        const errMsg = err ? (err.stack || err.message || String(err)) : ""
        const line = `[${formatTimestamp()}] [ERROR] [${tag}] ${message} ${errMsg}`
        console.error(`\x1b[36m[${formatTimestamp()}]\x1b[0m \x1b[31m[ERROR]\x1b[0m \x1b[33m[${tag}]\x1b[0m ${message}`, errMsg)
        appendToLogFile(SYSTEM_LOG_FILE, line)
        appendToLogFile(AI_LOG_FILE, line)
    }
}

export default logger
