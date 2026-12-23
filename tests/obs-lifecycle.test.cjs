const assert = require("node:assert/strict")
const { EventEmitter } = require("node:events")
const fs = require("node:fs")
const path = require("node:path")
const test = require("node:test")
const vm = require("node:vm")

const file = path.resolve(__dirname,"../dist/app/trophyvideo.js")
const code = fs.readFileSync(file,"utf8")
const recorderCollection = { name: "Replay & Archive", scene_order: [{ name: "SAN Recorder" }] }
const streamingCollection = { name: "Streaming", scene_order: [{ name: "Live" }] }
const linuxPaths = { appData: "/home/player/custom-config", videos: "/mnt/media/My Videos" }
const linuxObsRoot = `${linuxPaths.appData}/obs-studio`
const savedReplayPath = "/mnt/recordings/Replay.mkv"
const trophy = { type: "main", unlocked: true, appid: 101, gamename: "Example", englishname: "First", apiname: "FIRST" }

const setup = ({ platform = "win32", alreadyOpen = false, reachable = true, probeStatus, collections = [streamingCollection,recorderCollection], profiles = ["kick streaming","SAN recorder"] } = {}) => {
    const systemPath = platform === "linux" ? path.posix : path.win32
    const calls = []
    const processes = []
    const probes = []
    const signals = []
    const directories = []
    const moves = []
    const sdrInputs = []
    const uploads = []
    const playbackCopies = []
    const files = new Set(["/usr/bin/obs",`${linuxObsRoot}/plugin_config/obs-websocket/config.json`])
    const logs = []
    const state = { alreadyOpen, reachable, streaming: false, reconnecting: false, recording: false, statusError: false, plugin: true, pluginCloses: true, replay: false }
    let ownedChild

    const closeOwned = () => {
        ownedChild?.emit("exit",0,null)
        ownedChild = null
    }

    class MockObs extends EventEmitter {
        async connect() {
            if (!state.reachable || (!ownedChild && !state.alreadyOpen)) throw new Error("OBS unavailable")
        }

        async disconnect() {
            this.emit("ConnectionClosed")
        }

        async call(request,args) {
            calls.push([request,structuredClone(args)])

            switch (request) {
                case "GetStreamStatus":
                    if (state.statusError) throw new Error("No stream status")
                    return { outputActive: state.streaming, outputReconnecting: state.reconnecting }
                case "GetRecordStatus":
                    return { outputActive: state.recording }
                case "GetVirtualCamStatus":
                    return { outputActive: !!state.virtualCamera }
                case "GetReplayBufferStatus":
                    return { outputActive: state.replay }
                case "StartReplayBuffer":
                    state.replay = true
                    return
                case "StopReplayBuffer":
                    if (state.stopError) throw new Error("Could not stop buffer")
                    state.replay = false
                    return
                case "GetLastReplayBufferReplay":
                    return { savedReplayPath: null }
                case "SaveReplayBuffer":
                    files.add(savedReplayPath)
                    this.emit("ReplayBufferSaved",{ savedReplayPath })
                    return
                case "CallVendorRequest":
                    if (!state.plugin) throw new Error("No shutdown plugin")
                    if (state.pluginCloses) closeOwned()
                    return
                default:
                    throw new Error(`Unexpected OBS request ${request}`)
            }
        }
    }

    const modules = {
        electron: { app: { getPath: key => linuxPaths[key] } },
        path: systemPath,
        "./log": { log: { write: (level,message) => logs.push([level,message]) } },
        "./savupload": { savupload: {
            upload: (_notify,_type,file,copy) => {
                uploads.push(file)
                playbackCopies.push(copy)
            },
            flush: () => state.pendingUploads
        } },
        "./savvideo": {
            saveLocalSdrCopy: async file => {
                sdrInputs.push(file)
                return state.encode ? state.encode(file) : { filePath: file + ".mp4" }
            }
        },
        "obs-websocket-js": { __esModule: true, default: MockObs, EventSubscription: { Outputs: 1 } },
        fs: {
            existsSync: filename => files.has(filename) || (platform === "win32" && /(?:obs64\.exe|config\.json)$/.test(filename)),
            mkdirSync: directory => directories.push(directory),
            renameSync: (source,target) => {
                moves.push([source,target])
                files.delete(source)
                files.add(target)
            },
            readdirSync: directory => {
                if (platform === "linux" && path.posix.dirname(directory) !== `${linuxObsRoot}/basic`) throw new Error("Unknown OBS directory")
                return systemPath.basename(directory) === "profiles"
                    ? profiles.map((_,index) => ({ name: `profile_${index}`, isDirectory: () => true }))
                    : collections.map((_,index) => ({ name: `${index}.json`, isFile: () => true }))
            },
            readFileSync: filename => {
                const basename = systemPath.basename(filename)
                if (basename === "config.json") return JSON.stringify({ server_enabled: true })
                if (basename === "basic.ini") {
                    const index = Number(systemPath.basename(systemPath.dirname(filename)).split("_")[1])
                    return `\uFEFF[General]\r\nName=${profiles[index]}\r\n[Output]\r\nMode=Advanced\r\n`
                }
                return JSON.stringify(collections[parseInt(basename,10)])
            }
        },
        child_process: {
            spawnSync: (command,args) => {
                probes.push([command,[...args]])
                if (platform === "linux") return { status: probeStatus === undefined ? (state.alreadyOpen || ownedChild ? 0 : 1) : probeStatus }
                assert.equal(command,"tasklist")
                return { status: 0, stdout: state.alreadyOpen || ownedChild ? '"obs64.exe","1000","Console","1","130,040 K"' : "INFO: No tasks are running" }
            },
            spawn: (command,args) => {
                processes.push([command,[...args]])
                const child = Object.assign(new EventEmitter(),{ pid: command === "taskkill" ? 1001 : 1000, unref() {} })
                child.kill = signal => {
                    signals.push([child.pid,signal])
                    queueMicrotask(closeOwned)
                    return true
                }
                if (command !== "taskkill") ownedChild = child
                queueMicrotask(() => {
                    child.emit("spawn")
                    if (command === "taskkill") closeOwned()
                })
                return child
            }
        }
    }

    const exports = {}
    vm.runInNewContext(code,{
        exports,
        require: id => Object.hasOwn(modules,id) ? modules[id] : require(id),
        process: { platform, env: {}, getuid: () => 1002 },
        setTimeout: (fn,delay) => setTimeout(fn,Math.min(delay,10)),
        clearTimeout
    },{ filename: file })
    return { trophyvideo: exports.trophyvideo, state, calls, processes, probes, signals, directories, moves, sdrInputs, uploads, playbackCopies, logs }
}

