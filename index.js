import "./src/config/loadEnv.js"
import validateRequiredSecrets from "./src/config/validateEnv.js"
validateRequiredSecrets()

import mongoose from "mongoose"
import app from "./app.js";
import { connect_db } from "./src/models/db.js";
import redisClient, { ConnectRedis } from "./src/config/redis.js";


const PORT=process.env.PORT||8000;

if(!process.env.VERCEL){
    let server = null
    let isShuttingDown = false

    const gracefulShutdown = (signal) => {
        if (isShuttingDown) return
        isShuttingDown = true
        console.log(`[${signal}] Draining active requests before shutdown...`)

        const forceExitTimer = setTimeout(() => {
            console.error("Forced shutdown after drain timeout.")
            process.exit(1)
        }, 10000)
        forceExitTimer.unref?.()

        const finalize = async () => {
            try {
                if (redisClient?.isOpen) {
                    await redisClient.quit().catch(() => {})
                }
                if (mongoose.connection?.readyState === 1) {
                    await mongoose.disconnect().catch(() => {})
                }
            } finally {
                clearTimeout(forceExitTimer)
                process.exit(0)
            }
        }

        if (server) {
            server.close(() => {
                finalize()
            })
        } else {
            finalize()
        }
    }

    const startServer=async()=>{
        try{
            await connect_db();
            await ConnectRedis()
            server = app.listen(PORT,()=>{
                console.log(`Server running on http://localhost:${PORT}`);
            })
            // Exceed typical Load Balancer idle timeout (60s) to prevent HTTP 502 race conditions
            server.keepAliveTimeout = 65000
            server.headersTimeout = 66000
        }catch(error){
            console.error("Failed to start server:",error);
            process.exit(1);

        }
    }

    process.on("SIGTERM", () => gracefulShutdown("SIGTERM"))
    process.on("SIGINT", () => gracefulShutdown("SIGINT"))
    startServer();
    
}

export default app;