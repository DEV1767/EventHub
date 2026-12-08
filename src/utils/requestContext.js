import { AsyncLocalStorage } from "async_hooks"

const requestContextStorage = new AsyncLocalStorage()

export const createInitialTimings = () => ({
    db: 0,
    razorpay: 0,
    cloudinary: 0,
    gemini: 0,
    qstash: 0
})

export const runWithRequestContext = (context, fn) => {
    return requestContextStorage.run(context, fn)
}

export const getRequestContext = () => {
    return requestContextStorage.getStore() || null
}

export const getRequestId = () => {
    return requestContextStorage.getStore()?.requestId || null
}

export const getTimings = () => {
    return requestContextStorage.getStore()?.timings || createInitialTimings()
}

export const setContextEventId = (eventId) => {
    const store = requestContextStorage.getStore()
    if (store && eventId) {
        store.eventId = String(eventId)
    }
}

export const recordTiming = (name, durationMs) => {
    const store = requestContextStorage.getStore()
    if (!store || !store.timings) return
    if (typeof durationMs !== "number" || !Number.isFinite(durationMs) || durationMs < 0) return

    if (Object.prototype.hasOwnProperty.call(store.timings, name)) {
        store.timings[name] = Number((store.timings[name] + durationMs).toFixed(2))
    }
}

export const timed = async (name, fn) => {
    const store = requestContextStorage.getStore()
    if (!store) {
        return await fn()
    }
    const start = performance.now()
    try {
        return await fn()
    } finally {
        const elapsed = performance.now() - start
        recordTiming(name, elapsed)
    }
}

export default {
    runWithRequestContext,
    getRequestContext,
    getRequestId,
    getTimings,
    setContextEventId,
    recordTiming,
    timed,
    createInitialTimings
}
