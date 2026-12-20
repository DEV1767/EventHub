
import mongoose from "mongoose"
import softDeletePlugin from "../utils/softDeletePlugin.js"

const CoordinatorSchema = new mongoose.Schema({
    userId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "User",
        required: true
    },

    organiserId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "User",
        required: true
    },
    eventId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Event",
        required: true
    },
    collegename: {
        type: String,
        lowercase: true,
        trim: true
    },
    roleTrack: {
        type: String,
        trim: true,
        default: "Event Coordinator"
    },
    canReviewSubmissions: {
        type: Boolean,
        default: false
    },
    invitationCode: {
        type: String,
        select: false
    },

    invitationExpiry: {
        type: Date
    },
    attempts: {
        type: Number,
        default: 0
    },
    invitationStatus: {
        type: String,
        enum: ["pending", "accepted", "rejected", "revoked"],
        default: "pending"
    },

    acceptedAt: Date

}, { timestamps: true })


CoordinatorSchema.plugin(softDeletePlugin)

CoordinatorSchema.index(
    { userId: 1, eventId: 1 },
    { unique: true }
)
CoordinatorSchema.index({ userId: 1, invitationStatus: 1 })
CoordinatorSchema.index({ eventId: 1, invitationStatus: 1 })


export default mongoose.model("Coordinator", CoordinatorSchema)
