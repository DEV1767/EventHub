import "dotenv/config"
import fs from "fs"
import dotenv from "dotenv"
if (fs.existsSync("/etc/secrets/.env")) {
    dotenv.config({ path: "/etc/secrets/.env" })
}
import { qstashClient } from "../src/config/qstash.js"

async function main() {
    const appUrl = (process.env.APP_URL || "").trim().replace(/\/$/, "")
    if (!appUrl) {
        throw new Error("APP_URL is required (e.g. https://your-backend.vercel.app)")
    }
    if (!process.env.QSTASH_TOKEN) {
        throw new Error("QSTASH_TOKEN is required")
    }

    const minutes = Math.max(1, Math.min(59, parseInt(process.env.LOG_FLUSH_MINUTES || "5", 10) || 5))
    const cron = `*/${minutes} * * * *`
    const destination = `${appUrl}/api/v1/webhooks/log-flush`

    const schedule = await qstashClient.schedules.create({
        destination,
        cron,
        method: "POST",
        retries: 1
    })

    console.log("QStash log flush schedule registered:")
    console.log({
        scheduleId: schedule.scheduleId,
        destination,
        cron
    })
}

main().catch((err) => {
    console.error("Failed to create QStash flush schedule:", err.message)
    process.exit(1)
})
