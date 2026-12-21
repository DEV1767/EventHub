import {v2 as cloudinary} from "cloudinary"
import fs from "fs"
import { timed } from "./requestContext.js"

cloudinary.config({
    cloud_name:process.env.CLOUDINARY_CLOUD_NAME,
    api_key:process.env.CLOUDINARY_API_KEY,
    api_secret:process.env.CLOUDINARY_API_SECRET
})


export const uploadOnCloudinary=async(localFieldPath,folder="eventhub")=>{
    try{
        if(!localFieldPath) return null

        const responce=await timed("cloudinary", () => cloudinary.uploader.upload(localFieldPath,{
            resource_type:"auto",
            folder
        }))

        await fs.promises.unlink(localFieldPath).catch(() => {})

        return {
            url:responce.secure_url,
            public_id:responce.public_id
        }
    }catch(error){
        if(localFieldPath){
            await fs.promises.unlink(localFieldPath).catch(() => {})
        }
        return null
    }
}

export const deletFromCloudinary=async(publicId,resource_type="image")=>{
    try{
        if(!publicId) return null
        return await timed("cloudinary", () => cloudinary.uploader.destroy(publicId,{resource_type:resource_type}))
    }catch(error){
        return null
    }
}

export const getSignedCloudinaryDownloadUrl = ({ url = "", publicId = "", format = "pdf", attachment = true } = {}) => {
    try {
        if (!publicId) return url || null
        const isRaw = /\/raw\/upload\//i.test(String(url || ""))
        const resourceType = isRaw ? "raw" : "image"
        const ext = isRaw ? "" : String(format || "pdf").replace(/^\./, "").toLowerCase()
        return cloudinary.utils.private_download_url(publicId, ext, {
            resource_type: resourceType,
            type: "upload",
            attachment: Boolean(attachment)
        })
    } catch {
        return url || null
    }
}

export default{
    uploadOnCloudinary,
    deletFromCloudinary,
    getSignedCloudinaryDownloadUrl
}