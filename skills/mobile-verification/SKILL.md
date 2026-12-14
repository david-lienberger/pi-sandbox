---
name: mobile-verification
description: Look at and drive a running iOS Simulator or Android Emulator on the user's Mac through the pis mobile bridge. Use after changing a mobile app's UI or behaviour, and when asked to check how an app screen looks. Needs `pis --mobile`. Pis sandbox only.
---

# Mobile verification

A mobile change is done when you have **seen** the screen and the device log is clean, not when the code compiles.

## Sandbox facts

- The bridge exists only when the user started `pis --mobile` (observe: devices, screenshot, logs, ui) or `pis --mobile-interact` (also tap, type, open-url). If `scripts/mobile.sh devices` says there is no bridge, stop and ask the user to restart with the flag. Do not look for another way to reach the host.
- **You cannot build, install or launch the app.** `xcodebuild`, `gradlew installDebug`, `simctl install` and Metro stay on the host. Ask the user to build and start the app, then say when it is on screen.
- Only simulators and emulators are reachable. Physical Android devices are hidden unless the user enabled them on the host.
- `open-url` accepts only the app schemes the user allowed on the host (`urlSchemes` in `devices`). Web URLs are always refused. Do not try to open web pages on the device.
- Only `claude-*` and `gpt-*` models can read images. On any other model, rely on logs and say that nothing was seen.
- A 403 is a boundary the user set. Report it, do not retry another way.

## Host prerequisites

The user sets these up on the Mac, in a normal terminal outside `pis`. You cannot run `xcode-select`, `brew` or `xcrun` from the sandbox. When `devices` or a command shows one of these errors, give the user the matching fix, then ask them to restart `pis --mobile` (the bridge finds its tools only at startup):

| Error | Fix on the Mac |
|---|---|
| iOS: `xcrun exited with 72` or `unable to find utility "simctl"` | Xcode is installed but the Command Line Tools are selected: `sudo xcode-select -s /Applications/Xcode.app/Contents/Developer`, or per session `DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer pis --mobile`. Check with `xcrun simctl list devices booted`. |
| iOS `ui`/tap/type: 501 `idb is not installed` | `brew trust --formula facebook/fb/idb-companion`, `brew install facebook/fb/idb-companion`, `pipx install fb-idb`. This is third-party software on the host, so the user decides. Check with `idb list-targets`. |
| Android: `adb is not available on the host` | Android SDK platform-tools with `adb` on PATH. Ignore this if the user only wants iOS. |
| `open-url`: 403 `scheme ... is not allowed` | Start with `PIS_MOBILE_URL_SCHEMES="theirapp" pis --mobile-interact`. Web URLs stay refused. |
| `interact` is false, tap/type return 403 | Restart with `pis --mobile-interact` (not possible with `--plan`). |

## Loop

1. **Find the device.** `scripts/mobile.sh devices` prints booted simulators, emulators, `interact` and `urlSchemes`. With several devices of one platform, pass the `deviceId` to every command.
2. **Read the screen.** `scripts/mobile.sh ui ios --brief` (or `android`) prints one line per element: `* x,y  Label  #id` (`*` = tappable, `-` = static text, `x,y` = tap center). It is cheap, works on models that cannot read images, and needs only `--mobile`. Use it to check text, labels and which controls exist, and as the way to navigate.
3. **Look** only when appearance matters (layout, colours, spacing, safe areas, images, custom-drawn views missing from the tree). `scripts/mobile.sh screenshot ios` writes `/tmp/sim.png`; `read` it. Skip this on models that cannot read images and say so in the report.
4. **Tap by name** (only with `--mobile-interact`). `scripts/mobile.sh tap-label ios "Sign in"` finds the element in the tree and taps it, then prints the screen that follows (`--- screen after tap`). That output is your confirmation, so do **not** take a screenshot after every tap. The label matches an id, a label or text, case-insensitively, also the part before the comma in `Region, Schweiz`, else a unique substring. Disabled elements are skipped. On zero or several matches nothing is tapped and the candidates are listed: pick an exact label or `#id`.
5. **Tap by coordinates** when an element has no usable name or is missing from the tree. `tap PLATFORM X Y` takes **screenshot pixels on Android** and **points on iOS** (pixels divided by the device scale, usually 3 on current iPhones, 2 on iPads). Take X Y from the `ui --brief` line, not from a screenshot, when the element is listed. `type PLATFORM TEXT` types into the focused field (Android: ASCII only, no `%`). `open-url PLATFORM myapp://route` opens a deep link.
6. **Wait for transitions.** A tap returns once the touch is sent. The `screen after tap` listing waits 1 s (`PIS_MOBILE_SETTLE` seconds) and can still show the old screen during a slow transition or a cold app launch (about 5 s). If it looks unchanged, run `ui --brief` again before deciding the tap did nothing.
7. **Check logs.** `scripts/mobile.sh logs ios` (last 30 s) or `logs android 200`. Look for crashes, exceptions and errors from the app.

What `ui` can and cannot see: iOS icon-only controls (back buttons, switches) are listed without a label as `* x,y  Button`. Several such lines mean you must tell them apart by position, or take one screenshot. Unlabeled Android views are dropped unless clickable. Canvas, game and some web views are not in the tree at all: use a screenshot and `tap X Y`. `ui` returns 502 while the screen is animating or locked: retry after a second. iOS needs `idb` (501 without it).

Run the project's own checks with the `project-verify` skill too: unit tests and linters catch what a screenshot cannot.

Done when every screen matches the intent **and** the logs show no new errors from the app.

## Report

State per screen and device: seen (screenshot read), inspected (`ui` tree only, no pixels), inferred (logs or code only), or not checked. Name what you could not do in this session (no interaction, no idb, app not running, no image-capable model). Keep screenshots in `/tmp`, never in the repo.
