import fs from "fs"
import http from "http"
import https from "https"
import os from "os"
import path from "path"
import { sanconfig } from "./config"
import { log } from "./log"
import { sanhelper } from "./sanhelper"
import { encodeCompatibleVideo, type LocalPlaybackCopy } from "./savvideo"

const defaultApiBase = "https://johanstuff.tikraq.pe/api"
const defaultOwnerSteamId = "76561198296469966"
const steam64Base = "76561197960265728"
const raMediaAppIdOffset = 900000000
const savJsonTimeoutMs = 120000
let queue: Promise<void> = Promise.resolve()
let compatibleQueue: Promise<void> = Promise.resolve()
const warned = new Set<string>()
const steamIdPattern = /^\d{17}$/

type UploadTarget = {
    achievementApiName: string,
    ownerSteamId: string,
    appId: number
}

type PutTicket = {
    uploadUrl: string,
    headers: Record<string,string>
}

type UploadTicket = PutTicket & {
    media: {
        id: string
    },
    compatibleToken?: string
}

const warnOnce = (key: string,msg: string) => {
    if (warned.has(key))
        return

    warned.add(key)
    log.write("WARN",msg)
}

const addDecimalStrings = (left: string,right: string): string => {
    let carry = 0
    let result = ""
    let i = left.length - 1
    let j = right.length - 1

    while (i >= 0 || j >= 0 || carry > 0) {
        const sum = (i >= 0 ? Number(left[i--]) : 0) + (j >= 0 ? Number(right[j--]) : 0) + carry
        result = `${sum % 10}${result}`
        carry = Math.floor(sum / 10)
    }

    return result
}

const apiBase = (): string => (process.env.SAV_API_BASE || process.env.SAV_API_URL || defaultApiBase).replace(/\/+$/,"")

const envOwnerSteamId = (): string | null => {
    const value = process.env.SAV_OWNER_STEAM_ID || process.env.SAV_OWNER_STEAMID || process.env.SAV_STEAM_ID || defaultOwnerSteamId
    return steamIdPattern.test(value) ? value : null
}

const resolveRecentSteamOwner = async (): Promise<string | null> => {
    try {
        const loginUsersPath = path.join(sanhelper.steampath,"config","loginusers.vdf")
        if (!fs.existsSync(loginUsersPath))
            return null

        const VDF = await import("simple-vdf")
        const users = VDF.parse(fs.readFileSync(loginUsersPath,"utf8")).users || {}
        let fallback: string | null = null

        for (const steamId of Object.keys(users)) {
            if (!steamIdPattern.test(steamId))
                continue

            fallback = fallback || steamId
            const entry = users[steamId]
            const mostRecentKey = Object.keys(entry).find(key => key.toLowerCase() === "mostrecent")

            if (mostRecentKey && parseInt(entry[mostRecentKey]) === 1)
                return steamId
        }

        return fallback
    } catch (err) {
        warnOnce("sav-owner-resolve",`Unable to resolve SAV owner SteamID from Steam login data: ${(err as Error).message}`)
        return null
    }
}

const resolveOwnerSteamId = async (notify: Notify): Promise<string | null> => {
    if (!notify.ra && notify.steam3id)
        return addDecimalStrings(steam64Base,String(notify.steam3id))

    return envOwnerSteamId() || await resolveRecentSteamOwner()
}

const raAchievementApiName = (notify: Notify): string | null => {
    if (notify.raAchievementId && Number.isInteger(notify.raAchievementId) && notify.raAchievementId > 0)
        return `ra_${notify.raAchievementId}`

    return /^ra_\d+$/.test(notify.apiname) ? notify.apiname : null
}

const baseShouldUpload = (notify: Notify,filePath: string): boolean => {
    if (!notify.unlocked || notify.istestnotification || notify.type === "plat" || notify.type === "set" || notify.apiname === "PLAT_NOTIFICATION")
        return false

    return !!notify.appid
        && !!notify.apiname
        && fs.existsSync(filePath)
}

const contentTypeFor = (filePath: string,type: "image" | "video"): string => {
    const ext = path.extname(filePath).toLowerCase()
    const map: Record<string,string> = {
        ".jpg": "image/jpeg",
        ".jpeg": "image/jpeg",
        ".png": "image/png",
        ".gif": "image/gif",
        ".webp": "image/webp",
        ".mp4": "video/mp4",
        ".webm": "video/webm",
        ".mov": "video/quicktime"
    }

    return map[ext] || (type === "image" ? "image/png" : "video/mp4")
}

