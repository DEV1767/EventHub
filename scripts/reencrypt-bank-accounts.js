import "dotenv/config"
import mongoose from "mongoose"
import { connect_db } from "../src/models/db.js"
import User from "../src/models/user.models.js"
import { parseBankEncryptionKey, encryptAccountNumber, decryptAccountNumber } from "../src/utils/crypto.js"

const args = process.argv.slice(2)
const isDryRun = args.includes("--dry-run")

const oldSecretIdx = args.indexOf("--old-secret")
const oldSecret =
    (oldSecretIdx >= 0 ? args[oldSecretIdx + 1] : null) ||
    process.env.OLD_ACCESS_TOKEN_SECRET ||
    process.env.ACCESS_TOKEN_SECRET

async function main() {
    parseBankEncryptionKey()

    if (!oldSecret) {
        console.error("Missing legacy key: set OLD_ACCESS_TOKEN_SECRET (or ACCESS_TOKEN_SECRET before rotation) or pass --old-secret.")
        process.exit(1)
    }

    await connect_db()

    const users = await User.find({
        "bankDetails.accountNumber": { $exists: true, $ne: "" }
    }).select("+bankDetails.accountNumber")

    let scanned = 0
    let alreadyV2 = 0
    let migrated = 0
    let failed = 0

    for (const user of users) {
        scanned++
        const currentValue = user.bankDetails?.accountNumber
        if (!currentValue) continue

        if (currentValue.startsWith("v2:")) {
            alreadyV2++
            continue
        }

        try {
            const plaintext = decryptAccountNumber(currentValue, oldSecret)
            const reencrypted = encryptAccountNumber(plaintext)

            if (!isDryRun) {
                user.bankDetails.accountNumber = reencrypted
                await user.save({ validateBeforeSave: false })
            }
            migrated++
        } catch (err) {
            failed++
            console.error(`Failed to re-encrypt account for user ${user._id}: ${err.message}`)
        }
    }

    console.log(
        JSON.stringify(
            {
                mode: isDryRun ? "dry-run" : "apply",
                scanned,
                alreadyV2,
                migrated,
                failed
            },
            null,
            2
        )
    )

    await mongoose.disconnect()
    if (failed > 0) process.exit(1)
}

main().catch(async (err) => {
    console.error("Bank account re-encryption migration failed:", err.message)
    try { await mongoose.disconnect() } catch {}
    process.exit(1)
})
