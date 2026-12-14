# Verification, Skills, and Plan Mode

## Shared and sandbox-only skills

- **Shared host skills:** `pis` mounts `~/.agents/skills/` read-only at `/home/node/.pi/agent/skills/` when present. Use `/reload` to discover skills added during a session.
- **Sandbox-only skills:** `skills/` is mounted read-only at `/home/node/.pi/agent/sandbox-skills` (referenced in `agent/settings.json`).

| Skill | Use |
|---|---|
| `project-verify` | Preflights dependencies (`--resolve`), then infers and runs lint, typecheck, tests, and build from build files with the right JDK per project. `--changed` limits to uncommitted changes. |
| `backend-verification` | Throwaway Postgres database, app boot, endpoint requests, log check, cleanup. |
| `frontend-verification` | Screenshots and console/network error checks in headless Chromium (`scripts/shot.cjs`), plus fake Entra sign-in and API mocks (`AUTH.md`). |
| `mobile-verification` | Screenshots, on-screen element tree (`ui`), logs and (opt-in) taps by label (`tap-label`) and coordinates/typing/deep links on a running iOS Simulator or Android Emulator through the host bridge (`scripts/mobile.sh`). Needs `pis --mobile`. |
| `maven-inspection` | Exact-version library sources and `javap` bytecode inspection, independent of the project build (`scripts/fetch.py`). |
| `dependency-audit` | Scans dependencies (`osv-scanner`, `govulncheck`, `npm audit`) or triages pasted CVE reports, applies minimal patches, and verifies with `project-verify`. |
| `pi-subsession` | Delegates subtasks or parallel fan-out to child `pi -p` sessions inside the same sandbox. |

## Headless Chromium and Playwright

The image includes Debian Chromium and global `playwright-core` (without downloaded browsers).

| Piece | Setup |
|---|---|
| Browser | `$CHROME_BIN` (`PUPPETEER_EXECUTABLE_PATH`) → `/usr/local/bin/chromium` (adds `--no-sandbox --disable-dev-shm-usage --disable-gpu`) |
| Playwright | `playwright-core` installed globally via `NODE_PATH` |
| Downloads | `PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1`, `PUPPETEER_SKIP_DOWNLOAD=1` |

Caveats:
- Pass `--headless` yourself (or use `ChromeHeadless` in Karma).
- In `@playwright/test`, set `use: { launchOptions: { executablePath: process.env.CHROME_BIN } }`.
- Use `.cjs` / `require` for global `playwright-core` (ESM ignores `NODE_PATH`), or install Playwright in the project.
- Only Chromium is installed (no Firefox/WebKit). Skip all browser tooling with `INSTALL_CHROMIUM=false ./setup.sh`.

## Mobile (iOS Simulator, Android Emulator)

The sandbox has no Xcode, Android SDK or USB access. With `--mobile`, `pis` starts `bin/pis-mobile-bridge` on the host for that one session. The bridge accepts a fixed set of requests over a Unix socket mounted at `/run/pis-mobile.sock`.

```sh
pis --mobile                                 # observe: devices, screenshot, logs, ui (also with --plan)
pis --mobile-interact                        # also tap, type, open-url (refused with --plan)
PIS_MOBILE_URL_SCHEMES="myapp" pis --mobile-interact   # deep links open-url may use
```

| Endpoint | iOS Simulator | Android Emulator | Mode |
|---|---|---|---|
| `GET /devices` | `xcrun simctl list devices booted -j` | `adb devices -l` (emulators only) | observe |
| `POST /screenshot` | `xcrun simctl io <udid> screenshot <private temp file>` | `adb -s <serial> exec-out screencap -p` | observe |
| `GET /logs` | `xcrun simctl spawn <udid> log show --last 30s --style compact` | `adb -s <serial> logcat -d -t <lines>` | observe |
| `GET /ui` | `idb ui describe-all --udid <udid> --json` | `adb -s <serial> exec-out uiautomator dump /dev/tty` | observe |
| `POST /tap` | `idb ui tap --udid <udid> x y` (points) | `adb -s <serial> shell input tap x y` (pixels) | interact |
| `POST /type` | `idb ui text --udid <udid> -- text` | `adb -s <serial> shell input text` (ASCII) | interact |
| `POST /open-url` | `xcrun simctl openurl <udid> <url>` | `adb -s <serial> shell am start -a android.intent.action.VIEW -d <url>` | interact |

