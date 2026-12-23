// Keep this module free of Electron imports. The viewer's backfill command uses
// the same encoder as SAN through the CLI at the bottom of this file.
import { execFile } from "child_process"
import { constants, promises as fs } from "fs"
import os from "os"
import path from "path"

interface VideoStream {
    codec_name: string
    codec_tag_string: string
    mime_codec_string?: string
    width: number
    height: number
    sample_aspect_ratio?: string
    r_frame_rate?: string
    avg_frame_rate?: string
    bit_rate?: string
    pix_fmt: string
    color_transfer?: string
    color_space?: string
    color_primaries?: string
    side_data_list?: { rotation?: number }[]
}

interface ProbeStream extends VideoStream {
    codec_type: string
    disposition?: { attached_pic?: number }
}

interface VideoInfo {
    video: VideoStream
    format: string
    duration: number
    audio?: string
}

const run = (tool: "ffmpeg" | "ffprobe",args: string[]): Promise<string> => {
    const binary = (tool === "ffmpeg" ? process.env.SAV_FFMPEG_PATH : process.env.SAV_FFPROBE_PATH) || tool
    return new Promise((resolve,reject) => {
        const child = execFile(binary,args,{
            windowsHide: true,
            timeout: tool === "ffmpeg" ? 10 * 60_000 : 30_000,
            killSignal: "SIGKILL",
            maxBuffer: 2 * 1024 * 1024
        },(error,stdout,stderr) => {
            if (error)
                return reject(new Error(`${tool} failed (${error.signal || error.code}): ${stderr.trim().slice(-500) || error.message.slice(0,160)}`))

            resolve(stdout)
        })
        if (child.pid) {
            try {
                os.setPriority(child.pid,os.constants.priority.PRIORITY_BELOW_NORMAL)
            } catch {
                // Process priority is optional on restricted hosts.
            }
        }
    })
}

const probe = async (file: string): Promise<VideoInfo> => {
    const result = await run("ffprobe",[
        "-v","error","-protocol_whitelist","file","-of","json",
        "-show_entries","format=format_name,duration:stream=codec_name,codec_type,codec_tag_string,mime_codec_string,width,height,sample_aspect_ratio,r_frame_rate,avg_frame_rate,bit_rate,pix_fmt,color_transfer,color_space,color_primaries:stream_disposition=attached_pic:stream_side_data=rotation",
        file
    ])
    const { streams, format }: { streams: ProbeStream[], format: { duration: string, format_name: string } } = JSON.parse(result)
    const video = streams.find(stream => stream.codec_type === "video" && !stream.disposition?.attached_pic)
    const duration = Number(format.duration)
    if (!video || !(video.width > 0 && video.height > 0) || !Number.isFinite(duration) || duration <= 0)
        throw new Error("Expected a non-empty replay with a video track")

    return {
        video,
        format: format.format_name,
        duration,
        audio: streams.find(stream => stream.codec_type === "audio")?.codec_name
    }
}

const ratio = (value?: string) => {
    const [num,den] = (value || "").split(/[/:]/).map(Number)
    return num > 0 && den > 0 && Number.isFinite(num / den) ? num / den : 0
}

// A codec name alone cannot identify the profile, level, bit depth and HDR
// transfer function. Leave the choice conservative on older ffprobe builds.
export const originalVideoInfo = (file: string,{ video,format }: VideoInfo) => {
    const codec = video.mime_codec_string
    const bitrate = Number(video.bit_rate)
    const fps = Math.max(ratio(video.r_frame_rate),ratio(video.avg_frame_rate))
    if (path.extname(file).toLowerCase() !== ".mp4" || !format.split(",").includes("mp4") ||
        video.codec_name !== "av1" || video.codec_tag_string !== "av01" ||
        !codec || !/^av01\.[0-2]\.\d{2}[MH]\.(08|10|12)\.[01]\.[01][01][0-3](?:\.\d{2}){3}\.[01]$/.test(codec) ||
        !Number.isSafeInteger(bitrate) || bitrate <= 0 || fps <= 0 || fps > 240)
        return undefined

    return { codec, width: video.width, height: video.height, frameRate: Number(fps.toFixed(3)), bitrate }
}

const playbackFps = (video: VideoStream) => Math.min(60,ratio(video.avg_frame_rate) || ratio(video.r_frame_rate) || 60)