const requestJson = async <T>(method: "POST",endpoint: URL,body: object): Promise<T> => {
    const payload = Buffer.from(JSON.stringify(body))
    const transport = endpoint.protocol === "https:" ? https : http

    return await new Promise<T>((resolve,reject) => {
        const req = transport.request({
            method,
            protocol: endpoint.protocol,
            hostname: endpoint.hostname,
            port: endpoint.port,
            path: `${endpoint.pathname}${endpoint.search}`,
            headers: {
                "Accept": "application/json",
                "Content-Type": "application/json",
                "Content-Length": payload.length
            }
        },res => {
            const chunks: Buffer[] = []
            res.on("error",reject)
            res.on("data",chunk => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)))
            res.on("end",() => {
                const responseBody = Buffer.concat(chunks).toString("utf8")

                if (!res.statusCode || res.statusCode < 200 || res.statusCode >= 300) {
                    reject(new Error(`HTTP ${res.statusCode} for ${endpoint.pathname}`))
                    return
                }

                try {
                    resolve(JSON.parse(responseBody) as T)
                } catch (err) {
                    reject(err)
                }
            })
        })

        req.setTimeout(savJsonTimeoutMs,() => req.destroy(new Error(`JSON request timed out for ${endpoint.href}`)))
        req.on("error",reject)
        req.end(payload)
    })
}

const putFile = async (uploadUrl: string,headers: Record<string,string>,filePath: string,sizeBytes: number): Promise<string | undefined> => {
    const endpoint = new URL(uploadUrl)
    const transport = endpoint.protocol === "https:" ? https : http

    return new Promise((resolve,reject) => {
        const req = transport.request({
            method: "PUT",
            protocol: endpoint.protocol,
            hostname: endpoint.hostname,
            port: endpoint.port,
            path: `${endpoint.pathname}${endpoint.search}`,
            headers: {
                ...headers,
                "Content-Length": sizeBytes
            }
        },res => {
            res.on("error",reject)
            res.resume()
            res.on("end",() => {
                if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) {
                    resolve(res.headers.etag)
                    return
                }

                reject(new Error(`R2 upload failed with HTTP ${res.statusCode}`))
            })
        })

        req.setTimeout(15 * 60 * 1000,() => req.destroy(new Error(`R2 upload timed out for "${path.basename(filePath)}"`)))
        req.on("error",reject)

        const stream = fs.createReadStream(filePath)
        stream.on("error",err => req.destroy(err))
        req.on("close",() => stream.destroy())
        stream.pipe(req)
    })
}

type PendingCopy = Promise<LocalPlaybackCopy | undefined>

type CompatibleJob = {
    api: string,
    mediaId: string,
    ownerSteamId: string,
    sourceETag: string,
    compatibleToken: string,
    filePath: string,
    stats: fs.Stats,
    localCopy?: PendingCopy
}

const ensureSameFile = async (filePath: string,stats: fs.Stats) => {
    const current = await fs.promises.stat(filePath)
    if (current.dev !== stats.dev || current.ino !== stats.ino || current.size !== stats.size || current.mtimeMs !== stats.mtimeMs)
        throw new Error(`File changed while waiting to upload "${path.basename(filePath)}"`)
}

const uploadCompatibleVideo = async (job: CompatibleJob) => {
    const { api,mediaId,ownerSteamId,sourceETag,compatibleToken,filePath,stats,localCopy } = job
    const uploadCopy = async (copy: LocalPlaybackCopy) => {
        await ensureSameFile(filePath,stats)
        const { size: sizeBytes } = copy.stats
        const ticket = await requestJson<PutTicket>("POST",new URL(`${api}/media/san/compatible-upload-url/${encodeURIComponent(mediaId)}`),{
            ownerSteamId,sourceETag,compatibleToken,sizeBytes,originalVideo: copy.originalVideo
        })
        await ensureSameFile(copy.filePath,copy.stats)
        await putFile(ticket.uploadUrl,ticket.headers,copy.filePath,sizeBytes)
        log.write("INFO",`Uploaded H.264 playback copy of "${path.basename(filePath)}"`)
    }

    if (localCopy) {
        // Linux already encodes and validates a permanent copy alongside the original.
        const copy = await localCopy
        if (copy) await uploadCopy(copy)
        return
    }

    await ensureSameFile(filePath,stats)
    const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(),"san-replay-"))
    const output = path.join(dir,"compatible.mp4")
    try {
        const { originalVideo } = await encodeCompatibleVideo(filePath,output)
        await uploadCopy({ filePath: output, stats: await fs.promises.stat(output), originalVideo })
    } finally {
        await fs.promises.rm(output,{ force: true })
        await fs.promises.rmdir(dir)
    }
}

