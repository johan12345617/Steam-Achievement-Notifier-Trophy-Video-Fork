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

const setup = ({ alreadyOpen = false, reachable = true, collections = [streamingCollection,recorderCollection], profiles = ["kick streaming","SAN recorder"] } = {}) => {
    const calls = []
    const processes = []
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
                case "GetReplayBufferStatus":
                    return { outputActive: state.replay }
                case "StartReplayBuffer":
                    state.replay = true
                    return
                case "StopReplayBuffer":
                    state.replay = false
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
        electron: {},
        "./log": { log: { write: (level,message) => logs.push([level,message]) } },
        "./savupload": {},
        "obs-websocket-js": { __esModule: true, default: MockObs, EventSubscription: { Outputs: 1 } },
        fs: {
            existsSync: () => true,
            readdirSync: directory => path.basename(directory) === "profiles"
                ? profiles.map((_,index) => ({ name: `profile_${index}`, isDirectory: () => true }))
                : collections.map((_,index) => ({ name: `${index}.json`, isFile: () => true })),
            readFileSync: filename => {
                const basename = path.basename(filename)
                if (basename === "config.json") return JSON.stringify({ server_enabled: true })
                if (basename === "basic.ini") {
                    const index = Number(path.basename(path.dirname(filename)).split("_")[1])
                    return `\uFEFF[General]\r\nName=${profiles[index]}\r\n[Output]\r\nMode=Advanced\r\n`
                }
                return JSON.stringify(collections[parseInt(basename,10)])
            }
        },
        child_process: {
            spawnSync: command => {
                assert.equal(command,"tasklist")
                return { status: 0, stdout: state.alreadyOpen || ownedChild ? '"obs64.exe","1000","Console","1","130,040 K"' : "INFO: No tasks are running" }
            },
            spawn: (command,args) => {
                processes.push([command,[...args]])
                const child = Object.assign(new EventEmitter(),{ pid: command === "taskkill" ? 1001 : 1000, unref() {} })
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
        process: { env: {} },
        setTimeout: (fn,delay) => setTimeout(fn,Math.min(delay,10)),
        clearTimeout
    },{ filename: file })
    return { trophyvideo: exports.trophyvideo, state, calls, processes, logs }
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

for (const status of ["streaming","reconnecting","recording","statusError"]) {
    test(`does not stop OBS launched by SAN when ${status} is set`,async () => {
        const { trophyvideo, state, calls, processes } = setup()
        await trophyvideo.setGameDetected(true)
        state[status] = true
        await trophyvideo.shutdown()
        assert.ok(!commands(calls).includes("StopReplayBuffer"))
        assert.ok(!commands(calls).includes("CallVendorRequest"))
        assert.equal(processes.length,1)
    })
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
