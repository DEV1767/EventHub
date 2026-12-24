import os from "os"

const rawName = (
    process.env.SERVER_NAME ||
    process.env.RENDER_SERVICE_NAME ||
    process.env.RENDER_INSTANCE_ID ||
    os.hostname()
).trim()

const SERVER_ALIAS_MAP = {
    "eventhub-1-nefc": "server-1",
    "eventhub-47wh": "server-1",
    "eventhub-backend": "server-1",
    "eventhub-1-ofnv": "server-2",
    "eventhub-zwpd": "server-2",
    "eventhub-backend-2": "server-2"
}

export const INSTANCE_NAME = SERVER_ALIAS_MAP[rawName.toLowerCase()] || rawName

export default INSTANCE_NAME
