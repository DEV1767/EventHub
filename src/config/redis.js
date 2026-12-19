import { createClient } from "redis"

const redisClient = createClient({
    url: process.env.REDIS_URL,
    socket: {
        connectTimeout: 5000,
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

let connectPromise = null

export const ConnectRedis = async () => {
    if (redisClient.isOpen) {
        return redisClient
    }
    if (!connectPromise) {
        connectPromise = redisClient.connect().finally(() => {
            connectPromise = null
        })
    }
    await connectPromise
    return redisClient
}

export default redisClient