- **Host requirements:** Node.js, plus `xcrun` (Xcode) and/or `adb` (Android SDK platform-tools). iOS `ui`, tap and type also need `idb`; without it they return 501. `pis --doctor` lists which tools it found. See [Host setup](#host-setup-macos).
- **`ui`:** a read-only view of the accessibility tree, so it works with plain `--mobile` and on models that cannot read images. `scripts/mobile.sh ui [ios|android] [DEVICE_ID]` returns JSON: `platform`, `deviceId`, `unit` (`px` on Android, `points` on iOS, the units `tap` takes), `count`, `total`, `truncated` and `elements`. Each element has `type`, `text`, `label` (content description or AXLabel), `id`, `bounds` `{x,y,width,height}`, `center` `{x,y}` to pass to `tap`, and `enabled`/`clickable` where known. Only elements with text, label, id or `clickable` are kept, strings are cut to 200 characters, and at most 500 elements are returned. The raw device output is capped at 8 MiB. On Android, `uiautomator dump /dev/tty` sends the XML to stdout (through `exec-out`, so there is no temp file on the device or host) and appends a `UI hierchary dumped to: /dev/tty` status line, which the bridge ignores by taking only the `<hierarchy>` element. If the dump fails (animating screen, no root node, `Killed`) the request returns 502. Custom-drawn views may be missing from either tree; use a screenshot for those.
- **Navigating without screenshots:** `mobile.sh ui [ios|android] [DEVICE_ID] --brief` prints one line per element (`* x,y  Label  #id`, `*` tappable, `x,y` the tap center), and `mobile.sh tap-label ios|android LABEL [DEVICE_ID]` reads the tree, taps the one matching element and prints the resulting screen. Both are built on `GET /ui` and `POST /tap`, so they add no new bridge surface, and `tap-label` needs `--mobile-interact` like any tap. `LABEL` matches an id, label or text case-insensitively (also the part before `, ` in iOS labels such as `Region, Schweiz`), else a unique substring. Disabled elements are skipped, and zero or several matches tap nothing and list the candidates. This lets models without vision drive the app, and spares vision models a screenshot after every tap. `PIS_MOBILE_SETTLE` (seconds, default 1) is the wait before the post-tap listing. iOS icon-only controls (buttons, switches, text fields) appear without a label and marked tappable.
- **Build and launch stay on the host:** run `xcodebuild`, `gradlew installDebug`, Metro or Expo yourself, then let the session look at the result. See [why](security.md#mobile-bridge--mobile).
- **Device choice:** the bridge always targets one device explicitly. If several are running, the request needs a `deviceId` from `/devices`. Physical Android devices are hidden unless `PIS_MOBILE_ALLOW_PHYSICAL=1` is set on the host. iOS is simulator-only.
- **`open-url`:** accepts only the schemes in `PIS_MOBILE_URL_SCHEMES` (host env or `local/config.sh`; empty by default). `http(s)`, `x-safari-*`, `intent`, `itms-services`, `tel`, `sms`, `shortcuts` and other browser/system schemes are always refused, even when listed.
- **macOS:** containers run in the Podman VM, where a macOS socket shared over virtiofs cannot be connected to. `pis` forwards the bridge socket into the VM with `ssh -R` (key, port and user from `podman machine inspect`), into a private directory there, then mounts that. This works with rootless and rootful machines. On Linux the socket is bind-mounted directly.
- **Lifecycle:** the socket, token and bridge belong to one `pis` process (`~/.pi-sandbox/mobile/bridge-<pid>.sock`). They are removed on exit, and the bridge exits by itself if `pis` is killed. Request lines (method, path, status) are appended to `~/.pi-sandbox/mobile/bridge.log`.
- **Test:** `node --test tests/mobile-bridge.test.mjs` and `python3 -m unittest tests.test_mobile_bridge_e2e` (fake `adb`/`xcrun`, no devices needed).

### Host setup (macOS)

Run these on the Mac, not in the sandbox. The bridge looks up its tools once at startup, so restart `pis --mobile` after any change.

1. **Select Xcode, not the Command Line Tools.** `simctl` ships only with Xcode. If `xcode-select -p` prints `/Library/Developer/CommandLineTools`, every iOS request fails with `xcrun exited with 72` (`unable to find utility "simctl"`), even with a simulator running. Fix it with `sudo xcode-select -s /Applications/Xcode.app/Contents/Developer`, or per session with `DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer pis --mobile`. Check: `xcrun simctl list devices booted` lists the simulator.
2. **iOS ui/tap/type (optional): `idb`.** It comes from Meta's Homebrew tap. Recent Homebrew refuses untrusted taps (`Refusing to load formula ... from untrusted tap`), so trust the one formula, not the whole tap:
   ```sh
   brew trust --formula facebook/fb/idb-companion   # review github.com/facebook/homebrew-fb first
   brew install facebook/fb/idb-companion
   pipx install fb-idb                              # `pip3 install` often puts idb outside PATH
   ```
   This is third-party software running on the host, outside the sandbox. Clear it with your security team first if you need to. Check: `command -v idb idb_companion` and `idb list-targets` work in the terminal you start `pis` from, and the bridge's startup line in `~/.pi-sandbox/mobile/bridge.log` shows `idb=/…` and not `idb=-`.
3. **Android (optional): `adb`** from the Android SDK platform-tools on PATH.

## Backend verification (JDKs, Maven, Postgres)

- **JDKs & Maven:** Eclipse Temurin JDKs 17, 21, and 25 in `/opt/jdk/<major>` and Maven 3.9 in `/opt/maven`. `eval "$(use-jdk 25)"` switches a shell; Gradle discovers all installed JDKs via `GRADLE_OPTS`. Customize with `JDK_VERSIONS="21 25" ./setup.sh` or skip with `INSTALL_JDK=false ./setup.sh`.
- **Maven proxy:** `MAVEN_ARGS` points `mvn` and `mvnw` at `/usr/local/etc/maven-settings.xml` (`pi-proxy:3128`). Override with `local/maven-settings.xml` for internal mirrors.
- **Postgres sidecar (`./setup.sh --postgres`):** Runs `pi-postgres` on `pi-internal` only (data in `pis-pgdata-19`, credentials `pis`/`pis` via `PIS_PG_HOST/PORT/USER/PASSWORD`). Apps with `spring-boot-docker-compose` run with `SPRING_DOCKER_COMPOSE_ENABLED=false`.
- **No Docker/Testcontainers:** There is no container runtime inside the sandbox.
- **`node_modules` volumes:** `pis` overlays a Linux volume (`pis-nm-<hash>`) on each `node_modules` directory (up to 4 levels deep) so native binaries don't clash with macOS/host `node_modules`. Disable with `PIS_NODE_MODULES=shared`.
- **Fixture:** `tests/fixtures/spring-demo` is a minimal Spring Boot + Flyway + Postgres app (copy it outside the repo before running).

## Plan mode

```sh
pis --plan             # explore and produce a plan; project is read-only
pis --implement        # implement the latest approved plan in a fresh session
pis --implement FILE   # implement a specific plan file from the project's plans dir
pis --plans            # list saved plans for this project
```

- `pis --plan` mounts the project `:ro` (OS-enforced) and mounts `~/.pi-sandbox/plans/<project-slug>/` at `/plans`. `extensions/plan-mode.ts` adds a reminder, blocks `edit`/`write` early, and provides `plan_complete`.
- `PIS_PLAN_MOUNT=overlay` uses `:O` (throwaway writes discarded on exit) where supported by Podman (`./selftest.sh` probes this and falls back/skips on macOS VirtioFS if unsupported).

### Reading PDFs and other documents

The image includes Python 3 (`PyPDF2`, `python-docx`, `openpyxl`) and Poppler (`pdfinfo`, `pdftotext`, `pdftoppm`), usable in plan mode without network access. Write scratch extractions to `/tmp`, never beside the source file or into `/plans`.
