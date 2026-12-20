import redisClient, { ConnectRedis } from "../config/redis.js"

const ensureConnection = async () => {
    if (!redisClient.isOpen) {
        await ConnectRedis()
    }
}

export const setCache = async (key, value, ttlInSeconds = null) => {
    try {
        await ensureConnection()
        const stringValue = typeof value === "object" ? JSON.stringify(value) : String(value)
        if (ttlInSeconds) {
            return await redisClient.set(key, stringValue, { EX: ttlInSeconds })
        }
        return await redisClient.set(key, stringValue)
    } catch (error) {
        console.error(`Redis setCache failed for key [${key}]:`, error.message)
        return null
    }
}

export const getCache = async (key) => {
    try {
        await ensureConnection()
        const data = await redisClient.get(key)
        if (!data) return null
        try {
            return JSON.parse(data)
        } catch {
            return data
        }
    } catch (error) {
        console.error(`Redis getCache failed for key [${key}]:`, error.message)
        return null
    }
}

export const deleteCache = async (key) => {
    try {
        await ensureConnection()
        return await redisClient.del(key)
    } catch (error) {
        console.error(`Redis deleteCache failed for key [${key}]:`, error.message)
        return null
    }
}

export const deleteCachePattern = async (pattern) => {
    try {
        await ensureConnection()
        let deletedTotal = 0
        let batch = []
        for await (const key of redisClient.scanIterator({ MATCH: pattern, COUNT: 100 })) {
            batch.push(key)
            if (batch.length >= 100) {
                deletedTotal += await redisClient.del(batch)
                batch = []
            }
        }
        if (batch.length > 0) {
            deletedTotal += await redisClient.del(batch)
        }
        return deletedTotal
    } catch (error) {
        console.error(`Redis deleteCachePattern failed for pattern [${pattern}]:`, error.message)
        return null
    }
}

export const checkCacheExists = async (key) => {
    try {
        await ensureConnection()
        const exists = await redisClient.exists(key)
        return exists === 1
    } catch (error) {
        console.error(`Redis checkCacheExists failed for key [${key}]:`, error.message)
        return false
    }
}

export const incrCache = async (key, ttlInSeconds = null) => {
    try {
        await ensureConnection()
        const count = await redisClient.incr(key)
        if (count === 1 && ttlInSeconds) {
            await redisClient.expire(key, ttlInSeconds)
        }
        return count
    } catch (error) {
        console.error(`Redis incrCache failed for key [${key}]:`, error.message)
        return null
    }
}

export const setCacheNx = async (key, value, ttlInSeconds = null) => {
    try {
        await ensureConnection()
        const stringValue = typeof value === "object" ? JSON.stringify(value) : String(value)
        const opts = { NX: true }
        if (ttlInSeconds) opts.EX = ttlInSeconds
        const result = await redisClient.set(key, stringValue, opts)
        return result === "OK"
    } catch (error) {
        console.error(`Redis setCacheNx failed for key [${key}]:`, error.message)
        return false
    }
}

export default {
    setCache,
    getCache,
    deleteCache,
    checkCacheExists
}
