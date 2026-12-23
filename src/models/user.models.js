
import mongoose from "mongoose"
import bcrypt from "bcrypt"
import jwt from "jsonwebtoken"
import crypto from "crypto"
import softDeletePlugin from "../utils/softDeletePlugin.js"

const Userschema = new mongoose.Schema({

    name: {
        type: String,
        required: true,
        trim: true
    },

    email: {
        type: String,
        unique: true,
        required: true,
        lowercase: true,
        trim: true
    },

    collegename: {
        type: String,
        required: true,
        trim: true
    },

    phonenumber: {
        type: String,
        unique: true,
        required: true,
        trim: true
    },

    password: {
        type: String,
        required: true,
        select: false
    },

    role: {
        type: String,
        enum: ["student", "organiser", "admin"],
        default: "student",
        required: true
    },

    department: {
        type: String,
        trim: true
    },
    employeeId: {
        type: String,
        trim: true,
        default: ""
    },
    profilePicture: {
        url: {
            type: String,
            default: ""
        },
        public_id: {
            type: String,
            default: ""
        }
    },
    idCard: {
        url: {
            type: String,
            default: ""
        },
        public_id: {
            type: String,
            default: ""
        }
    },
    bankDetails: {

        accountHolderName: {
            type: String,
            trim: true,
            select: false
        },

        accountNumber: {
            type: String,
            select: false
        },

        ifscCode: {
            type: String,
            uppercase: true,
            trim: true,
            select: false
        },

        bankName: {
            type: String,
            trim: true,
            select: false
        },

        branchName: {
            type: String,
            trim: true,
            select: false
        },

        accountType: {
            type: String,
            enum: ["savings", "current"],
            select: false
        },

        upiId: {
            type: String,
            lowercase: true,
            trim: true,
            select: false
        },

        isVerified: {
            type: Boolean,
            default: false
        }

    },
    savedPayoutBank: {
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
    savedPayoutUpiId: {
        type: String,
        trim: true,
        default: ""
    },
    readNoticeIds: {
        type: [String],
        default: []
    },
    dismissedNoticeIds: {
        type: [String],
        default: []
    },
    isVerified: {
        type: Boolean,
        default: false
    },
    walletBalance: {
        type: Number,
        default: 0,
        min: 0
    },
    subscription: {
        plan: {
            type: String,
            enum: ["pay_as_you_go", "free_forever", "pro_monthly", "campus_annual"],
            default: "pay_as_you_go"
        },
        isFreeOverride: {
            type: Boolean,
            default: false
        },
        customFreeTeamLimit: {
            type: Number,
            default: null,
            min: 0
        },
        validUntil: {
            type: Date,
            default: null
        },
        grantedByAdmin: {
            type: Boolean,
            default: false
        },
        notes: {
            type: String,
            trim: true,
            default: ""
        }
    },
    lastNameUpdateAt: {
        type: Date
    },
    lastProfilePictureUpdateAt: {
        type: Date
    },
    passwordChangeTimestamps: {
        type: [Date],
        default: []
    },
    accountStatus: {
        type: String,
        enum: ["active", "inactive", "suspended"],
        default: "active"
    },
    status: {
        type: String,
        enum: ["active", "suspended", "restricted"],
        default: "active",
        index: true
    },
    statusReason: {
        type: String,
        trim: true,
        default: ""
    },
    statusUntil: {
        type: Date,
        default: null
    },
    statusChangedBy: {
        type: mongoose.Schema.Types.ObjectId,
        default: null
    },
    statusSource: {
        type: String,
        enum: ["admin", "auto", null],
        default: null
    },
    statusChangedAt: {
        type: Date,
        default: null
    },
    statusRef: {
        type: String,
        trim: true,
        default: "",
        index: true
    },
    needsReview: {
        type: Boolean,
        default: false,
        index: true
    },
    reviewedAt: {
        type: Date,
        default: null
    },
    reviewedBy: {
        type: mongoose.Schema.Types.ObjectId,
        default: null
    },
    tokensValidAfter: {
        type: Date,
        default: null
    },
    refreshToken: {
        type: String,
        select: false
    },

    resetPasswordToken: {
        type: String,
        select: false
    },

    resetPasswordExpiry: {
        type: Date,
        select: false
    }

}, { timestamps: true })



Userschema.pre("save", async function () {

    if (!this.isModified("password")) return

    this.password = await bcrypt.hash(this.password, 10)

})



Userschema.methods.isPasswordCorrect = async function (password) {

    return await bcrypt.compare(password, this.password)

}



Userschema.methods.generateAccessToken = function () {

    return jwt.sign(
        {
            _id: this._id,
            email: this.email,
            role: this.role,
            typ: "access",
            iatMs: Date.now()
        },
        process.env.ACCESS_TOKEN_SECRET,
        { expiresIn: process.env.ACCESS_TOKEN_EXPIRY || "1h", algorithm: "HS256" }
    )

}



Userschema.methods.generateRefreshToken = function () {

    return jwt.sign(
        {
            _id: this._id,
            email: this.email,
            typ: "refresh",
            iatMs: Date.now()
        },
        process.env.REFRESH_TOKEN_SECRET,
        { expiresIn: process.env.REFRESH_TOKEN_EXPIRY || "7d", algorithm: "HS256" }
    )

}



Userschema.methods.generateTemporaryToken = function () {

    const unHashedToken = crypto.randomBytes(20).toString("hex")

    const hashedToken = crypto
        .createHash("sha256")
        .update(unHashedToken)
        .digest("hex")

    this.resetPasswordToken = hashedToken

    this.resetPasswordExpiry = new Date(Date.now() + (20 * 60 * 1000))

    return unHashedToken

}


Userschema.plugin(softDeletePlugin)

export default mongoose.model("User", Userschema)