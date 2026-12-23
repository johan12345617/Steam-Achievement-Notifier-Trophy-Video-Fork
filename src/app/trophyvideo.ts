import { app } from "electron"
import fs from "fs"
import path from "path"
import { ChildProcess, spawn, spawnSync } from "child_process"
import { once } from "events"
import OBSWebSocket, { EventSubscription } from "obs-websocket-js"
import { log } from "./log"
import { savupload } from "./savupload"
import { saveLocalSdrCopy, type LocalPlaybackCopy } from "./savvideo"

interface ObsWebSocketConfig {
    auth_required?: boolean
    server_enabled?: boolean
    server_password?: string
    server_port?: number
}

const linux = process.platform === "linux"
const obsRoot = path.join(linux ? app.getPath("appData") : process.env.APPDATA || "","obs-studio")
const obsConfigPath = path.join(obsRoot,"plugin_config","obs-websocket","config.json")
const obsCollectionsPath = path.join(obsRoot,"basic","scenes")
const obsProfilesPath = path.join(obsRoot,"basic","profiles")
const obsReplayScene = "SAN Recorder"
const obsReplayProfile = "SAN recorder"
const obsCandidatePaths = linux ? ["/usr/bin/obs","/usr/local/bin/obs"] : [
    "C:/Program Files/obs-studio/bin/64bit/obs64.exe",
    "C:/Program Files (x86)/obs-studio/bin/64bit/obs64.exe",
    path.join(process.env.LOCALAPPDATA || "","Programs","obs-studio","bin","64bit","obs64.exe")
]
const obsLaunchTimeoutMs = 30000
const obsLaunchPollMs = 1000
const obsShutdownGraceMs = 5000
const obsShutdownTimeoutMs = 10000
const obsStatusTimeoutMs = 3000

let obs: OBSWebSocket | null = null
let warmupPromise: Promise<boolean> | null = null
let captureQueue: Promise<void> = Promise.resolve()
let sdrQueue: Promise<LocalPlaybackCopy | undefined> = Promise.resolve(undefined)
let lifecycleQueue: Promise<void> = Promise.resolve()
let launchedObs: ChildProcess | null = null
let replayBufferOwner: OBSWebSocket | null = null
let gameDetected = false
let shutdownTimer: NodeJS.Timeout | null = null
const warned = new Set<string>()

const warnOnce = (key: string,msg: string) => {
    if (warned.has(key))
        return

    warned.add(key)
    log.write("WARN",msg)
}

const sleep = async (ms: number) => await new Promise(resolve => setTimeout(resolve,ms))

const replaySaveDelayMs = (notify: Notify): number => {
    const displayTimeMs = Math.round(((notify.customisation?.displaytime || 0) * 1000) + 1000)
    return Math.max(10000,displayTimeMs)
}

