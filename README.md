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

Saved clips go to:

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

## Requirements

- Windows
- OBS Studio installed
- OBS WebSocket server enabled
- OBS Replay Buffer enabled
- a Replay Buffer length set in OBS
- a scene that captures what you want to save
- for clean automatic OBS shutdown without crash/safe-mode popups: install the [Shutdown Plugin](https://github.com/noris-plugins-for-obs/shutdown-plugin/releases/tag/0.3.0)

If you want the popup itself inside the video, use SAN's `Stream Notifications` window as an OBS source.

## Recommended OBS Setup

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
4. Install the OBS Shutdown Plugin if you want clean automatic OBS exit.
5. Start SAN.
6. Launch a tracked game.
7. Unlock an achievement.
8. Check `%USERPROFILE%\Videos\trophies-videos`.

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
