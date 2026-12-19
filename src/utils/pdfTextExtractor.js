import fs from "fs"
import util from "util"
import zlib from "zlib"

const inflateAsync = util.promisify(zlib.inflate)
const inflateRawAsync = util.promisify(zlib.inflateRaw)

const decodePdfLiteral = (raw) =>
    raw
        .replace(/\\n/g, "\n")
        .replace(/\\r/g, " ")
        .replace(/\\t/g, " ")
        .replace(/\\\(/g, "(")
        .replace(/\\\)/g, ")")
        .replace(/\\\\/g, "\\")
        .replace(/\\([0-7]{1,3})/g, (_, oct) => String.fromCharCode(parseInt(oct, 8)))

const extractTextFromPdfOperators = (content) => {
    const out = []
    // Match BT...ET text blocks or standalone literal text strings inside streams
    const tjRegex = /\((?:\\.|[^\\()])*\)\s*Tj|\[((?:\\.|[^\]])*?)\]\s*TJ/g
    let match
    while ((match = tjRegex.exec(content)) !== null) {
        const segment = match[1] !== undefined ? match[1] : match[0]
        const strRegex = /\(((?:\\.|[^\\()])*)\)/g
        let sMatch
        while ((sMatch = strRegex.exec(segment)) !== null) {
            const decoded = decodePdfLiteral(sMatch[1]).replace(/[^\x20-\x7E\n]/g, " ").trim()
            if (decoded) out.push(decoded)
        }
    }
    return out.join(" ")
}

/**
 * Extracts readable text chunks from a PDF file using Node built-in zlib (zero external deps).
 */
export const extractPdfTextChunks = async (filePath, chunkSize = 900, overlap = 150) => {
    if (!filePath) return []

    let buffer
    try {
        buffer = await fs.promises.readFile(filePath)
    } catch {
        return []
    }
    const rawStr = buffer.toString("latin1")
    const collected = []

    const streamRegex = /stream[\r\n]+([\s\S]*?)[\r\n]*endstream/g
    let match
    while ((match = streamRegex.exec(rawStr)) !== null) {
        const streamBytes = Buffer.from(match[1], "latin1")
        let decodedText = ""
        try {
            decodedText = (await inflateAsync(streamBytes)).toString("latin1")
        } catch {
            try {
                decodedText = (await inflateRawAsync(streamBytes)).toString("latin1")
            } catch {
                decodedText = match[1]
            }
        }
        const text = extractTextFromPdfOperators(decodedText)
        if (text) collected.push(text)
    }

    // Fallback for uncompressed top-level operators
    if (collected.length === 0) {
        const directText = extractTextFromPdfOperators(rawStr)
        if (directText) collected.push(directText)
    }

    const fullText = collected.join("\n").replace(/\s+/g, " ").trim()
    if (!fullText) return []

    const chunks = []
    let start = 0
    while (start < fullText.length) {
        const end = Math.min(start + chunkSize, fullText.length)
        const slice = fullText.slice(start, end).trim()
        if (slice) chunks.push(slice)
        if (end >= fullText.length) break
        start = Math.max(0, end - overlap)
    }
    return chunks
}
