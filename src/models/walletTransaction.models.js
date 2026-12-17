import mongoose from "mongoose"

const WalletTransactionSchema = new mongoose.Schema(
    {
        userId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: "User",
            required: true,
            index: true
        },
        type: {
            type: String,
            enum: ["credit", "debit"],
            required: true
        },
        amount: {
            type: Number,
            required: true,
            min: 0
        },
        balanceAfter: {
            type: Number,
            required: true,
            min: 0
        },
        paymentMethod: {
            type: String,
            enum: ["razorpay", "wallet", "system"],
            default: "wallet"
        },
        eventId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: "Event",
            default: null
        },
        teamId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: "Team",
            default: null
        },
        razorpayOrderId: {
            type: String,
            trim: true,
            default: ""
        },
        razorpayPaymentId: {
            type: String,
            trim: true,
            set: (v) => (v && String(v).trim() ? String(v).trim() : undefined)
        },
        description: {
            type: String,
            trim: true,
            default: ""
        },
        status: {
            type: String,
            enum: ["completed", "pending", "failed"],
            default: "completed"
        }
    },
    { timestamps: true }
)

WalletTransactionSchema.index({ razorpayPaymentId: 1 }, { unique: true, sparse: true })
WalletTransactionSchema.index({ userId: 1, createdAt: -1 })

export default mongoose.model("WalletTransaction", WalletTransactionSchema)
