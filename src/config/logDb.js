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
        const conn = mongoose.createConnection(LOG_MONGODB_URI, {
            serverSelectionTimeoutMS: 10000,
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
        const conn = mongoose.createConnection(LOG_MONGODB_URI, {
            serverSelectionTimeoutMS: 10000,
            bufferCommands: false
        })
        cachedLog.conn = conn
        cachedLog.promise = conn.asPromise()
        global.logMongoose = cachedLog
    }
    return cachedLog.conn
}

export default connectLogDb
