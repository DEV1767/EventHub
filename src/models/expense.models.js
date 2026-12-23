
import mongoose from "mongoose"
import softDeletePlugin from "../utils/softDeletePlugin.js"

const ExpenseSchema = new mongoose.Schema({

    eventId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Event",
        required: true,
        index: true
    },
    coordinatorId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "User",
        required: true
    },
    organiserId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "User",
        required: true
    },
    collegename: {
        type: String,
        required: true,
        lowercase: true,
        trim: true
    },
    title: {
        type: String,
        required: true,
        trim: true
    },
    assignedApproverRole: {
        type: String,
        enum: ["organiser"],
        default: "organiser",
        required: true
    },
    category: {
        type: String,
        enum: ["Food", "Refreshments", "Printing", "Decoration", "Marketing", "Logistics", "Equipment", "Hardware", "Transportation", "Prizes", "Miscellaneous", "Other"],
        default: "Other",
        required: true
    },
    otherCategoryDetails: {
        type: String,
        trim: true,
        default: ""
    },
    categoryId: {
        type: mongoose.Schema.Types.ObjectId
    },
    bill: {

        url: {
            type: String,
            default: ""
        },

        public_id: {
            type: String,
            default: ""
        },

        fileType: {
            type: String,
            enum: ["image", "pdf"]
        }

    },
    requestStage: {
        type: String,
        enum: ["pre_approval", "claim_submitted"],
        default: "claim_submitted",
        index: true
    },
    preApprovalStatus: {
        type: String,
        enum: ["pending", "approved", "rejected"],
        default: "approved"
    },
    preApprovalNote: {
        type: String,
        trim: true,
        default: ""
    },
    preApprovalRejectionReason: {
        type: String,
        trim: true,
        default: ""
    },
    preApprovedBy: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "User"
    },
    preApprovedAt: Date,
    invoiceDetails: {

        vendorName: {
            type: String,
            trim: true
        },

        invoiceNumber: {
            type: String,
            trim: true
        },

        invoiceDate: Date,

        items: [{

            name: String,

            quantity: Number,

            price: Number,

            amount: Number

        }],

        subtotal: Number,

        gst: Number,

        totalAmount: Number,

        currency: {
            type: String,
            default: "INR"
        }

    },
    requestedAmount: {
        type: Number,
        required: true,
        min: 0
    },

    approvedAmount: {
        type: Number,
        min: 0
    },

    aiProcessingStatus: {
        type: String,
        enum: ["pending", "processing", "completed", "failed"],
        default: "pending"
    },
    aiConfidence: {
        type: Number,
        min: 0,
        max: 1
    },
    billAnalysis: {
        correctnessScore: {
            type: Number,
            min: 0,
            max: 100
        },
        rawScore: {
            type: Number,
            min: 0,
            max: 100
        },
        penaltyPoints: {
            type: Number,
            default: 0
        },
        confidenceLevel: {
            type: String,
            enum: ["HIGH", "MEDIUM", "LOW", "UNREADABLE"]
        },
        summary: {
            type: String,
            trim: true,
            default: ""
        },
        hasWarnings: {
            type: Boolean,
            default: false
        },
        checks: [{
            key: String,
            label: String,
            points: Number,
            maxPoints: Number,
            status: String,
            detail: String
        }],
        penalties: [{
            label: String,
            points: Number
        }],
        duplicateCheck: {
            potentialDuplicate: {
                type: Boolean,
                default: false
            },
            matchPercentage: {
                type: Number,
                default: 0
            },
            sharedBillId: {
                type: String,
                default: null
            },
            matchedExpenseId: {
                type: String,
                default: null
            },
            reason: {
                type: String,
                default: ""
            }
        },
        amountCheck: {
            requestedAmount: Number,
            extractedAmount: Number,
            discrepancy: Number,
            matches: Boolean
        },
        gstin: {
            type: String,
            default: null
        },
        phone: {
            type: String,
            default: null
        },
        sourceType: {
            type: String,
            default: ""
        },
        ocrTimeSeconds: {
            type: Number,
            default: 0
        },
        extractedText: {
            type: String,
            default: ""
        }
    },
    approvalStatus: {
        type: String,
        enum: ["pending", "approved", "rejected"],
        default: "pending"
    },

    rejectionReason: {
        type: String,
        trim: true
    },

    approvedBy: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "User"
    },

    approvedAt: Date,
    paymentStatus: {
        type: String,
        enum: ["not_paid", "processing", "paid"],
        default: "not_paid"
    },

    paidAt: Date,

    coordinatorUpiId: {
        type: String,
        trim: true
    },

    coordinatorBankDetails: {
        accountHolderName: {
            type: String,
            trim: true,
            default: ""
        },
        accountNumber: {
            type: String,
            select: false,
            default: ""
        },
        accountNumberLast4: {
            type: String,
            trim: true,
            default: ""
        },
        ifscCode: {
            type: String,
            uppercase: true,
            trim: true,
            default: ""
        },
        bankName: {
            type: String,
            trim: true,
            default: ""
        }
    },

    settlementTransactionId: {
        type: String,
        trim: true
    },

    adminOverride: {
        adminId: {
            type: mongoose.Schema.Types.ObjectId,
            default: null
        },
        at: {
            type: Date,
            default: null
        },
        reason: {
            type: String,
            trim: true,
            default: ""
        }
    }

}, { timestamps: true })

ExpenseSchema.plugin(softDeletePlugin)

ExpenseSchema.index({ eventId: 1, approvalStatus: 1 })
ExpenseSchema.index({ collegename: 1, assignedApproverRole: 1, approvalStatus: 1 })
ExpenseSchema.index({ settlementTransactionId: 1 }, { unique: true, sparse: true })

export default mongoose.model("Expense", ExpenseSchema)
