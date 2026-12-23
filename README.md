<p align="center">
<img width="75%" src="./img/santextlogo.svg">
</p>

# Steam Achievement Notifier Trophy Video Fork

This repository is a custom fork of **Steam Achievement Notifier** focused on one extra goal:

- save an OBS replay clip automatically when a Steam or RetroAchievements achievement unlocks
- I tried steam and game bar recorded but that apps doesnt record the SAN notification , so thats why use obs
- The obs replay buffer has a hit on the gpu so if u have a weak gpu maybe can impact performance of the game
- start OBS with the `SAN recorder` profile and `SAN Recorder` scene for a tracked game, then close that OBS instance when the game ends if OBS is not streaming or recording

The original project is here:

- [SteamAchievementNotifier/SteamAchievementNotifier](https://github.com/SteamAchievementNotifier/SteamAchievementNotifier)

This fork is not the official upstream project. It builds on top of it.

The current base is SAN 2.0.1. Steam tracking uses the local achievement stats files that Steam writes, so games without these files are not tracked for replay capture.

## What This Fork Adds

- OBS Replay Buffer integration on achievement unlock
- automatic saving of replay clips into per-game folders
- filenames based on the achievement name
- optional capture of the SAN stream notification inside OBS recordings
- OBS auto-start and auto-close around tracked game sessions
- automatic H.264 playback copies for Steam Achievements Viewer, encoded locally

SAN uses the operating system's Videos directory and adds `trophies-videos`. It preserves the recording extension from OBS. Repeated names receive a number such as `(2)`.

On Linux, the default path for an MP4 replay is `~/Videos/trophies-videos/<game name - appid>/<achievement name>.mp4`. Use `xdg-user-dir VIDEOS` to check the configured directory. Test clips use the `Steam Achievement Notifier - test` subfolder.

On Windows, the default path is

`%USERPROFILE%\Videos\trophies-videos\<game name - appid>\<achievement name>.mp4`

Example:

`C:\Users\<you>\Videos\trophies-videos\God of War - 1593500\Off The Record.mp4`

## Current Behavior

When a supported Steam or RetroAchievements achievement unlocks, this fork:

1. waits long enough for the trophy popup to appear on screen
2. asks OBS to save the Replay Buffer
3. moves the newest replay into the `trophies-videos` folder structure

Test notifications are also supported and are saved under:

`%USERPROFILE%\Videos\trophies-videos\Steam Achievement Notifier - test`

## Native Linux setup

1. Install native OBS Studio and `pgrep`. On CachyOS, use `sudo pacman -S --needed obs-studio procps-ng`. SAN checks `/usr/bin/obs` and `/usr/local/bin/obs` and reads the OBS configuration under `$XDG_CONFIG_HOME/obs-studio` (usually `~/.config/obs-studio`).
2. Create the profile `SAN recorder` and a single scene named `SAN Recorder`. Enable the authenticated WebSocket server in OBS, turn on Replay Buffer, and choose the length and recording format.
3. On Wayland, add Screen Capture (PipeWire), select the display in the desktop prompt and save the selection if available. Add Audio Output Capture for desktop sound. Check the preview before closing OBS. Native Linux OBS handles shutdown without the Windows plugin.
4. With Node.js 24 and npm installed, run `npm ci`, `npm run test:obs`, `npm run test:sav` and `npm run linux -- --publish never`. Run the AppImage in `_release/` and send a test notification.

For a 4K60 SDR desktop, set the OBS base and output resolution to 3840 × 2160 and the frame rate to 60. In Advanced video settings, use NV12, Rec. 709 and Partial range. Choose AV1 in MP4 with a 60-second replay buffer if the GPU supports it.

### Local playback copies on Linux

SAN keeps each new OBS replay unchanged and saves an H.264 MP4 beside it. For example, `Voyager.mp4` gets a companion named `Voyager (H.264 SDR).mp4`. This also works with test notifications. Existing files are never replaced, and SAN does not scan past trophies for conversion.

Local copies use up to 1920 × 1080 at 60 fps, H.264 High Level 4.2, SDR Rec. 709 and stereo AAC when audio is available. The converter keeps lower source frame rates, preserves aspect ratio and tone maps only HDR sources. It runs one job at a time, tries NVIDIA NVENC first and falls back to libx264. New replays can save during conversion. A normal SAN exit waits for pending copies. If conversion fails, the original stays in place and SAN logs a warning.

Install FFmpeg and ffprobe with the filters listed below to generate local copies. Linux keeps trophy videos and screenshots local by default. To enable automatic uploads of new eligible captures to Steam Achievements Viewer, close SAN and set `"savuploads": true` in `~/.local/share/Steam Achievement Notifier (V2.0)/config.json`. Launching SAN with `SAV_UPLOADS=1` or `SAV_UPLOADS=0` overrides the saved preference for that session. Test clips stay local.

## Compatible playback in Steam Achievements Viewer

With uploads enabled, SAN sends the unchanged OBS replay first. When the Viewer offers a playback upload, SAN attaches an H.264 High Level 4.2 MP4 at up to 1920 × 1080 and 60 fps, with an 8 Mbps video rate limit, SDR Rec. 709 and stereo AAC when audio is present. Linux uploads the exact local playback copy. Windows encodes a temporary copy with the same settings and removes it after the upload attempt. Test notifications stay local and screenshots skip the encoder.

The updated Viewer accepts signed SAN originals up to 1 GiB and playback copies up to 100 MiB. Both files upload directly to storage. If the original exceeds the server limit, the Viewer cannot accept either file. On Linux both files remain local. A normal SAN exit waits for pending conversions and uploads.

Install FFmpeg and ffprobe on the PC running SAN. Use a full build with `zscale`, `tonemap`, `libx264` and optionally `h264_nvenc`. Restart SAN after changing your PATH. You can also set `SAV_FFMPEG_PATH` and `SAV_FFPROBE_PATH` to the full executable paths. The packaged app uses these same tools. An older Viewer backend, missing encoder or failed conversion leaves a successfully uploaded original available. SAN logs a warning if the Viewer does not offer a second upload.

The default API is `https://johanstuff.tikraq.pe/api`. Override it with `SAV_API_BASE` or `SAV_API_URL`. The backend signs the upload for the original's ETag. SAN needs no R2 credentials. For AV1 in MP4, use a recent ffprobe that reports the complete `mime_codec_string` so the viewer can check device support for the actual stream. Without that data the viewer defaults to H.264 when available.

Run the encoder locally from this repository to test a clip or to use the same encoder in the viewer's backfill tool.

```powershell
npm run test:sav
node dist/app/savvideo.js "C:\Clips\Voyager.mp4" "C:\Clips\Voyager-1080p.mp4"
```

The command prints a JSON object containing the original AV1 stream description when known. It creates the output only after validation, leaves existing files untouched, and performs no uploads.

## Requirements

- Windows or x86-64 Linux
- OBS Studio installed
- OBS WebSocket server enabled
- OBS Replay Buffer enabled
- a Replay Buffer length set in OBS
- a scene that captures what you want to save
- on Windows, for automatic OBS shutdown without crash/safe-mode popups, install the [Shutdown Plugin](https://github.com/noris-plugins-for-obs/shutdown-plugin/releases/tag/0.3.0)

If you want the popup itself inside the video, use SAN's `Stream Notifications` window as an OBS source.

## Recommended Windows OBS Setup

For full-screen desktop capture:

- create an OBS profile named `SAN recorder` for the replay settings
- name the replay scene `SAN Recorder` and keep that name in only one OBS scene collection
- add a `Display Capture` source
- enable `Replay Buffer`
- set your preferred replay length and quality
- if you want SAN to close OBS cleanly when the game ends, install the `obs31` shutdown-plugin build for OBS 31.1+ / OBS 32 and make sure OBS loads `shutdown-plugin.dll`

For capturing the SAN popup in the saved video:

- enable `Stream Notifications` in SAN
- add that SAN window as an OBS `Window Capture` source
- place it above `Display Capture`
- capture the transparent SAN window directly in OBS

## Important Notes

- when SAN starts OBS, it selects the `SAN recorder` profile and the `SAN Recorder` scene in its collection, regardless of OBS's last selections
- if OBS is already open, SAN uses its current profile and scene and does not close that instance
- when the game ends, SAN only closes OBS if SAN started it and OBS confirms it is not streaming or recording
- a missing or duplicate recorder profile or scene prevents automatic OBS launch with the wrong settings
- replay clips cover achievement unlocks and whole-game completion, not SAN 2.0's separate achievement-set completion notifications
- this fork is tailored around OBS-based capture, not Steam Game Recording

## Installation

Use this fork the same way you would use the upstream app, but with OBS configured first.

Basic flow:

1. Install and set up OBS.
2. Enable OBS WebSocket.
3. Enable Replay Buffer.
4. On Windows, install the OBS Shutdown Plugin if you want clean automatic OBS exit.
5. Start SAN.
6. Launch a tracked game.
7. Unlock an achievement.
8. Check the `trophies-videos` folder in your Videos directory.

## Shutdown Plugin

This fork supports the OBS shutdown plugin so it can ask OBS to exit cleanly after the tracked game closes.

- Plugin project: [noris-plugins-for-obs/shutdown-plugin](https://github.com/noris-plugins-for-obs/shutdown-plugin)
- For OBS `32.1.1`, use the `obs31` Windows build from the plugin release page
- If the plugin is missing, SAN requests a normal Windows close without force-quitting OBS

When the plugin is loaded correctly, SAN should log that it requested OBS shutdown through `shutdown-plugin` instead of using the fallback path.

## Upstream Project

The upstream project still contains the main app, original documentation, wiki, and credits:

- [Original Repository](https://github.com/SteamAchievementNotifier/SteamAchievementNotifier)
- [Original Wiki](https://github.com/SteamAchievementNotifier/SteamAchievementNotifier/wiki)

If you want the base notification app without this trophy-video behavior, use the original project instead.

## Credits

This fork is based on the work of the original **Steam Achievement Notifier** project and its contributors.

Upstream credits and dependencies are documented here:

- [Original README](https://github.com/SteamAchievementNotifier/SteamAchievementNotifier)
