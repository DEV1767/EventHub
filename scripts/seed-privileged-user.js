import "dotenv/config"
import mongoose from "mongoose"
import { connect_db } from "../src/models/db.js"
import User from "../src/models/user.models.js"
import { CreateStaffUserSchema } from "../src/validators/joi.validators.js"

function parseArgs(argv) {
    const out = {}
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i]
        if (arg.startsWith("--") && i + 1 < argv.length) {
            out[arg.slice(2)] = argv[++i]
        }
    }
    return out
}

async function main() {
    const args = parseArgs(process.argv.slice(2))
    const payload = {
        name: args.name || process.env.SEED_USER_NAME,
        email: args.email || process.env.SEED_USER_EMAIL,
        phonenumber: args.phone || process.env.SEED_USER_PHONE,
        collegename: args.college || process.env.SEED_USER_COLLEGE,
        password: args.password || process.env.SEED_USER_PASSWORD,
        role: args.role || process.env.SEED_USER_ROLE,
        department: args.department || process.env.SEED_USER_DEPARTMENT || ""
    }

    const { error, value } = CreateStaffUserSchema.validate(payload)
    if (error) {
        console.error("Validation error:", error.details[0].message)
        console.error(
            "Usage: node scripts/seed-privileged-user.js --name \"Admin\" --email admin@college.edu --phone 9876543210 --college jnnce --role admin --password \"<strong-password>\""
        )
        process.exit(1)
    }

    await connect_db()

    const existing = await User.findOne({
        $or: [{ email: value.email }, { phonenumber: value.phonenumber }]
    })
    if (existing) {
        console.error(`User already exists with email (${existing.email}) or phone (${existing.phonenumber}).`)
        await mongoose.disconnect()
        process.exit(1)
    }

    const created = await User.create({
        name: value.name,
        email: value.email,
        phonenumber: value.phonenumber,
        collegename: value.collegename,
        password: value.password,
        role: value.role,
        department: value.department || "",
        isVerified: true,
        accountStatus: "active"
    })

    console.log(`Seeded ${created.role} account successfully: ${created.email} (id: ${created._id})`)
    await mongoose.disconnect()
}

main().catch(async (err) => {
    console.error("Seed script failed:", err.message)
    try { await mongoose.disconnect() } catch {}
    process.exit(1)
})
