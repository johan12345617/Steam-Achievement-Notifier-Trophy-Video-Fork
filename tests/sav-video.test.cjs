const assert = require("node:assert/strict")
const { execFileSync, execFile } = require("node:child_process")
const fs = require("node:fs")
const http = require("node:http")
const os = require("node:os")
const path = require("node:path")
const test = require("node:test")
const vm = require("node:vm")
const { originalVideoInfo, videoFilter } = require("../dist/app/savvideo")

const source = {
    codec_name: "av1", codec_tag_string: "av01", mime_codec_string: "av01.0.13M.10.0.110.09.16.09.1",
    width: 3840, height: 2160, color_transfer: "smpte2084", color_primaries: "bt2020",
    color_space: "bt2020nc", r_frame_rate: "60/1", avg_frame_rate: "60/1", bit_rate: "7931972"
}
const expected = {
    codec: source.mime_codec_string, width: 3840, height: 2160, frameRate: 60, bitrate: 7931972
}

test("only publishes exact AV1 MP4 decoder requirements",() => {
    const describe = (overrides,file = "clip.MP4") => originalVideoInfo(file,{ video: { ...source,...overrides }, format: "mov,mp4,m4a" })
    assert.deepEqual(describe({}),expected)
    assert.equal(describe({ r_frame_rate: "60000/1001", avg_frame_rate: "60000/1001" }).frameRate,59.94)
    for (const bad of [{ mime_codec_string: "av01.0.13M.10" },{ mime_codec_string: undefined },{ bit_rate: "0" },{ codec_name: "hevc" },{ r_frame_rate: "0/1", avg_frame_rate: "1/0" }])
        assert.equal(describe(bad),undefined)
    assert.equal(describe({},"clip.webm"),undefined)
})

test("tone maps HDR and preserves the aspect ratio and low frame rates",() => {
    const hdr = videoFilter(source)
    assert.match(hdr,/^fps=60,zscale=w=1920:h=1080:/)
    assert.match(hdr,/transfer=linear.*tonemap=mobius.*transfer=bt709.*format=yuv420p/)
    const sdr = videoFilter({ ...source, width: 960, height: 720, avg_frame_rate: "24/1", color_transfer: "bt709" })
    assert.match(sdr,/^fps=24,zscale=w=960:h=720:/)
    assert.doesNotMatch(sdr,/tonemap/)
    assert.match(videoFilter({ ...source, width: 1920, height: 1080, side_data_list: [{rotation:90}] }),/w=608:h=1080/)
})

const loadModule = (name,mocks,env = {},platform = "win32") => {
    const filename = path.join(__dirname,"../dist/app",name + ".js")
    const context = vm.createContext({
        Buffer, URL, exports: {}, module: {}, process: { env, platform },
        require: id => Object.hasOwn(mocks,id) ? mocks[id] : require(id)
    })
    vm.runInContext(fs.readFileSync(filename,"utf8"),context,{ filename })
    return context
}

function scratch(t) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(),"san-video-test-"))
    t.after(() => fs.rmSync(dir,{ recursive: true,force: true }))
    return dir
}

function hasVideoTools(t,local = false) {
    try {
        const options = { encoding: "utf8", windowsHide: true }
        const filters = execFileSync("ffmpeg",["-hide_banner","-filters"],options)
        const encoders = execFileSync("ffmpeg",["-hide_banner","-encoders"],options)
        execFileSync("ffprobe",["-version"],{ windowsHide: true })
        for (const name of ["zscale","testsrc2","libx264",...(local ? ["tonemap","setparams","sine","ffv1","aac","pcm_s16le"] : [])]) {
            if (!filters.includes(` ${name} `) && !encoders.includes(` ${name} `)) {
                t.skip(`Requires FFmpeg with ${name}`)
                return false
            }
        }
        return true
    } catch {
        t.skip("Requires local FFmpeg and ffprobe")
        return false
    }
}

function softwareEncoder(codecs = [],platform = "win32") {
    return loadModule("savvideo",{
        child_process: {
            execFile: (binary,args,opts,callback) => {
                if (binary === "ffmpeg") {
                    const codec = args[args.indexOf("-c:v")+1]
                    codecs.push(codec)
                    if (codec === "h264_nvenc") {
                        fs.writeFileSync(args.at(-1),"partial output")
                        callback(new Error("No NVENC"),"","No NVENC")
                        return {}
                    }
                }
                return execFile(binary,args,opts,callback)
            }
        }
    },{},platform).exports
}

