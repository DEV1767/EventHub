import "dotenv/config"
import { qstashClient } from "../src/config/qstash.js"

const FLUSH_PATH_SUFFIX = "/api/v1/webhooks/log-flush"

const run = async () => {
    if (!process.env.QSTASH_TOKEN) {
        console.error("QSTASH_TOKEN is not set in environment.")
        process.exit(1)
    }

    const schedules = await qstashClient.schedules.list()
    const matching = schedules.filter((schedule) =>
        String(schedule.destination || "").endsWith(FLUSH_PATH_SUFFIX)
    )

    if (matching.length === 0) {
        console.log("No active QStash log-flush schedules found.")
        return
    }

    for (const schedule of matching) {
        await qstashClient.schedules.delete(schedule.scheduleId)
        console.log(`Deleted QStash schedule ${schedule.scheduleId} (${schedule.cron} -> ${schedule.destination})`)
    }
}

run().catch((err) => {
    console.error("Failed to remove QStash log-flush schedule:", err.message)
    process.exit(1)
})