const commands = calls => calls.map(([request]) => request)

test("starts OBS with the SAN recorder profile and SAN Recorder scene, then closes without force",async () => {
    const { trophyvideo, state, calls, processes } = setup()
    state.replay = true
    await trophyvideo.setGameDetected(true)
    assert.match(processes[0][0],/obs64\.exe$/)
    assert.deepEqual(processes[0][1],["--profile","SAN recorder","--collection","Replay & Archive","--scene","SAN Recorder","--minimize-to-tray","--startreplaybuffer"])

    await trophyvideo.setGameDetected(false)
    await trophyvideo.shutdown()
    assert.ok(!commands(calls).includes("StartReplayBuffer"))
    assert.ok(commands(calls).includes("StopReplayBuffer"))
    assert.equal(calls.find(([request]) => request === "CallVendorRequest")[1].requestData.force,false)
    assert.equal(processes.length,1)
})

test("leaves an existing OBS session untouched even if the websocket initially fails",async () => {
    const { trophyvideo, state, calls, processes } = setup({ alreadyOpen: true, reachable: false })
    await trophyvideo.setGameDetected(true)
    await trophyvideo.shutdown()
    assert.deepEqual(processes,[])

    state.reachable = true
    state.streaming = true
    await trophyvideo.setGameDetected(true)
    await trophyvideo.shutdown()
    assert.ok(commands(calls).includes("GetReplayBufferStatus"))
    assert.ok(!commands(calls).includes("StopReplayBuffer"))
    assert.ok(!commands(calls).includes("CallVendorRequest"))
    assert.deepEqual(processes,[])
})

