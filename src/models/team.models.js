import mongoose from "mongoose"
import softDeletePlugin from "../utils/softDeletePlugin.js"

const TeammemberSchema=new mongoose.Schema({
    userId:{
        type:mongoose.Schema.Types.ObjectId,
        ref:"User"
    },
    name:{
        type:String,
        required:true,
        trim:true
    },
    email:{
        type:String,
        required:true,
        lowercase:true,
        trim:true
    },
    phonenumber:{
        type:String,
        trim:true
    },
    collegeId:{
        type:String,
        trim:true,
        uppercase:true
    },
    department:{
        type:String,
        trim:true,
        uppercase:true
    }
},{_id:false})

const TeamSchema=new mongoose.Schema({
    eventId:{
        type:mongoose.Schema.Types.ObjectId,
        ref:"Event",
        required:true,
        index:true
    },
    teamName:{
       type:String,
       required:true,
       trim:true,
    },
    domainTrack: {
        type: String,
        trim: true,
        default: ""
    },
    projectConcept: {
        type: String,
        trim: true,
        default: ""
    },
    leaderId:{
     type:mongoose.Schema.Types.ObjectId,
     ref:"User",
     required:true
    },
    leaderIdCard: {
        url: {
            type: String,
            default: ""
        },
        public_id: {
            type: String,
            default: ""
        }
    },
    collegename:{
        type:String,
        required:true,
        lowercase:true,
        trim:true
    },
    members:[TeammemberSchema],
    paymentMethod: {
        type: String,
        enum: ["free", "razorpay", "manual_upi"],
        default: "free"
    },
    amountPaid: {
        type: Number,
        default: 0,
        min: 0
    },
    transactionId: {
        type: String,
        trim: true,
        set: (v) => (v && v.trim() ? v.trim() : undefined),
        validate: {
            validator: function (v) {
                if (!v) return true;
                if (this.paymentMethod === "manual_upi") {
                    return /^\d{12}$/.test(v);
                }
                return true;
            },
            message: "Manual UPI transaction reference must be a 12-digit number"
        }
    },
    paymentScreenshot: {
        url: {
            type: String,
            default: ""
        },
        public_id: {
            type: String,
            default: ""
        }
    },
    paymentStatus: {
        type: String,
        enum: ["not_required", "pending", "verified", "rejected"],
        default: "not_required"
    },
    detailsUnlocked: {
        type: Boolean,
        default: true
    },
    platformFeeCharged: {
        type: Number,
        default: 0,
        min: 0
    },
    verifiedBy: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "User"
    },
    verifiedAt: {
        type: Date
    },
    rejectionReason: {
        type: String,
        trim: true,
        default: ""
    },
    registrationStatus: {
        type: String,
        enum: ["pending", "confirmed", "cancelled"],
        default: "confirmed"
    },
    registrationNumber: {
        type: String,
        trim: true
    },
    qrCode: {
        type: String,
        default: ""
    },
    hallPassResendCount: {
        type: Number,
        default: 0
    },
    hallPassLastResentAt: {
        type: Date
    },
    checkedIn: {
        type: Boolean,
        default: false
    },
    checkedInAt: {
        type: Date
    },
    checkedInBy: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "User"
    },
    mealClaims: [{
        slotId: {
            type: String,
            required: true,
            trim: true
        },
        slotName: {
            type: String,
            default: ""
        },
        memberKey: {
            type: String,
            trim: true,
            lowercase: true,
            default: ""
        },
        memberName: {
            type: String,
            trim: true,
            default: ""
        },
        claimedAt: {
            type: Date,
            default: Date.now
        },
        claimedBy: {
            type: mongoose.Schema.Types.ObjectId,
            ref: "User"
        }
    }],
    submissionDocument: {
        url: {
            type: String,
            default: ""
        },
        public_id: {
            type: String,
            default: ""
        },
        originalName: {
            type: String,
            default: ""
        },
        submittedAt: {
            type: Date
        }
    },
    submissionDriveUrl: {
        type: String,
        trim: true,
        default: ""
    },
    customAnswers: [{
        questionId: {
            type: String,
            trim: true
        },
        questionLabel: {
            type: String,
            trim: true
        },
        answer: {
            type: mongoose.Schema.Types.Mixed
        }
    }],
    submissionStatus: {
        type: String,
        enum: ["not_required", "awaiting_payment", "awaiting_submission", "pending", "shortlisted", "rejected"],
        default: "not_required"
    },
    submissionReview: {
        feedback: {
            type: String,
            default: ""
        },
        reviewedBy: {
            type: mongoose.Schema.Types.ObjectId,
            ref: "User"
        },
        reviewedAt: {
            type: Date
        },
        emailSentAt: {
            type: Date
        },
        emailSentBy: {
            type: mongoose.Schema.Types.ObjectId,
            ref: "User"
        },
        emailSentCount: {
            type: Number,
            default: 0
        }
    },
    finalPayment: {
        amount: {
            type: Number,
            default: 0
        },
        transactionId: {
            type: String,
            trim: true
        },
        paymentScreenshot: {
            url: {
                type: String,
                default: ""
            },
            public_id: {
                type: String,
                default: ""
            }
        },
        status: {
            type: String,
            enum: ["not_required", "pending", "verified", "rejected"],
            default: "not_required"
        },
        verifiedBy: {
            type: mongoose.Schema.Types.ObjectId,
            ref: "User"
        },
        verifiedAt: {
            type: Date
        }
    },
    winnerBankDetails: {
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
},{ timestamps: true })

TeamSchema.plugin(softDeletePlugin)

TeamSchema.index({ eventId: 1, teamName: 1 }, { unique: true })
TeamSchema.index({ eventId: 1, leaderId: 1 }, { unique: true })
TeamSchema.index({ transactionId: 1 }, { unique: true, sparse: true })
TeamSchema.index(
    { "finalPayment.transactionId": 1 },
    {
        unique: true,
        partialFilterExpression: {
            "finalPayment.transactionId": { $type: "string", $gt: "" }
        }
    }
)
TeamSchema.index({ eventId: 1, registrationStatus: 1 })
TeamSchema.index({ collegename: 1, paymentStatus: 1 })
TeamSchema.index({ leaderId: 1, createdAt: -1 })
TeamSchema.index({ "members.userId": 1 })
TeamSchema.index({ "members.email": 1 })
export default mongoose.model("Team", TeamSchema)