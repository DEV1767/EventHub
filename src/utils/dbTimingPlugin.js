import mongoose from "mongoose"
import { getRequestContext, recordTiming } from "./requestContext.js"

const QUERY_OPS = [
    "find",
    "findOne",
    "findOneAndUpdate",
    "findOneAndDelete",
    "findOneAndReplace",
    "countDocuments",
    "estimatedDocumentCount",
    "updateOne",
    "updateMany",
    "deleteOne",
    "deleteMany",
    "distinct",
    "replaceOne"
]

const isMainDbContext = (target) => {
    if (!target) return false
    const db = target.model?.db || target.constructor?.db
    return !db || db === mongoose.connection
}

const finalizeTiming = (target) => {
    if (!target || target._timingRecorded || typeof target._timingStart !== "number") {
        return
    }
    target._timingRecorded = true
    const elapsed = performance.now() - target._timingStart
    recordTiming("db", elapsed)
}

export const dbTimingPlugin = (schema) => {
    if (schema._dbTimingPluginApplied) return
    schema._dbTimingPluginApplied = true

    for (const op of QUERY_OPS) {
        schema.pre(op, function () {
            if (!getRequestContext() || !isMainDbContext(this)) return
            this._timingStart = performance.now()
            this._timingRecorded = false
        })

        schema.post(op, function () {
            finalizeTiming(this)
        })

        schema.post(op, function (error, _res, next) {
            finalizeTiming(this)
            next(error)
        })
    }

    schema.pre("aggregate", function () {
        if (!getRequestContext() || !isMainDbContext(this)) return
        this._timingStart = performance.now()
        this._timingRecorded = false
    })

    schema.post("aggregate", function () {
        finalizeTiming(this)
    })

    schema.post("aggregate", function (error, _res, next) {
        finalizeTiming(this)
        next(error)
    })

    schema.pre("save", function () {
        if (!getRequestContext() || !isMainDbContext(this)) return
        this._timingStart = performance.now()
        this._timingRecorded = false
    })

    schema.post("save", function () {
        finalizeTiming(this)
    })

    schema.post("save", function (error, _doc, next) {
        finalizeTiming(this)
        next(error)
    })

    schema.pre("insertMany", function () {
        if (!getRequestContext() || !isMainDbContext(this)) return
        this._timingStart = performance.now()
        this._timingRecorded = false
    })

    schema.post("insertMany", function () {
        finalizeTiming(this)
    })

    schema.post("insertMany", function (error, _docs, next) {
        finalizeTiming(this)
        next(error)
    })
}

export default dbTimingPlugin