for (const platform of ["win32","linux"]) {
    for (const status of ["streaming","reconnecting","recording","statusError"]) {
        test(`${platform} does not stop OBS launched by SAN when ${status} is set`,async () => {
            const { trophyvideo, state, calls, processes, signals } = setup({ platform })
            await trophyvideo.setGameDetected(true)
            state[status] = true
            await trophyvideo.shutdown()
            assert.ok(!commands(calls).includes("StopReplayBuffer"))
            assert.ok(!commands(calls).includes("CallVendorRequest"))
            assert.deepEqual(signals,[])
            assert.equal(processes.length,1)
        })
    }
}

test("skips automatic OBS launch when the replay scene is missing or in multiple collections",async () => {
    for (const collections of [[streamingCollection],[recorderCollection,{ ...recorderCollection, name: "Duplicate" }]]) {
        const { trophyvideo, processes, logs } = setup({ collections })
        await trophyvideo.setGameDetected(true)
        assert.deepEqual(processes,[])
        assert.ok(logs.some(([level,message]) => level === "WARN" && message.includes("SAN Recorder")))
    }
})

test("does not launch OBS under the streaming profile if the recorder profile is missing or ambiguous",async () => {
    for (const profiles of [["kick streaming"],["SAN recorder","SAN recorder"]]) {
        const { trophyvideo, processes, logs } = setup({ profiles })
        await trophyvideo.setGameDetected(true)
        assert.deepEqual(processes,[])
        assert.ok(logs.some(([level,message]) => level === "WARN" && message.includes('"SAN recorder"')))
    }
})

test("asks Windows to close only the OBS instance SAN started if the plugin is unavailable",async () => {
    const { trophyvideo, state, processes } = setup()
    state.plugin = false
    await trophyvideo.setGameDetected(true)
    await trophyvideo.shutdown()
    assert.deepEqual(processes[1],["taskkill",["/PID","1000"]])
})

test("does not escalate if OBS stays open after accepting a shutdown request",async () => {
    const { trophyvideo, state, processes } = setup()
    state.pluginCloses = false
    await trophyvideo.setGameDetected(true)
    await trophyvideo.shutdown()
    assert.equal(processes.length,1)
})

test("Linux leaves OBS open while the virtual camera is active or the replay buffer cannot stop",async () => {
    for (const status of ["virtualCamera","stopError"]) {
        const { trophyvideo, state, signals } = setup({ platform: "linux" })
        await trophyvideo.setGameDetected(true)
        state[status] = true
        await trophyvideo.shutdown()
        assert.deepEqual(signals,[])
        assert.equal(state.replay,true)
    }
})

test("Linux starts native OBS with the recorder settings and sends SIGTERM only to its own idle process",async () => {
    const { trophyvideo, calls, processes, probes, signals } = setup({ platform: "linux" })
    await trophyvideo.setGameDetected(true)
    assert.deepEqual(probes,[["pgrep",["-u","1002","-x","obs"]]])
    assert.deepEqual(processes,[["/usr/bin/obs",["--profile","SAN recorder","--collection","Replay & Archive","--scene","SAN Recorder","--minimize-to-tray","--startreplaybuffer"]]])
    assert.ok(commands(calls).includes("StartReplayBuffer"))
    await trophyvideo.shutdown()
    assert.ok(commands(calls).includes("StopReplayBuffer"))
    assert.ok(!commands(calls).includes("CallVendorRequest"))
    assert.deepEqual(signals,[[1000,"SIGTERM"]])
    assert.equal(processes.length,1)
})

