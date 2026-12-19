import os from "os"

export const INSTANCE_NAME = (
    process.env.SERVER_NAME ||
    process.env.RENDER_SERVICE_NAME ||
    process.env.RENDER_INSTANCE_ID ||
    os.hostname()
).trim()

export default INSTANCE_NAME
