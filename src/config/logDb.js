import mongoose from "mongoose"

let cachedLog = global.logMongoose || { conn: null, promise: null }

export const connectLogDb = async () => {
    const LOG_MONGODB_URI = process.env.LOG_MONGODB_URI

    if (!LOG_MONGODB_URI) {
        throw new Error("LOG_MONGODB_URI is missing")
    }

    if (cachedLog.conn && cachedLog.conn.readyState === 1) {
        return cachedLog.conn
    }

    if (!cachedLog.promise) {
        const maxPool = Math.max(3, Number(process.env.LOG_MONGO_MAX_POOL_SIZE) || 8)
        const conn = mongoose.createConnection(LOG_MONGODB_URI, {
            serverSelectionTimeoutMS: 10000,
            maxPoolSize: maxPool,
            bufferCommands: false
        })
        cachedLog.promise = conn.asPromise()
    }

    try {
        cachedLog.conn = await cachedLog.promise
    } catch (error) {
        cachedLog.promise = null
        throw error
    }

    global.logMongoose = cachedLog
    return cachedLog.conn
}

export const getLogDbConnection = () => {
    if (!cachedLog.conn) {
        const LOG_MONGODB_URI = process.env.LOG_MONGODB_URI
        if (!LOG_MONGODB_URI) {
            throw new Error("LOG_MONGODB_URI is missing")
        }
        const maxPool = Math.max(3, Number(process.env.LOG_MONGO_MAX_POOL_SIZE) || 8)
        const conn = mongoose.createConnection(LOG_MONGODB_URI, {
            serverSelectionTimeoutMS: 10000,
            maxPoolSize: maxPool,
            bufferCommands: false
        })
        cachedLog.conn = conn
        cachedLog.promise = conn.asPromise()
        global.logMongoose = cachedLog
    }
    return cachedLog.conn
}

export default connectLogDb
