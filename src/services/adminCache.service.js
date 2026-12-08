import adminRedisClient, { ConnectAdminRedis } from "../config/adminRedis.js"

const CACHE_INDEX_KEY = "admin:cache:index"
const DEFAULT_ADMIN_CACHE_TTL_SEC = 45

export const getAdminCacheTtlSeconds = () => {
    const parsed = Number(process.env.ADMIN_CACHE_TTL_SECONDS)
    return Number.isFinite(parsed) && parsed >= 5 ? Math.floor(parsed) : DEFAULT_ADMIN_CACHE_TTL_SEC
}

export const getAdminCache = async (key) => {
    try {
        await ConnectAdminRedis()
        if (!adminRedisClient.isOpen) return null
        const raw = await adminRedisClient.get(key)
        if (!raw) return null
        return JSON.parse(raw)
    } catch {
        return null
    }
}

export const setAdminCache = async (key, value, ttlSec = getAdminCacheTtlSeconds()) => {
    try {
        await ConnectAdminRedis()
        if (!adminRedisClient.isOpen) return
        const serialized = JSON.stringify(value)
        await adminRedisClient
            .multi()
            .set(key, serialized, { EX: ttlSec })
            .sAdd(CACHE_INDEX_KEY, key)
            .expire(CACHE_INDEX_KEY, Math.max(ttlSec * 2, 300))
            .exec()
    } catch {
        // Cache failures must never break admin API
    }
}

export const invalidateAdminCacheByPrefix = async (prefix) => {
    try {
        await ConnectAdminRedis()
        if (!adminRedisClient.isOpen) return
        const keys = await adminRedisClient.sMembers(CACHE_INDEX_KEY)
        const matched = (keys || []).filter((k) => k.startsWith(prefix))
        if (matched.length > 0) {
            await adminRedisClient.del(matched)
            await adminRedisClient.sRem(CACHE_INDEX_KEY, matched)
        }
    } catch {
        // ignore
    }
}

export const invalidateAllAdminCaches = async () => {
    try {
        await ConnectAdminRedis()
        if (!adminRedisClient.isOpen) return 0
        const keys = await adminRedisClient.sMembers(CACHE_INDEX_KEY)
        const toDelete = [...(keys || []), CACHE_INDEX_KEY]
        if (toDelete.length > 0) {
            await adminRedisClient.del(toDelete)
        }
        return (keys || []).length
    } catch {
        return 0
    }
}

export default {
    getAdminCacheTtlSeconds,
    getAdminCache,
    setAdminCache,
    invalidateAdminCacheByPrefix,
    invalidateAllAdminCaches
}