function tracks(file) {
    return JSON.parse(execFileSync("ffprobe",["-v","error","-of","json","-show_streams",file],{ encoding: "utf8", windowsHide: true })).streams
}

test("a failed NVENC encoder retries in software, verifies faststart and never overwrites files",async t => {
    if (!hasVideoTools(t)) return
    const dir = scratch(t)
    const input = path.join(dir,"test & #1.mp4")
    const output = path.join(dir,"1080.mp4")
    execFileSync("ffmpeg",["-v","error","-nostdin","-f","lavfi","-i","testsrc2=size=640x360:duration=1:rate=60","-c:v","libx264",input],{ windowsHide: true })
    const codecs = []
    const encoder = softwareEncoder(codecs)
    const metadata = await encoder.encodeCompatibleVideo(input,output)
    assert.equal(metadata.originalVideo,undefined)
    assert.deepEqual(codecs,["h264_nvenc","libx264"])
    const [video] = tracks(output)
    assert.equal(video.avg_frame_rate,"60/1")
    assert.equal(video.profile,"High")
    assert.equal(video.level,42)
    const data = fs.readFileSync(output)
    assert.ok(data.indexOf("moov") >= 0 && data.indexOf("moov") < data.indexOf("mdat"))
    await assert.rejects(encoder.encodeCompatibleVideo(input,output),{ code: "EEXIST" })
    assert.deepEqual(fs.readFileSync(output),data)
    assert.deepEqual(fs.readdirSync(dir).sort(),["1080.mp4","test & #1.mp4"])
})

for (const hdr of [false,true]) {
    test(hdr
        ? "local copies tone map a 10-bit PQ replay, cap 120 fps at 60 and keep an existing copy"
        : "local copies reduce a 1440p60 SDR replay to a smaller 1080p60 H.264 file with stereo AAC",async t => {
        if (!hasVideoTools(t,true)) return
        const dir = scratch(t)
        const input = path.join(dir,"Trophy #1.mkv")
        const destination = path.join(dir,"Trophy #1 (H.264 SDR).mp4")
        const pattern = hdr
            ? "testsrc2=size=640x360:duration=0.25:rate=120,format=yuv420p10le,setparams=colorspace=bt2020nc:color_primaries=bt2020:color_trc=smpte2084"
            : "testsrc2=size=2560x1440:duration=0.25:rate=60,setparams=colorspace=bt709:color_primaries=bt709:color_trc=bt709"
        execFileSync("ffmpeg",[
            "-v","error","-nostdin","-f","lavfi","-i",pattern,
            ...(hdr ? [] : ["-f","lavfi","-i","sine=sample_rate=48000:duration=0.25","-c:a","pcm_s16le"]),
            "-c:v","ffv1","-threads","2",input
        ],{ windowsHide: true })
        const original = fs.readFileSync(input)
        assert.equal(tracks(input)[0].color_transfer,hdr ? "smpte2084" : "bt709")
        if (hdr) fs.writeFileSync(destination,"previous copy")

        const encoder = softwareEncoder([],"linux")
        const { filePath: output,stats } = await encoder.saveLocalSdrCopy(input)
        assert.equal(stats.size,fs.statSync(output).size)
        assert.equal(output,hdr ? path.join(dir,"Trophy #1 (H.264 SDR) (2).mp4") : destination)
        assert.deepEqual(fs.readFileSync(input),original)
        if (hdr) assert.equal(fs.readFileSync(destination,"utf8"),"previous copy")
        else assert.ok(fs.statSync(output).size < original.length)
        const [video,audio] = tracks(output)
        assert.equal(video.codec_name,"h264")
        assert.equal(video.pix_fmt,"yuv420p")
        assert.equal(video.avg_frame_rate,"60/1")
        assert.deepEqual([video.width,video.height],hdr ? [640,360] : [1920,1080])
        assert.deepEqual([video.color_space,video.color_transfer,video.color_primaries],["bt709","bt709","bt709"])
        if (hdr) assert.equal(audio,undefined)
        else assert.deepEqual([audio.codec_name,audio.channels,audio.sample_rate],["aac",2,"48000"])
    })
}

