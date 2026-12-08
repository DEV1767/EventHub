/**
 * Dev load script simulating 200 distinct users behind ONE shared campus NAT IP
 * plus 1 spammer hitting rate limit repeatedly.
 *
 * Usage:
 *   BASE_URL=http://localhost:8000 node scripts/load-test-campus-nat.mjs
 */
import "dotenv/config"
import jwt from "jsonwebtoken"

const BASE_URL = (process.env.BASE_URL || "http://localhost:8000").replace(/\/$/, "")
const SECRET = process.env.ACCESS_TOKEN_SECRET

if (!SECRET) {
    console.error("ACCESS_TOKEN_SECRET is required")
    process.exit(1)
}

const makeUserToken = (idx) => {
    // Fake Mongo ObjectId-like hex string per simulated student
    const hexId = idx.toString(16).padStart(24, "0")
    return jwt.sign({ _id: hexId, email: `student${idx}@jnnce.ac.in`, role: "student" }, SECRET, { expiresIn: "10m" })
}

async function main() {
    console.log(`Running campus NAT simulation against ${BASE_URL}...`)

    // 200 distinct students behind one IP hitting a public/status or analytics endpoint
    const normalTasks = Array.from({ length: 200 }, (_, i) =>
        fetch(`${BASE_URL}/api/v1/public/status`, {
            headers: {
                "x-forwarded-for": "203.0.113.50",
                Authorization: `Bearer ${makeUserToken(i + 1)}`
            }
        }).then((r) => r.status)
    )
    const normalStatuses = await Promise.all(normalTasks)
    const normal429 = normalStatuses.filter((s) => s === 429).length
    console.log(`200 distinct users behind 1 IP -> 200s: ${normalStatuses.filter((s) => s === 200).length}, 429s: ${normal429}`)

    // 1 spammer sending 40 rapid login attempts for the same email from the same IP
    const spamTasks = Array.from({ length: 40 }, () =>
        fetch(`${BASE_URL}/api/v1/users/login`, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                "x-forwarded-for": "203.0.113.50"
            },
            body: JSON.stringify({ email: "spammer@jnnce.ac.in", password: "wrong-password" })
        }).then((r) => r.status)
    )
    const spamStatuses = await Promise.all(spamTasks)
    const spam429 = spamStatuses.filter((s) => s === 429).length
    console.log(`1 spammer (40 attempts) -> 429s: ${spam429}`)
}

main().catch((err) => {
    console.error("Load test failed:", err.message)
    process.exit(1)
})