test("Linux skips launch when OBS is already running or pgrep cannot determine its status",async () => {
    for (const probeStatus of [0,2,null]) {
        const { trophyvideo, processes, probes, signals } = setup({ platform: "linux", reachable: false, probeStatus })
        await trophyvideo.setGameDetected(true)
        await trophyvideo.shutdown()
        assert.equal(probes.length,1)
        assert.deepEqual(processes,[])
        assert.deepEqual(signals,[])
    }
})

test("Linux saves immediate OBS replay events in the configured Videos directory without overwriting earlier clips",async () => {
    const { trophyvideo, state, calls, processes, signals, directories, moves, sdrInputs, logs } = setup({ platform: "linux", alreadyOpen: true })
    state.replay = true
    const notify = { istestnotification: true, type: "main", englishname: "Test Trophy" }
    await trophyvideo.capture(notify)
    await trophyvideo.capture(notify)
    await trophyvideo.shutdown()
    const destination = `${linuxPaths.videos}/trophies-videos/Steam Achievement Notifier - test`
    assert.deepEqual(logs.filter(([level]) => level === "ERROR"),[])
    assert.ok(directories.includes(destination))
    assert.deepEqual(moves,[
        [savedReplayPath,`${destination}/Test Trophy.mkv`],
        [savedReplayPath,`${destination}/Test Trophy (2).mkv`]
    ])
    assert.deepEqual(sdrInputs,moves.map(([,target]) => target))
    assert.ok(!commands(calls).includes("StopReplayBuffer"))
    assert.deepEqual(processes,[])
    assert.deepEqual(signals,[])
})

test("Linux pairs each upload with its own copy and drains pending work after an encoder failure",async () => {
    const { trophyvideo, state, moves, sdrInputs, uploads, playbackCopies, logs } = setup({ platform: "linux", alreadyOpen: true })
    state.replay = true
    const first = Promise.withResolvers()
    const second = Promise.withResolvers()
    const network = Promise.withResolvers()
    state.pendingUploads = network.promise
    const folder = `${linuxPaths.videos}/trophies-videos/Example - 101`
    const originals = [`${folder}/First.mkv`,`${folder}/Second.mkv`]
    state.encode = file => file === originals[0] ? first.promise : second.promise

    await trophyvideo.capture(trophy)
    await trophyvideo.capture({ ...trophy, englishname: "Second", apiname: "SECOND" })
    assert.deepEqual(moves.map(([,target]) => target),originals)
    assert.deepEqual(sdrInputs,[originals[0]])
    assert.deepEqual(uploads,originals)
    assert.ok(playbackCopies.every(copy => typeof copy.then === "function"))

    let exited = false
    const shutdown = trophyvideo.shutdown().then(() => { exited = true })
    first.reject(new Error("Encoder failed"))
    await new Promise(setImmediate)
    assert.ok(logs.some(([,message]) => message.includes("Encoder failed")))
    assert.deepEqual(sdrInputs,originals)
    assert.equal(exited,false)
    assert.equal(await playbackCopies[0],undefined)
    const copy = { filePath: `${folder}/Second (H.264 SDR) (2).mp4` }
    second.resolve(copy)
    assert.equal(await playbackCopies[1],copy)
    await new Promise(setImmediate)
    assert.equal(exited,false)
    network.resolve()
    await shutdown
    assert.equal(exited,true)
})

test("Windows sends the original replay to the uploader without creating local SDR copies",async () => {
    const { trophyvideo, moves, sdrInputs, uploads, playbackCopies } = setup({ alreadyOpen: true })
    await trophyvideo.capture(trophy)
    await trophyvideo.shutdown()
    assert.equal(moves.length,1)
    assert.deepEqual(uploads,[moves[0][1]])
    assert.deepEqual(playbackCopies,[undefined])
    assert.deepEqual(sdrInputs,[])
})