const sanitisePathPart = (value: string | null | undefined,fallback: string): string => {
    const cleaned = (value || fallback)
        .replace(/[<>:"/\\|?*\u0000-\u001F]/g," ")
        .replace(/\s+/g," ")
        .trim()
        .replace(/[. ]+$/g,"")

    return cleaned || fallback
}

const readObsConfig = (): ObsWebSocketConfig | null => {
    try {
        return fs.existsSync(obsConfigPath) ? JSON.parse(fs.readFileSync(obsConfigPath,"utf8")) as ObsWebSocketConfig : null
    } catch (err) {
        log.write("ERROR",`Unable to read OBS websocket config from "${obsConfigPath}": ${err}`)
        return null
    }
}

const findReplayCollection = (): string | null => {
    const matches = new Set<string>()

    try {
        for (const entry of fs.readdirSync(obsCollectionsPath,{ withFileTypes: true })) {
            if (!entry.isFile() || !entry.name.toLowerCase().endsWith(".json")) continue

            try {
                const collection = JSON.parse(fs.readFileSync(path.join(obsCollectionsPath,entry.name),"utf8"))
                if (typeof collection?.name !== "string" || !collection.name.trim()) continue

                const hasScene = Array.isArray(collection.scene_order) && collection.scene_order.some((scene: { name?: string } | null) => scene?.name === obsReplayScene)
                const hasSceneSource = Array.isArray(collection.sources) && collection.sources.some((source: { id?: string, name?: string } | null) => source?.id === "scene" && source.name === obsReplayScene)
                if (hasScene || hasSceneSource) matches.add(collection.name)
            } catch (err) {
                warnOnce(`obs-collection-${entry.name}`,`Unable to read OBS scene collection file "${entry.name}": ${err}`)
            }
        }
    } catch (err) {
        warnOnce("obs-collections-unavailable",`Unable to read OBS scene collections: ${err}`)
        return null
    }

    if (matches.size === 1) return matches.values().next().value ?? null

    warnOnce("obs-replay-collection",matches.size
        ? `OBS was not started because "${obsReplayScene}" appears in more than one scene collection.`
        : `OBS was not started because no scene collection contains "${obsReplayScene}". Create and save that scene in OBS first.`)
    return null
}

const getObsProfileName = (ini: string): string | null => {
    let inGeneral = false
    for (const line of ini.split(/\r?\n/)) {
        const value = line.trim()
        if (value.startsWith("[")) {
            if (inGeneral) break
            inGeneral = value === "[General]"
        } else if (inGeneral) {
            const name = /^Name\s*=\s*(.+)$/.exec(value)
            if (name) return name[1]
        }
    }
    return null
}

const hasReplayProfile = (): boolean => {
    let matches = 0
    try {
        for (const entry of fs.readdirSync(obsProfilesPath,{ withFileTypes: true })) {
            if (!entry.isDirectory()) continue
            try {
                const ini = fs.readFileSync(path.join(obsProfilesPath,entry.name,"basic.ini"),"utf8")
                if (getObsProfileName(ini) === obsReplayProfile) matches++
            } catch (err) {
                if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err
            }
        }
    } catch (err) {
        warnOnce("obs-profiles-unavailable",`Unable to check OBS profiles: ${err}`)
        return false
    }

    if (matches === 1) return true
    warnOnce("obs-replay-profile",matches
        ? `OBS was not started because multiple profiles are named "${obsReplayProfile}".`
        : `OBS was not started because the "${obsReplayProfile}" profile is missing. Create it in OBS first.`)
    return false
}

const isObsRunning = (): boolean | null => {
    try {
        if (linux) {
            const { status } = spawnSync("pgrep",["-u",String(process.getuid!()),"-x","obs"],{ stdio: "ignore" })
            return status === 0 ? true : status === 1 ? false : null
        }

        const result = spawnSync("tasklist",["/FI","IMAGENAME eq obs64.exe","/FO","CSV","/NH"],{
            encoding: "utf8",
            windowsHide: true
        })

        if (result.status !== 0) return null

        return /^\s*"obs64\.exe",/im.test(result.stdout)
    } catch {
        return null
    }
}

const launchObs = async (): Promise<ChildProcess | null> => {
    const obsPath = obsCandidatePaths.find(candidate => fs.existsSync(candidate))
    if (!obsPath) {
        warnOnce("obs-not-installed","OBS executable not found in the usual install locations.")
        return null
    }

    const collection = findReplayCollection()
    if (!collection || !hasReplayProfile()) return null

    try {
        const child = spawn(obsPath,["--profile",obsReplayProfile,"--collection",collection,"--scene",obsReplayScene,"--minimize-to-tray","--startreplaybuffer"],{
            cwd: path.dirname(obsPath),
            detached: true,
            stdio: "ignore",
            windowsHide: true
        })

        await once(child,"spawn")
        launchedObs = child
        child.once("exit",() => {
            if (launchedObs === child) launchedObs = null
        })
        child.unref()
        log.write("INFO",`Started OBS with profile "${obsReplayProfile}" and scene "${obsReplayScene}" in collection "${collection}"`)
        return child
    } catch (err) {
        log.write("ERROR",`Unable to start OBS from "${obsPath}": ${err}`)
        return null
    }
}

const connectObs = async (launchIfMissing = true): Promise<OBSWebSocket | null> => {
    if (obs)
        return obs

    const config = readObsConfig()

    if (!config) {
        warnOnce("obs-config-missing",`OBS websocket config not found at "${obsConfigPath}"`)
        return null
    }

    if (!config.server_enabled) {
        warnOnce("obs-websocket-disabled",`OBS websocket server is disabled. Enable it in OBS via Tools > WebSocket Server Settings to save trophy videos automatically.`)
        return null
    }

    const address = `ws://127.0.0.1:${config.server_port || 4455}`
    const password = config.auth_required ? config.server_password || "" : undefined

    const connect = async () => {
        const client = new OBSWebSocket()
        client.on("ConnectionClosed",() => {
            if (obs === client) obs = null
            if (replayBufferOwner === client) replayBufferOwner = null
            log.write("WARN","OBS websocket connection closed")
        })

        await client.connect(address,password,{
            eventSubscriptions: EventSubscription.Outputs
        })

        obs = client
        log.write("INFO",`Connected to OBS websocket on ${address}`)
        return client
    }

    try {
        return await connect()
    } catch (err) {
        log.write("WARN",`Unable to connect to OBS websocket on ${address}: ${err}`)

        if (!launchIfMissing) {
            warnOnce("obs-connect-failed",`OBS is not reachable on ${address}. Ensure OBS is installed and running, or enable its websocket server.`)
            return null
        }

        const running = isObsRunning()
        if (running !== false) {
            warnOnce("obs-running-unreachable",running
                ? "OBS is already open but its websocket is unreachable. Leaving the running OBS session untouched."
                : "Could not check for a running OBS instance. Skipping automatic OBS launch.")
            return null
        }

        const child = await launchObs()
        if (!child) return null

        const start = Date.now()

        while (launchedObs === child && (Date.now() - start) < obsLaunchTimeoutMs) {
            await sleep(obsLaunchPollMs)
            if (launchedObs !== child) break

            try {
                return await connect()
            } catch {
                // Keep polling until OBS finishes startup or timeout is reached.
            }
        }

        warnOnce("obs-connect-retry-failed","OBS websocket did not become available after SAN launched OBS.")
        return null
    }
}

const disconnectObs = async () => {
    if (!obs)
        return

    const client = obs
    obs = null
    if (replayBufferOwner === client) replayBufferOwner = null

    try {
        await client.disconnect()
    } catch (err) {
        log.write("WARN",`Unable to disconnect OBS websocket cleanly: ${err}`)
    }
}

const waitForObsProcessExit = async (child: ChildProcess): Promise<boolean> => {
    if (launchedObs !== child) return true

    return await new Promise(resolve => {
        const onExit = () => {
            clearTimeout(timeout)
            resolve(true)
        }
        const timeout = setTimeout(() => {
            child.off("exit",onExit)
            resolve(false)
        },obsShutdownTimeoutMs)

        child.once("exit",onExit)
    })
}

const obsOutputsIdle = async (client: OBSWebSocket): Promise<boolean> => {
    let timer: NodeJS.Timeout | undefined
    try {
        const [stream,recording,camera] = await Promise.race([
            Promise.all([
                client.call("GetStreamStatus"),
                client.call("GetRecordStatus"),
                linux ? client.call("GetVirtualCamStatus") : { outputActive: false }
            ]),
            new Promise<never>((_,reject) => {
                timer = setTimeout(() => reject(new Error("OBS output status timed out")),obsStatusTimeoutMs)
            })
        ])
        if (stream.outputActive === false && stream.outputReconnecting === false && recording.outputActive === false && camera.outputActive === false) return true

        log.write("INFO","Leaving OBS running because an output is active")
    } catch (err) {
        log.write("WARN",`Leaving OBS running because its output status could not be checked: ${err}`)
    } finally {
        clearTimeout(timer)
    }
    return false
}

const stopLaunchedObs = async (client: OBSWebSocket,child: ChildProcess) => {
    const pid = child.pid
    if (!pid) return

    const stillManaged = () => launchedObs === child && !gameDetected
    const mayClose = async () => stillManaged() && await obsOutputsIdle(client) && stillManaged()
    if (linux) {
        if (!await mayClose()) return

        // OBS handles SIGTERM by saving and quitting, including when minimized to the tray.
        if (child.kill("SIGTERM")) {
            log.write("INFO",`Requested OBS shutdown via SIGTERM for process ${pid}`)
            if (!await waitForObsProcessExit(child)) log.write("WARN",`OBS process ${pid} did not close. Leaving it running.`)
        }
        return
    }

    let lastError: unknown

    for (const vendorName of ["shutdown-plugin","obs-shutdown-plugin"]) {
        if (!await mayClose()) return

        try {
            await client.call("CallVendorRequest",{
                vendorName,
                requestType: "shutdown",
                requestData: {
                    reason: "Requested by Steam Achievement Notifier trophy video helper",
                    support_url: "https://github.com/norihiro/obs-shutdown-plugin/issues",
                    force: false
                }
            })
        } catch (err) {
            lastError = err
            continue
        }

        log.write("INFO",`Requested OBS shutdown via ${vendorName} for process ${pid}`)
        if (!await waitForObsProcessExit(child)) log.write("WARN",`OBS process ${pid} did not close after the plugin request. Leaving it running.`)
        return
    }

    if (!await mayClose()) return
    log.write("WARN",`Unable to shut down OBS via shutdown-plugin: ${lastError}. Requesting a normal Windows close.`)

    try {
        const closer = spawn("taskkill",["/PID",`${pid}`],{
            detached: true,
            stdio: "ignore",
            windowsHide: true
        })
        await once(closer,"spawn")
        closer.unref()
        if (!await waitForObsProcessExit(child)) log.write("WARN",`OBS process ${pid} did not close after the Windows request. Leaving it running.`)
    } catch (err) {
        log.write("WARN",`Unable to close OBS process ${pid}: ${err}`)
    }
}

const ensureReplayBufferReady = async (): Promise<boolean> => {
    if (warmupPromise)
        return warmupPromise

    warmupPromise = (async () => {
        try {
            const client = await connectObs()
            if (!client) return false

            const { outputActive } = await client.call("GetReplayBufferStatus") as { outputActive?: boolean }
            if (!outputActive) {
                await client.call("StartReplayBuffer")
                replayBufferOwner = client
                log.write("INFO","Started OBS replay buffer")
                await sleep(1000)
            }

            return true
        } catch (err) {
            log.write("ERROR",`Unable to prepare OBS replay buffer: ${err}`)
            return false
        } finally {
            warmupPromise = null
        }
    })()

    return warmupPromise
}

const stopManagedObs = async () => {
    log.write("INFO","Stopping managed OBS lifecycle")
    await captureQueue.catch(() => undefined)
    if (gameDetected) return

    try {
        const child = launchedObs
        const client = obs || (child && await connectObs(false))
        if (!client) {
            if (child) log.write("WARN","Leaving OBS running because its websocket is unavailable")
            return
        }

        if (replayBufferOwner === client || (child && launchedObs === child)) {
            if (!await obsOutputsIdle(client) || gameDetected) return

            try {
                const { outputActive } = await client.call("GetReplayBufferStatus")
                if (outputActive && !gameDetected) {
                    await client.call("StopReplayBuffer")
                    log.write("INFO","Stopped OBS replay buffer started by trophy video helper")
                }
            } catch (err) {
                log.write("WARN",`Unable to stop OBS replay buffer cleanly: ${err}`)
                if (linux) return
            }
        }

        if (child) await stopLaunchedObs(client,child)
    } finally {
        if (!gameDetected) await disconnectObs()
    }
}

const clearShutdownTimer = () => {
    if (!shutdownTimer)
        return

    clearTimeout(shutdownTimer)
    shutdownTimer = null
}

const refreshLifecycle = async () => {
    if (gameDetected) {
        clearShutdownTimer()
        log.write("INFO","Keeping OBS ready for an active game")
        await ensureReplayBufferReady()
        return
    }

    if (shutdownTimer)
        return

    log.write("INFO",`Scheduling OBS shutdown in ${Math.round(obsShutdownGraceMs / 1000)}s`)
    shutdownTimer = setTimeout(() => {
        shutdownTimer = null
        lifecycleQueue = lifecycleQueue
            .then(async () => {
                if (gameDetected) {
                    log.write("INFO","OBS shutdown cancelled because a game is active")
                    return
                }

                await stopManagedObs()
            })
            .catch(err => log.write("ERROR",`Unable to shut down OBS after grace period: ${err}`))
    },obsShutdownGraceMs)
}

const getLastReplayPath = async (client: OBSWebSocket): Promise<string | null> => {
    try {
        const { savedReplayPath } = await client.call("GetLastReplayBufferReplay") as { savedReplayPath?: string }
        return savedReplayPath || null
    } catch {
        return null
    }
}

const saveReplay = async (client: OBSWebSocket,previousPath: string | null): Promise<string> => {
    return await new Promise<string>((resolve,reject) => {
        const timer = setTimeout(() => {
            cleanup()
            reject(new Error("Timed out waiting for OBS replay save"))
        },15000)

        const cleanup = () => {
            clearTimeout(timer)
            client.off("ReplayBufferSaved",handler)
        }

        const handler = ({ savedReplayPath }: { savedReplayPath: string }) => {
            if (!savedReplayPath || savedReplayPath === previousPath)
                return

            cleanup()
            resolve(savedReplayPath)
        }

        client.on("ReplayBufferSaved",handler)
        // A fast save can emit ReplayBufferSaved before the WebSocket request resolves.
        client.call("SaveReplayBuffer").catch(err => {
            cleanup()
            reject(err)
        })
    })
}

const ensureUniquePath = (targetPath: string): string => {
    if (!fs.existsSync(targetPath))
        return targetPath

    const parsed = path.parse(targetPath)
    let suffix = 2

    while (true) {
        const candidate = path.join(parsed.dir,`${parsed.name} (${suffix})${parsed.ext}`)
        if (!fs.existsSync(candidate))
            return candidate

        suffix++
    }
}

const moveReplayFile = async (sourcePath: string,targetPath: string): Promise<string> => {
    const finalTargetPath = ensureUniquePath(targetPath)
    fs.mkdirSync(path.dirname(finalTargetPath),{ recursive: true })

    let lastErr: unknown = null

    for (let attempt = 1; attempt <= 5; attempt++) {
        try {
            fs.renameSync(sourcePath,finalTargetPath)
            log.write("INFO",`Moved trophy replay to "${finalTargetPath}"`)
            return finalTargetPath
        } catch (err) {
            lastErr = err
            await sleep(400 * attempt)
        }
    }

    try {
        fs.copyFileSync(sourcePath,finalTargetPath)
        fs.rmSync(sourcePath,{ force: true })
        log.write("INFO",`Copied trophy replay to "${finalTargetPath}" after rename retries failed`)
        return finalTargetPath
    } catch (err) {
        lastErr = err
    }

    throw lastErr instanceof Error ? lastErr : new Error(`${lastErr}`)
}

const targetReplayPath = (notify: Notify,sourcePath: string): string => {
    const root = path.join(app.getPath("videos"),"trophies-videos")
    const gameFolder = notify.istestnotification
        ? "Steam Achievement Notifier - test"
        : `${sanitisePathPart(notify.gamename,"Unknown Game")} - ${notify.appid}`
    const fileStem = sanitisePathPart(
        notify.istestnotification
            ? (notify.englishname || `${notify.type.toUpperCase()} TEST NOTIFICATION`)
            : (notify.englishname || notify.name || notify.apiname || "Achievement"),
        "Achievement"
    )
    const extension = path.extname(sourcePath) || ".mp4"

    return path.join(root,gameFolder,`${fileStem}${extension}`)
}

const shouldCapture = (notify: Notify): boolean => {
    if (notify.istestnotification)
        return ["main","semi","rare","plat"].includes(notify.type)

    return notify.unlocked
        && !!notify.appid
        && !!notify.gamename
        && !!notify.englishname
        && ["main","semi","rare","plat"].includes(notify.type)
}

const captureReplay = async (notify: Notify) => {
    if (!shouldCapture(notify))
        return

    const ready = await ensureReplayBufferReady()
    if (!ready)
        return

    const client = await connectObs()
    if (!client)
        return

    const delayMs = replaySaveDelayMs(notify)
    log.write("INFO",`Waiting ${Math.round(delayMs / 1000)}s before saving replay for "${notify.englishname || notify.name || notify.apiname}"`)
    await sleep(delayMs)

    const previousPath = await getLastReplayPath(client)
    const replayPath = await saveReplay(client,previousPath)

    if (!fs.existsSync(replayPath))
        throw new Error(`OBS reported replay path "${replayPath}", but the file does not exist`)

    const finalReplayPath = await moveReplayFile(replayPath,targetReplayPath(notify,replayPath))
    if (linux) {
        // Keep encoding off the capture queue so the next unlock can save its replay on time.
        sdrQueue = sdrQueue
            .then(async () => {
                const copy = await saveLocalSdrCopy(finalReplayPath)
                log.write("INFO",`Saved SDR playback copy to "${copy.filePath}"`)
                return copy
            })
            .catch(err => {
                log.write("WARN",`Kept original replay "${finalReplayPath}". Unable to save SDR copy: ${err}`)
                return undefined
            })
    }
    savupload.upload(notify,"video",finalReplayPath,linux ? sdrQueue : undefined)
}

export const trophyvideo = {
    setGameDetected: async (value: boolean) => {
        if (gameDetected === value)
            return

        gameDetected = value
        log.write("INFO",`OBS game-detection lifecycle set to ${value}`)

        lifecycleQueue = lifecycleQueue
            .then(async () => await refreshLifecycle())
            .catch(err => log.write("ERROR",`Unable to update OBS game-detection lifecycle: ${err}`))

        await lifecycleQueue
    },
    shutdown: async () => {
        gameDetected = false
        clearShutdownTimer()

        lifecycleQueue = lifecycleQueue
            .then(async () => await stopManagedObs())
            .catch(err => log.write("ERROR",`Unable to shut down OBS lifecycle cleanly: ${err}`))

        await lifecycleQueue
        await sdrQueue
        await savupload.flush()
    },
    capture: async (notify: Notify) => {
        captureQueue = captureQueue
            .then(async () => await captureReplay(notify))
            .catch(err => log.write("ERROR",`Unable to save trophy replay for "${notify.englishname || notify.name}": ${err}`))

        await captureQueue
    }
}
