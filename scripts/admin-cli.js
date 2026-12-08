import "dotenv/config"
import fs from "fs"
import dotenv from "dotenv"
if (fs.existsSync("/etc/secrets/.env")) {
    dotenv.config({ path: "/etc/secrets/.env" })
}
import readline from "readline"
import mongoose from "mongoose"
import { connect_db } from "../src/models/db.js"
import Admin from "../src/models/admin.model.js"

const MIN_PASSWORD_LENGTH = 12

function parseArgs(argv) {
    const command = argv[0]
    const flags = {}
    for (let i = 1; i < argv.length; i++) {
        const arg = argv[i]
        if (arg.startsWith("--") && i + 1 < argv.length) {
            flags[arg.slice(2)] = argv[++i]
        }
    }
    return { command, flags }
}

function promptPassword(promptText) {
    return new Promise((resolve) => {
        const rl = readline.createInterface({
            input: process.stdin,
            output: process.stdout,
            terminal: Boolean(process.stdin.isTTY)
        })

        if (process.stdin.isTTY) {
            const onData = (char) => {
                const str = char.toString("utf8")
                if (str === "\n" || str === "\r" || str === "\u0004") {
                    process.stdin.removeListener("data", onData)
                } else {
                    process.stdout.write("\x1B[2K\x1B[200D" + promptText)
                }
            }
            process.stdin.on("data", onData)
        }

        rl.question(promptText, (answer) => {
            rl.close()
            if (process.stdin.isTTY) {
                process.stdout.write("\n")
            }
            resolve(answer)
        })
    })
}

async function promptValidatedPassword() {
    const pass = await promptPassword(`Enter password (min ${MIN_PASSWORD_LENGTH} chars): `)
    if (!pass || pass.length < MIN_PASSWORD_LENGTH) {
        throw new Error(`Password must be at least ${MIN_PASSWORD_LENGTH} characters long`)
    }
    const confirm = await promptPassword("Confirm password: ")
    if (pass !== confirm) {
        throw new Error("Passwords do not match")
    }
    return pass
}

async function handleCreate(flags) {
    const email = (flags.email || "").trim().toLowerCase()
    const name = (flags.name || "").trim()
    const otpEmail = (flags["otp-email"] || flags.otpEmail || "").trim().toLowerCase()

    if (!email || !name) {
        throw new Error("Usage: node scripts/admin-cli.js create --email admin@example.com --name \"Admin Name\" [--otp-email otp@example.com]")
    }

    const existing = await Admin.findOne({ email })
    if (existing) {
        throw new Error(`Admin already exists with email: ${email}`)
    }

    const password = await promptValidatedPassword()
    const passwordHash = await Admin.hashPassword(password)

    const admin = await Admin.create({
        email,
        name,
        otpEmail,
        passwordHash,
        isActive: true
    })

    console.log(`Created admin ${admin.email} (id: ${admin._id})`)
}

async function handleDisable(flags) {
    const email = (flags.email || "").trim().toLowerCase()
    if (!email) {
        throw new Error("Usage: node scripts/admin-cli.js disable --email admin@example.com")
    }

    const admin = await Admin.findOne({ email })
    if (!admin) {
        throw new Error(`Admin not found: ${email}`)
    }
    if (!admin.isActive) {
        console.log(`Admin ${email} is already disabled.`)
        return
    }

    const activeCount = await Admin.countDocuments({ isActive: true })
    if (activeCount <= 1) {
        throw new Error("Refusing to disable the last active admin account.")
    }

    admin.isActive = false
    await admin.save()
    console.log(`Disabled admin ${admin.email}`)
}

async function handleEnable(flags) {
    const email = (flags.email || "").trim().toLowerCase()
    if (!email) {
        throw new Error("Usage: node scripts/admin-cli.js enable --email admin@example.com")
    }

    const admin = await Admin.findOne({ email })
    if (!admin) {
        throw new Error(`Admin not found: ${email}`)
    }

    admin.isActive = true
    admin.failedLogins = 0
    admin.lockedUntil = null
    await admin.save()
    console.log(`Enabled admin ${admin.email}`)
}

async function handleResetPassword(flags) {
    const email = (flags.email || "").trim().toLowerCase()
    if (!email) {
        throw new Error("Usage: node scripts/admin-cli.js reset-password --email admin@example.com")
    }

    const admin = await Admin.findOne({ email })
    if (!admin) {
        throw new Error(`Admin not found: ${email}`)
    }

    const password = await promptValidatedPassword()
    admin.passwordHash = await Admin.hashPassword(password)
    admin.failedLogins = 0
    admin.lockedUntil = null
    await admin.save()
    console.log(`Password reset successfully for ${admin.email}`)
}

async function main() {
    const { command, flags } = parseArgs(process.argv.slice(2))
    if (!["create", "disable", "enable", "reset-password"].includes(command)) {
        console.error("Usage: node scripts/admin-cli.js <create|disable|enable|reset-password> --email <email> [options]")
        process.exit(1)
    }

    await connect_db()

    try {
        if (command === "create") await handleCreate(flags)
        else if (command === "disable") await handleDisable(flags)
        else if (command === "enable") await handleEnable(flags)
        else if (command === "reset-password") await handleResetPassword(flags)
    } finally {
        await mongoose.disconnect()
    }
}

main().catch((err) => {
    console.error("[admin-cli] Error:", err.message)
    process.exit(1)
})
