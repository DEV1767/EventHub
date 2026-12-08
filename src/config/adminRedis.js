import { createClient } from "redis"
import redisClient, { ConnectRedis } from "./redis.js"

const rawAdminUrl = (process.env.ADMIN_REDIS_URL || "").trim()
const rawMainUrl = (process.env.REDIS_URL || "").trim()
const useDedicatedAdminRedis = Boolean(rawAdminUrl && rawAdminUrl !== rawMainUrl)

let adminRedisClient = redisClient

if (useDedicatedAdminRedis) {
    adminRedisClient = createClient({
        url: rawAdminUrl,
        socket: {
            reconnectStrategy: (retries) => Math.min(retries * 100, 3000)
        }
    })

    adminRedisClient.on("error", (err) => {
        console.error("Admin Redis client error:", err?.message || err?.code || String(err))
    })

    adminRedisClient.on("ready", () => {
        console.log("Admin Redis is ready to use")
    })
}

export const ConnectAdminRedis = async () => {
    if (!useDedicatedAdminRedis) {
        return await ConnectRedis()
    }
    if (!adminRedisClient.isOpen) {
        await adminRedisClient.connect()
    }
    return adminRedisClient
}

export const isDedicatedAdminRedisEnabled = () => useDedicatedAdminRedis

export { adminRedisClient }
export default adminRedisClient
