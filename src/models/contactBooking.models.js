import mongoose from "mongoose"

const ContactBookingSchema = new mongoose.Schema(
    {
        requestType: {
            type: String,
            enum: ["contact", "book_call", "custom_event"],
            default: "contact",
            index: true
        },
        name: {
            type: String,
            required: true,
            trim: true,
            maxlength: 120
        },
        email: {
            type: String,
            required: true,
            lowercase: true,
            trim: true,
            maxlength: 160
        },
        phone: {
            type: String,
            trim: true,
            maxlength: 30,
            default: ""
        },
        collegeName: {
            type: String,
            trim: true,
            maxlength: 200,
            default: ""
        },
        preferredDate: {
            type: String,
            trim: true,
            maxlength: 30,
            default: ""
        },
        timeSlot: {
            type: String,
            trim: true,
            maxlength: 60,
            default: ""
        },
        topic: {
            type: String,
            trim: true,
            maxlength: 160,
            default: ""
        },
        expectedTeams: {
            type: String,
            trim: true,
            maxlength: 60,
            default: ""
        },
        message: {
            type: String,
            trim: true,
            maxlength: 2000,
            default: ""
        },
        sourcePage: {
            type: String,
            trim: true,
            maxlength: 60,
            default: "website"
        },
        status: {
            type: String,
            enum: ["new", "contacted", "scheduled", "completed", "archived"],
            default: "new",
            index: true
        },
        adminNotes: {
            type: String,
            trim: true,
            maxlength: 1000,
            default: ""
        }
    },
    { timestamps: true }
)

ContactBookingSchema.index({ createdAt: -1 })

export default mongoose.model("ContactBooking", ContactBookingSchema)
