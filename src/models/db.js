import mongoose from "mongoose"
import dbTimingPlugin from "../utils/dbTimingPlugin.js"

// Register mainDb query/save/aggregate timing plugin before models compile
mongoose.plugin(dbTimingPlugin)

let cached = global.mongoose || { conn: null, promise: null }

export const connect_db = async () => {
    const MONGO_URL = process.env.MONGODB_URI || process.env.MONGO_URL

    if (!MONGO_URL) throw new Error("MONGODB_URI / MONGO_URL is missing")

    if (cached.conn) return cached.conn
    if (!cached.promise) {
        cached.promise = mongoose.connect(MONGO_URL, {
            serverSelectionTimeoutMS: 10000,
            bufferCommands: false
        })
    }

    try {
        cached.conn = await cached.promise
    } catch (error) {
        cached.promise = null
        throw error
    }
    global.mongoose = cached
    console.log(" Database connected!")
    return cached.conn
}