import fs from "fs"
import dotenv from "dotenv"

dotenv.config()
if (fs.existsSync("/etc/secrets/.env")) {
    dotenv.config({ path: "/etc/secrets/.env" })
}
