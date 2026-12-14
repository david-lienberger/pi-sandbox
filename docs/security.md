# Security, Guards, and Isolation

## What is isolated, and what is not

| Protected | How |
|---|---|
| Files outside the project | Only explicit mounts are visible; shared host skills, extensions, and agent config (`settings.json`, `models.json`, `AGENTS.md`) are read-only |
| Cross-project session transcripts | Per-project session directories (`~/.pi-sandbox/sessions/<project-slug>`) |
| `.git/hooks` tampering on host | `$PROJECT/.git/hooks` is masked read-only inside writable sessions |
| Host pi credentials/config, SSH keys, cloud credentials | Not mounted |
| Network exfiltration to arbitrary hosts | `--internal` network + Squid allowlist (`proxy/allowlist.txt`) |
| Accidental reads outside the project by file tools | `extensions/path-guard.ts` (convenience only) |
| Credentials in the model's context | `extensions/secret-guard.ts` redaction and blocking (a net, not a boundary) |
| Your host's `node_modules` | Linux volumes over them; the sandbox never sees or changes the host copy |
| Your host databases | Throwaway Postgres sidecar on the internal network instead |
| Privilege escalation inside the container | `--cap-drop=all`, `no-new-privileges`, rootless `--userns=keep-id` |
| Host and devices via `--mobile` | Off by default; one allowlisted Unix-socket API per session, per-run token, observe-only (devices, screenshot, logs, ui) unless `--mobile-interact` (see [Mobile bridge](#mobile-bridge--mobile)) |

Not protected, by design or limitation:

- **Everything inside the project**, including its secret files and `.git/config` tokens. `secret-guard` blocks file tools and common shell reads of such files and redacts known token formats, but a secret in an unknown format can still reach the model. Keep secrets out of the project.
- **`PIS_GH_TOKEN` / `GH_TOKEN`** is forwarded only when explicitly set (host `gh auth token` is not auto-forwarded). Use a least-privilege fine-grained token.
- **Allowlisted hosts** (including custom mirrors in `local/allowlist.txt`) can receive data. Every domain you add is a possible exfiltration path.
- **The Copilot token**: pi needs it, so it is inside the container, and bash can read it. With `.github.com` allowlisted, a prompt-injected agent could use it against the GitHub API. Reduce this by narrowing `proxy/allowlist.txt` once you have logged in (see [Tightening after login](#tightening-after-login)).
- **Shared build caches**: `pis-npm`, `pis-m2`, and `pis-gradle` volumes persist across projects. Do not mix untrusted repositories with sensitive projects without clearing or isolating caches.
- **Host kernel**: Containers share the host kernel.
- `git push` from inside does not work (no SSH keys or host credentials). Push from the host.
- **With `--mobile`**, whatever the simulator or emulator shows ends up in the model's context, and with `--mobile-interact` the agent can act inside the app as its signed-in user. Use test accounts.

## Mobile bridge (`--mobile`)

`bin/pis-mobile-bridge` is the only piece of pi-sandbox that runs commands on the host for the sandbox, so its boundary is deliberately narrow. It is off unless `pis --mobile` or `pis --mobile-interact` is passed.

**Trust boundary: one Unix socket.** The bridge listens on `~/.pi-sandbox/mobile/bridge-<pid>.sock` (mode `0600`, directory `0700`). The container sees only that socket, at `/run/pis-mobile.sock`. There is no TCP listener, and `pi-internal` stays `--internal`, so the container still has no route to the host or the LAN. On macOS the socket reaches the Podman VM through an `ssh -R` forward over Podman's own machine connection, as the machine user. In the VM it lives in a fresh `0700` directory of that user (`mktemp -d` in its runtime directory) and is made `0666`. The container user's uid in the VM differs between rootless and rootful machines, so the directory, not the socket owner, keeps other VM processes out. The container reaches the socket only through its bind mount, and the token is still required. Before the session starts, `pis` probes the socket from a throwaway container with the session's user mapping and stops if it does not get the bridge's 401.

**Authentication.** `pis` generates a 256-bit token per run and hands it to the bridge in a `0600` file that `pis` deletes as soon as the bridge is listening, then to the container by env name, so it never appears in a command line (`ps`). Requests need `Authorization: Bearer <token>`, checked in constant time before routing. `secret-guard` always treats `PIS_MOBILE_TOKEN` as a known secret, and `mobile.sh` passes it to `curl` on stdin. Anyone who can reach the socket can still use it, which is why it is mounted into only this session.

**Two capability levels, enforced by the bridge.**

| | `--mobile` (and `--plan --mobile`) | `--mobile-interact` |
|---|---|---|
| `devices`, `screenshot`, `logs`, `ui` | yes | yes |
| `tap`, `type`, `open-url` | 403 | yes |

An observe session's bridge holds only a read token, so the container has no credential that could unlock interaction. `--plan --mobile-interact` is refused, which keeps plan mode free of side effects on the device too.

**No command injection, no host side effects.**
- Fixed routes with strict validation: unknown fields are rejected. Device IDs match `^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$`, so they cannot become options. Coordinates are bounded numbers, text is length-limited without control characters, `logs` is a 1-1000 line count, and `ui` takes only `platform` and `deviceId`.
- Every request runs one fixed argv through `execFile`, never `sh -c`, with `cwd=/` and an allowlisted environment (no tokens, no `ANDROID_SERIAL`, no `NODE_OPTIONS`). `adb shell` hands its arguments to a shell on the **emulator**, so user-supplied text and URLs are single-quoted for it. That shell is inside the emulator, not on the host.
- `xcrun`, `adb` and `idb` are resolved once at startup to absolute paths. Relative `PATH` entries and anything inside the project, `--add-rw` directories or `~/.pi-sandbox` are skipped, so a binary planted by the sandbox (such as `node_modules/.bin/adb`) is never run.
- `pis --mobile` refuses to start if the pi-sandbox checkout itself is inside a writable sandbox mount, because the host bridge could have been modified.
- Nothing is written on the host except the socket, the request log and, per iOS screenshot, one PNG in a fresh `0700` temp directory that is deleted as soon as it has been read (simctl cannot write to stdout). Screenshots go back over the socket.
- `ui` only reads: `idb ui describe-all` and `uiautomator dump /dev/tty` write nothing to the host (the Android XML comes back on stdout, not through a file). Its output is parsed into a fixed shape on the host: only known attributes are kept, strings are capped and stripped of control characters, element count and nesting depth are bounded, and the raw output is capped at 8 MiB. Like a screenshot, the tree shows whatever the app displays, so use test accounts.
- Bodies are capped at 16 KiB, outputs at 32 MiB (8 MiB for `ui`), and commands time out. Device commands run one at a time with a short queue, then 429.

**Devices.** The bridge always resolves and passes the target device itself (`-s <serial>`, `--udid <udid>`), never the tool's default. Android is restricted to emulators (`emulator-*` without a `usb:` transport) unless `PIS_MOBILE_ALLOW_PHYSICAL=1` is set on the host. iOS is simulator-only: `simctl` cannot reach physical devices, and `idb` is always called with a booted simulator's UDID.

**No new network path.** The simulator and emulator have the host's network, so `open-url` with a web URL would let the agent send data anywhere through Safari or Chrome. It therefore accepts only schemes the user lists in `PIS_MOBILE_URL_SCHEMES` on the host. Browser and system schemes (`http`, `https`, `x-safari-https`, `googlechromes`, `intent`, `market`, `itms-services`, `tel`, `sms`, `mailto`, `shortcuts`, `file`, `data`, ...) are refused even when listed. Remaining channels to keep in mind with `--mobile-interact`:
- Typing a URL into the device's own browser by tapping. Don't leave a browser on screen, and treat the session like any other agent with network access to that app's backend.
- The iOS Simulator's "Automatically Sync Pasteboard" copies the simulator clipboard to your Mac. Disable it in the Simulator's Edit menu if that matters.
- A deep-link handler in your own app that fetches arbitrary URLs.

**Why `xcodebuild`, `gradlew`, `simctl install` stay on the host.** Building runs project code: build scripts, Gradle plugins, CocoaPods and SPM hooks, Run Script phases. Running that on the host with the host's keychain, signing identities, SSH keys and network would turn the sandbox into a host shell. Installing arbitrary build output does the same through the device. The bridge therefore only observes and drives an app you built and launched yourself. Build inside the sandbox where possible (unit tests, Kotlin/JS builds), and do on-device builds on the host.

## GitHub CLI guard (`bin/gh`)

The image includes `gh` with a root-owned wrapper at `/usr/local/bin/gh` that **denies commands by default** (including in `PIS_SHELL=1`).

Allowed command groups (exact subcommands only):

- `repo view/list`
- `pr view/list/status/diff/checks`
- `issue view/list/status/create/edit/delete/close/reopen/comment/lock/unlock/pin/unpin/transfer`
- `release view/list/download`
- `run view/list/download`
- `workflow view/list`
- `search code/commits/issues/prs/repos`
- CLI help and version (`gh --help`, `gh --version`)

Repo creation/deletion/archiving/forks, PR merges, release changes, workflow execution, secrets, `gh api`, aliases, extensions, auth/config commands, and `--web`/`-w` are blocked with exit code `126`. Use `-R owner/repo` or `--repo owner/repo` for repository selection.

The guard ignores user `gh` configuration and disables external pagers/browsers. If authentication is needed, pass a least-privilege `PIS_GH_TOKEN` or `GH_TOKEN`.

**This is an accident guard, not an authorization boundary.** `/usr/bin/gh` and HTTP clients can bypass it, and the proxy cannot distinguish read/write requests inside HTTPS tunnels. Enforce permissions on the GitHub token itself (fine-grained PAT with only the needed repo/scopes).

Offline policy tests: `python3 -m unittest discover -s tests -v`.

## Keeping credentials out of the model's context (`secret-guard`)

`extensions/secret-guard.ts` (installed by `./setup.sh`) runs in every sandbox session, alongside instructions in `agent/AGENTS.md` (installed to `~/.pi-sandbox/agent/AGENTS.md`).

Three layers:
1. **Tool output (`tool_result`):** Matches (AWS/GitHub/Google/Artifactory/JWT/private keys/generic tokens/passwords + exact known values from credential env vars and `~/.pi-sandbox/agent/auth.json` / `kiro-gw.key`) are replaced with `<REDACTED:rule>` before reaching the model or session log.
2. **Outgoing context (`context`):** The same scan runs over the whole conversation before every model call.
3. **File/env read blocking (`tool_call`):** Blocks reads of well-known credential files (`.env`, `.npmrc`, `~/.netrc`, `~/.m2/settings.xml`, `~/.aws`, `~/.ssh`, `*.pem`/`*.key`, etc.) and broad environment dumps (`env`, `printenv`, `export -p`). Safe metadata queries like `printenv PI_MODEL PI_PROVIDER PI_REASONING_LEVEL` or `printenv CHROME_BIN PUPPETEER_EXECUTABLE_PATH` are allowlisted.

Detections are logged to `~/.pi-sandbox/agent/secret-guard.log` (source labels and locations only, never secret values). Test with `node --test tests/*secret*guard*.mjs`.

**Note:** `secret-guard` only protects sandbox sessions unless you also copy `extensions/secret-guard.ts` and merge `agent/AGENTS.md` into `~/.pi/agent/`.

## Web search (`websearch`)

`extensions/websearch.ts` registers a `websearch` tool backed by DuckDuckGo Lite (`lite.duckduckgo.com` in `proxy/allowlist.txt`).

- **Deterministic pre-flight checks:** `validateQuery()` rejects empty, multiline, or >160-character queries, runs `secret-guard` checks, and blocks local paths, private IPs, internal domains (`*.internal`, `*.local`, `*.corp`, `*.lan`, `*.intranet`, plus `PIS_WEBSEARCH_BLOCK_DOMAINS` / `PIS_WEBSEARCH_BLOCK_SCOPES`), code/stack-trace syntax, and 32+ character encoded blobs.
- **Human-in-the-loop approval:** Fails closed when `!ctx.hasUI`. Interactive sessions prompt with `Approve` / `Edit query` / `Cancel`; edited queries are re-validated before sending.
- **Test:** `node --test tests/websearch.test.mjs`.

## Tightening after login

Device-flow login needs `github.com`. After logging in once, you can try narrowing `proxy/allowlist.txt` to the Copilot API hosts and removing `.github.com`, then run `./setup.sh --reload-proxy`. Token refresh may need `api.github.com`; check `podman logs pi-proxy` for `TCP_DENIED` lines to see what pi actually requests.

## Telemetry

The image sets `PI_OFFLINE=1`, `PI_TELEMETRY=0`, `PI_SKIP_VERSION_CHECK=1`, and `agent/settings.json` sets `enableInstallTelemetry: false`. `pi.dev` is also not on the allowlist.