const notify = { unlocked: true, appid: 101, apiname: "first/second", steam3id: "1" }
const tag = '"' + "a".repeat(32) + '"'
const token = "b".repeat(64)

async function startUploader(t,{ legacy = false, missingTag = false, encode = async () => {}, platform, env, settings = {} } = {}) {
    const input = path.join(scratch(t),"Replay.mp4")
    fs.writeFileSync(input,"original")
    const requests = [], logs = [], outputs = []
    const server = http.createServer(async (req,res) => {
        const chunks = []
        for await (const chunk of req)chunks.push(chunk)
        const data = Buffer.concat(chunks).toString()
        requests.push({ path: req.url, headers: req.headers, body: req.method === "POST" ? JSON.parse(data) : data })
        if (req.url.startsWith("/media/san/upload-url/"))
            res.end(JSON.stringify({ media: { id: "media" },uploadUrl: base + "/source",headers: {}, compatibleToken: legacy ? undefined : token }))
        else if (req.url === "/media/san/compatible-upload-url/media")
            res.end(JSON.stringify({ uploadUrl: base + "/compatible",headers: { "Content-Type":"video/mp4","If-None-Match":"*" } }))
        else {
            if (req.url === "/source" && !missingTag)res.setHeader("ETag",tag)
            res.end("{}")
        }
    })
    await new Promise(resolve => server.listen(0,"127.0.0.1",resolve))
    t.after(() => server.close())
    const base = "http://127.0.0.1:" + server.address().port
    const ctx = loadModule("savupload",{
        "./config": { sanconfig: { get: () => ({ get: key => settings[key] }) } },
        "./log": { log: { write: (level,text) => logs.push({ level,text }) } },
        "./sanhelper": {},
        "./savvideo": {
            encodeCompatibleVideo: async (file,output) => {
                outputs.push(output)
                fs.writeFileSync(output,"copy")
                await encode(file)
                return { originalVideo: expected }
            }
        }
    },{ SAV_API_BASE: base, ...env },platform)
    return {
        upload: ctx.exports.savupload.upload, flush: ctx.exports.savupload.flush, input, logs, outputs, requests,
        originals: () => vm.runInContext("queue",ctx),
        copies: () => vm.runInContext("compatibleQueue",ctx)
    }
}

function savedCopy(input) {
    const filePath = path.join(path.dirname(input),"Replay (H.264 SDR) (2).mp4")
    fs.writeFileSync(filePath,"1080p60")
    return { filePath, stats: fs.statSync(filePath), originalVideo: expected }
}

test("Linux uploads the exact local 1080p60 copy once, after the original, without re-encoding or deleting it",async t => {
    const u = await startUploader(t,{ platform: "linux", settings: { savuploads: true } })
    const gate = Promise.withResolvers()
    u.upload(notify,"video",u.input,gate.promise)
    const done = u.flush()
    await u.originals()
    assert.deepEqual(u.requests.map(req => req.path),[
        "/media/san/upload-url/first%2Fsecond","/source","/media/san/complete/media"
    ])
    assert.equal(u.requests[1].body,"original")
    const copy = savedCopy(u.input)
    gate.resolve(copy)
    await done
    assert.equal(u.requests.length,5)
    assert.equal(u.requests[3].path,"/media/san/compatible-upload-url/media")
    assert.deepEqual(u.requests[3].body,{
        ownerSteamId:"76561197960265729",sourceETag:tag,compatibleToken:token,sizeBytes:7,originalVideo:expected
    })
    assert.equal(u.requests[4].path,"/compatible")
    assert.equal(u.requests[4].headers["if-none-match"],"*")
    assert.equal(u.requests[4].body,"1080p60")
    assert.deepEqual(u.outputs,[])
    assert.equal(fs.readFileSync(copy.filePath,"utf8"),"1080p60")
    assert.equal(fs.readFileSync(u.input,"utf8"),"original")
})

