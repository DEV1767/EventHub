import fs from "fs"
import dotenv from "dotenv"
dotenv.config()
if (fs.existsSync("/etc/secrets/.env")) {
    dotenv.config({ path: "/etc/secrets/.env" })
}
import validateRequiredSecrets from "./src/config/validateEnv.js";
validateRequiredSecrets();

import app from "./app.js";
import { connect_db } from "./src/models/db.js";
import { ConnectRedis } from "./src/config/redis.js";


const PORT=process.env.PORT||8000;

if(!process.env.VERCEL){
    const startServer=async()=>{
        try{
            await connect_db();
            await ConnectRedis()
            app.listen(PORT,()=>{
                console.log(`Server running on http://localhost:${PORT}`);
            })
        }catch(error){
            console.error("Failed to start server:",error);
            process.exit(1);

        }
    }
    startServer();
    
}

export default app;