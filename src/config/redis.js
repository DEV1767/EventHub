import { createClient } from "redis"

const redisClient = createClient({
    url: process.env.REDIS_URL,
    socket: {
        reconnectStrategy: (retries) => {
            return Math.min(retries * 100, 3000)
        }
    }
})

redisClient.on("error", (err) => {
    console.error("Redis client error:", err?.message || err?.code || String(err))
})

redisClient.on("connect", () => {
    console.log("Redis connected")
})

redisClient.on("ready", () => {
    console.log("Redis is ready to use")
})

export const ConnectRedis = async () => {
    if (!redisClient.isOpen) {
        await redisClient.connect()
    }
    return redisClient
}

export default redisClient