test("Linux keeps the original if the local encode fails and never sends a replaced playback file",async t => {
    const u = await startUploader(t,{ platform: "linux", settings: { savuploads: true } })
    u.upload(notify,"video",u.input,Promise.resolve(undefined))
    await u.flush()
    assert.equal(u.requests.length,3)
    const copy = savedCopy(u.input)
    fs.writeFileSync(copy.filePath,"an unrelated file")
    u.upload(notify,"video",u.input,Promise.resolve(copy))
    await u.flush()
    assert.equal(u.requests.filter(req => req.path === "/source").length,2)
    assert.equal(u.requests.filter(req => req.path === "/compatible").length,0)
    assert.ok(u.logs.some(entry => entry.level === "WARN" && entry.text.includes("File changed")))
    assert.deepEqual(u.outputs,[])
    assert.equal(fs.readFileSync(copy.filePath,"utf8"),"an unrelated file")
})

test("Linux keeps videos and screenshots local unless uploads are explicitly enabled",async t => {
    const local = await startUploader(t,{ platform: "linux" })
    local.upload(notify,"video",local.input)
    local.upload(notify,"image",local.input)
    await local.originals()
    await local.copies()
    assert.deepEqual(local.requests,[])
    assert.deepEqual(local.outputs,[])

    const enabled = await startUploader(t,{ platform: "linux", env: { SAV_UPLOADS: "1" } })
    enabled.upload(notify,"image",enabled.input)
    await enabled.originals()
    assert.equal(enabled.requests.length,3)
})

test("Linux honors the saved upload preference and an explicit launch override",async t => {
    const settings = { savuploads: true }
    const enabled = await startUploader(t,{ platform: "linux", settings })
    enabled.upload({ ...notify,istestnotification: true },"video",enabled.input)
    enabled.upload(notify,"video",enabled.input)
    await enabled.originals()
    await enabled.copies()
    assert.deepEqual(enabled.requests.map(req => req.path),[
        "/media/san/upload-url/first%2Fsecond","/source","/media/san/complete/media",
        "/media/san/compatible-upload-url/media","/compatible"
    ])
    const disabled = await startUploader(t,{ platform: "linux", settings, env: { SAV_UPLOADS: "0" } })
    disabled.upload(notify,"image",disabled.input)
    await disabled.originals()
    assert.deepEqual(disabled.requests,[])
})

test("uploads the original first and sends an ETag-bound playback copy separately",async t => {
    const gate = Promise.withResolvers()
    const u = await startUploader(t,{ encode: () => gate.promise })
    u.upload(notify,"video",u.input)
    u.upload(notify,"image",u.input)
    await u.originals()
    assert.equal(u.requests.length,6)
    gate.resolve()
    await u.copies()
    const first = ["/media/san/upload-url/first%2Fsecond","/source","/media/san/complete/media"]
    assert.deepEqual(u.requests.map(req => req.path),[...first,...first,"/media/san/compatible-upload-url/media","/compatible"])
    assert.equal(u.requests[1].body,"original")
    assert.deepEqual(u.requests[6].body,{
        ownerSteamId:"76561197960265729",sourceETag:tag,compatibleToken:token,sizeBytes:4,originalVideo:expected
    })
    assert.equal(u.requests[7].body,"copy")
    assert.equal(u.requests[7].headers["if-none-match"],"*")
    assert.equal(u.requests[7].headers["content-type"],"video/mp4")
    assert.equal(fs.existsSync(u.outputs[0]),false)
})

test("test notifications and older backends never enqueue conversions",async t => {
    for(const opts of [{ legacy: true },{ missingTag: true }]) {
        const u = await startUploader(t,opts)
        u.upload({ ...notify,istestnotification:true },"video",u.input)
        u.upload(notify,"video",u.input)
        await u.originals()
        await u.copies()
        assert.equal(u.requests.length,3)
        assert.equal(u.outputs.length,0)
    }
})

test("encoder failure leaves the original intact and does not block later uploads",async t => {
    let calls = 0
    const u = await startUploader(t,{ encode: async () => { if (++calls === 1)throw new Error("encoder offline") } })
    u.upload(notify,"video",u.input)
    u.upload(notify,"video",u.input)
    await u.originals()
    await u.copies()
    assert.equal(calls,2)
    assert.equal(u.requests.filter(req => req.path === "/compatible").length,1)
    assert.ok(u.logs.some(entry => entry.level === "WARN" && entry.text.includes("encoder offline")))
    assert.ok(u.outputs.every(file => !fs.existsSync(file)))
    assert.equal(fs.readFileSync(u.input,"utf8"),"original")
})