const resolveUploadTarget = async (notify: Notify): Promise<UploadTarget | null> => {
    const ownerSteamId = await resolveOwnerSteamId(notify)

    if (!ownerSteamId) {
        warnOnce("sav-owner-missing","Unable to upload achievement media to Steam Achievements Viewer: no SAV owner SteamID was found")
        return null
    }

    if (notify.ra) {
        const achievementApiName = raAchievementApiName(notify)
        if (!achievementApiName) {
            warnOnce("sav-ra-achievement-missing","Unable to upload RetroAchievements media to Steam Achievements Viewer: no RA AchievementID was found")
            return null
        }

        return {
            achievementApiName,
            ownerSteamId,
            appId: raMediaAppIdOffset + Number(notify.appid)
        }
    }

    if (!notify.steam3id)
        return null

    return {
        achievementApiName: notify.apiname,
        ownerSteamId,
        appId: notify.appid!
    }
}

const uploadFile = async (notify: Notify,type: "image" | "video",filePath: string,localCopy?: PendingCopy): Promise<void> => {
    if (!baseShouldUpload(notify,filePath))
        return

    const stats = fs.statSync(filePath)
    if (!stats.isFile() || stats.size === 0)
        return

    const target = await resolveUploadTarget(notify)
    if (!target)
        return

    const contentType = contentTypeFor(filePath,type)
    const api = apiBase()
    const ticket = await requestJson<UploadTicket>("POST",new URL(`${api}/media/san/upload-url/${encodeURIComponent(target.achievementApiName)}`),{
        ownerSteamId: target.ownerSteamId,
        appId: target.appId,
        type,
        fileName: path.basename(filePath),
        contentType,
        sizeBytes: stats.size
    })

    const sourceETag = await putFile(ticket.uploadUrl,{
        ...ticket.headers,
        "Content-Type": ticket.headers["Content-Type"] || contentType
    },filePath,stats.size)

    await requestJson("POST",new URL(`${api}/media/san/complete/${encodeURIComponent(ticket.media.id)}`),{
        ownerSteamId: target.ownerSteamId
    })

    log.write("INFO",`Uploaded ${type} for "${target.achievementApiName}" to Steam Achievements Viewer`)

    const { compatibleToken } = ticket
    if (type !== "video")
        return

    if (!compatibleToken) {
        warnOnce("sav-no-playback","The Viewer did not offer a playback upload. Only the original replay was uploaded.")
        return
    }

    if (!sourceETag) {
        warnOnce("sav-no-etag","R2 did not return an ETag. Kept the original replay without an H.264 copy.")
        return
    }

    // Waiting for an encode must not delay the next original or screenshot.
    compatibleQueue = compatibleQueue
        .then(() => uploadCompatibleVideo({
            api,mediaId: ticket.media.id,ownerSteamId: target.ownerSteamId,
            sourceETag,compatibleToken,filePath,stats,localCopy
        }))
        .catch(err => log.write("WARN",`Kept the original replay. Unable to add H.264 playback for "${path.basename(filePath)}": ${(err as Error).message}`))
}

export const savupload = {
    get enabled(): boolean {
        if (process.platform !== "linux") return true
        if (process.env.SAV_UPLOADS !== undefined) return process.env.SAV_UPLOADS === "1"
        return sanconfig.get().get("savuploads") === true
    },
    upload: (notify: Notify,type: "image" | "video",filePath: string,localCopy?: PendingCopy) => {
        if (!savupload.enabled) return

        queue = queue
            .then(() => uploadFile(notify,type,filePath,localCopy))
            .catch(err => {
                const code = (err as NodeJS.ErrnoException).code || "unknown"
                warnOnce(`sav-upload-${code}`,`Unable to upload achievement media to Steam Achievements Viewer: ${(err as Error).message}`)
            })
    },
    flush: async () => {
        // Each original can enqueue its own playback upload on completion.
        await queue
        await compatibleQueue
    }
}