export const videoFilter = (video: VideoStream) => {
    const sar = ratio(video.sample_aspect_ratio) || 1
    let width = video.width * Math.min(sar,1)
    let height = video.height / Math.max(sar,1)
    if (video.side_data_list?.some(data => Math.abs(data.rotation || 0) % 180 === 90))
        [width,height] = [height,width]

    const scale = Math.min(1,1920 / width,1080 / height)
    const even = (n: number) => Math.max(2,Math.round(n * scale / 2) * 2)
    const fps = playbackFps(video)
    const hdr = video.color_transfer === "smpte2084" || video.color_transfer === "arib-std-b67"
    const resize = [
        `zscale=w=${even(width)}:h=${even(height)}:filter=lanczos`,
        !video.color_space && `matrixin=${hdr ? "bt2020nc" : "bt709"}`,
        !video.color_primaries && `primariesin=${hdr ? "bt2020" : "bt709"}`,
        !video.color_transfer && "transferin=bt709"
    ].filter(Boolean).join(":")

    const output = "primaries=bt709:transfer=bt709:matrix=bt709:range=limited:dither=ordered"
    return [
        `fps=${fps}`,
        hdr
            ? `${resize}:transfer=linear:npl=100,format=gbrpf32le,zscale=primaries=bt709,tonemap=mobius:param=0.3:desat=2,zscale=${output}`
            : `${resize}:${output}`,
        "format=yuv420p","setsar=1",
        "sidedata=mode=delete:type=MASTERING_DISPLAY_METADATA",
        "sidedata=mode=delete:type=CONTENT_LIGHT_LEVEL"
    ].join(",")
}

const encode = async (source: string,output: string,input: VideoInfo,nvenc: boolean) => {
    const codec = nvenc
        ? ["-c:v","h264_nvenc","-preset","p4","-rc","vbr","-cq","20","-b:v","0"]
        : ["-c:v","libx264","-threads","4","-preset","fast","-crf","20"]
    await run("ffmpeg",[
        "-v","error","-xerror","-nostdin","-n","-protocol_whitelist","file",
        "-threads","6","-filter_threads","4","-i",source,
        "-map","0:V:0","-map","0:a:0?","-map_metadata","-1","-map_chapters","-1",
        "-vf",videoFilter(input.video),...codec,
        "-profile:v","high","-level:v","4.2","-bf","2",
        "-g","120","-maxrate","8M","-bufsize","16M",
        "-pix_fmt","yuv420p","-colorspace","bt709","-color_primaries","bt709","-color_trc","bt709","-color_range","tv",
        "-c:a","aac","-ac","2","-ar","48000","-b:a","128k","-movflags","+faststart",output
    ])

    const { video,audio,duration } = await probe(output)
    if (video.codec_name !== "h264" || video.pix_fmt !== "yuv420p" || video.color_transfer !== "bt709" ||
        video.width > 1920 || video.height > 1080 || Math.abs(ratio(video.avg_frame_rate) - playbackFps(input.video)) > 0.01 ||
        Math.abs(duration - input.duration) > 0.5 || (input.audio && audio !== "aac"))
        throw new Error("Output failed playback format or duration checks")
}

const encodePlayback = async (source: string,input: VideoInfo,destination: string,onConflict: "number" | "fail") => {
    // Publish only a verified encode. An existing destination is never replaced.
    const work = await fs.mkdtemp(path.join(path.dirname(destination),".sav-encode-"))
    const scratch = path.join(work,"playback.mp4")
    try {
        try {
            await encode(source,scratch,input,true)
        } catch {
            await fs.rm(scratch,{ force: true })
            await encode(source,scratch,input,false)
        }
        const { dir,name,ext } = path.parse(destination)
        for (let index = 1; ; index++) {
            const output = index === 1 ? destination : path.join(dir,`${name} (${index})${ext}`)
            try {
                await fs.copyFile(scratch,output,constants.COPYFILE_EXCL)
                return output
            } catch (err) {
                if (onConflict !== "number" || (err as NodeJS.ErrnoException).code !== "EEXIST") throw err
            }
        }
    } finally {
        await fs.rm(scratch,{ force: true })
        await fs.rmdir(work)
    }
}

export const saveLocalSdrCopy = async (sourcePath: string) => {
    const source = path.resolve(sourcePath)
    const input = await probe(source)
    const { dir,name } = path.parse(source)
    const filePath = await encodePlayback(source,input,path.join(dir,`${name} (H.264 SDR).mp4`),"number")
    return { filePath, stats: await fs.stat(filePath), originalVideo: originalVideoInfo(source,input) }
}

export type LocalPlaybackCopy = Awaited<ReturnType<typeof saveLocalSdrCopy>>

export const encodeCompatibleVideo = async (sourcePath: string,outputPath: string) => {
    const source = path.resolve(sourcePath)
    const input = await probe(source)
    await encodePlayback(source,input,path.resolve(outputPath),"fail")
    return { originalVideo: originalVideoInfo(source,input) }
}

if (require.main === module) {
    const [source,output] = process.argv.slice(2)
    if (!source || !output || process.argv.length !== 4) {
        console.error("Usage: node savvideo.js <source> <output.mp4>")
        process.exitCode = 2
    } else {
        encodeCompatibleVideo(source,output)
            .then(result => console.log(JSON.stringify(result)))
            .catch(error => {
                console.error(error.message)
                process.exitCode = 1
            })
    }
}
