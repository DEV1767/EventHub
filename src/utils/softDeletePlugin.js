import mongoose from "mongoose"

const QUERY_HOOK_METHODS = [
    "find",
    "findOne",
    "findOneAndUpdate",
    "countDocuments",
    "distinct",
    "updateOne",
    "updateMany"
]

export const softDeletePlugin = (schema) => {
    if (schema._softDeletePluginApplied) return
    schema._softDeletePluginApplied = true

    schema.add({
        isDeleted: {
            type: Boolean,
            default: false,
            index: true
        },
        deletedAt: {
            type: Date,
            default: null
        },
        deletedBy: {
            type: mongoose.Schema.Types.ObjectId,
            default: null
        },
        deleteReason: {
            type: String,
            trim: true,
            default: ""
        },
        purgeAt: {
            type: Date,
            default: null
        }
    })

    schema.index(
        { purgeAt: 1 },
        {
            expireAfterSeconds: 0,
            partialFilterExpression: { purgeAt: { $type: "date" } }
        }
    )

    for (const method of QUERY_HOOK_METHODS) {
        schema.pre(method, function () {
            const opts = typeof this.getOptions === "function" ? this.getOptions() : this.options
            if (!opts?.withDeleted) {
                this.where({ isDeleted: { $ne: true } })
            }
        })
    }

    schema.pre("aggregate", function () {
        const opts = this.options || {}
        if (!opts.withDeleted) {
            const pipeline = this.pipeline()
            if (pipeline.length > 0 && pipeline[0]?.$geoNear) {
                pipeline.splice(1, 0, { $match: { isDeleted: { $ne: true } } })
            } else {
                pipeline.unshift({ $match: { isDeleted: { $ne: true } } })
            }
        }
    })
}

export default softDeletePlugin
