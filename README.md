# pi sandbox

Runs the [pi](https://pi.dev/) coding agent in a Podman container (rootless by default, depending on your host Podman setup) that can only see the current project and can only reach allowlisted domains.

```
host
├── pis (wrapper)  ──►  container "pis-<project>"      network: pi-internal (no route out)
│                        - project mounted at same path
│                        - ~/.pi-sandbox/agent as pi config
│                        - path-guard, secret-guard, plan-mode, websearch, context-usage
│                        - Linux node_modules volumes, JDKs, Maven, osv-scanner, Chromium
│                        - /run/pis-mobile.sock (only with --mobile)
│                              │ HTTPS_PROXY                     │ pi-kiro-gw:8000, pi-postgres:5432
│                              ▼                                 ▼
├────────────────────►  container "pi-proxy" (squid)      "pi-kiro-gw" (Kiro models, optional)
│                        └─► only domains in             "pi-postgres" (backend tests, optional)
│                            proxy/allowlist.txt (+ local/allowlist.txt)
├── pis-mobile-bridge (only with --mobile): allowlisted simctl/adb/idb calls for one session
└── pis-usage (token usage report from the session logs)
```

## Requirements

- **Podman 4.3+** (for `--userns=keep-id:uid=...`)
- **macOS:** `brew install podman && podman machine init --memory 8192 && podman machine start`. Keep this folder and your projects under `/Users` (shared with the Podman VM).
- **Linux:** rootless Podman works out of the box.
- **Windows:** use WSL2 and run everything inside the Linux distro.

## Quickstart

```sh
./setup.sh            # build image, create network, start proxy, install `pis`
./pis --doctor        # verify Podman, image, network, proxy and auth
./selftest.sh         # verify isolation; all checks should PASS
```

Optional build flags for `./setup.sh`:
- `PI_VERSION=x.y.z` — pin the pi version
- `INSTALL_JDK=false` or `JDK_VERSIONS="21 25"` — skip or slim JDKs/Maven
- `INSTALL_CHROMIUM=false` — skip Chromium and `playwright-core`
- `INSTALL_GO=true` — also install the Go toolchain and `gcc` (skipped by default)
- `PLAYWRIGHT_CORE_VERSION=x.y.z` — pin `playwright-core`
- Optional sidecars: `./setup.sh --postgres` (Postgres for backend tests), `./setup.sh --kiro` (Kiro models; see [docs/kiro-gateway.md](docs/kiro-gateway.md))

## Usage

```sh
cd ~/code/my-project
pis                    # start pi in the sandbox
pis -c                 # continue the last session (all pi flags pass through)
pis --plan             # explore & plan with the project mounted read-only
pis --implement        # implement the latest approved plan (or pass a filename)
pis --plans            # list saved plans for this project
pis --add ../lib       # also mount a sibling directory read-only (--add-rw for read-write)
pis --doctor           # check host, Podman, image freshness, proxy and auth
pis --mobile           # let the session see a running iOS Simulator / Android Emulator (--mobile-interact to also tap/type)
PIS_PORTS="4200" pis   # publish a dev server port on 127.0.0.1
PIS_SHELL=1 pis        # open a bash shell in the sandbox for debugging
./pis-usage            # token usage report per day and model
```

### Model providers

The default `proxy/allowlist.txt` allows **GitHub Copilot** (`/login` -> GitHub Copilot; confirm third-party client usage with your org's Copilot admins).

To use another pi provider (Anthropic, OpenAI, Google, etc.):
1. Create `local/` (`mkdir -p local`) and add its API/auth domains (e.g. `api.anthropic.com`, `console.anthropic.com` or `api.openai.com`, `auth.openai.com`) to `local/allowlist.txt`.
2. Run `./setup.sh --reload-proxy`.
3. Run `/login` inside `pis` (stored in `~/.pi-sandbox/agent/auth.json`).

For Kiro models via an optional sidecar, see [docs/kiro-gateway.md](docs/kiro-gateway.md).

## Organization / local overlay (`local/`)

To configure internal mirrors, extra allowlisted domains, or custom CA certificates without modifying tracked files, copy `local.example/` to `local/` (gitignored):

- `local/config.sh` — `PIS_NPM_REGISTRY`, `PIS_MVN_MIRROR`, `PIS_DNS`, `PIS_WEBSEARCH_BLOCK_DOMAINS`, `PIS_WEBSEARCH_BLOCK_SCOPES`, `PIS_MOBILE_URL_SCHEMES`, `PIS_MOBILE_ALLOW_PHYSICAL`
- `local/allowlist.txt` — merged with `proxy/allowlist.txt` by `./setup.sh` and `./setup.sh --reload-proxy`
- `local/maven-settings.xml` — mounted over `/usr/local/etc/maven-settings.xml`
- `local/pis-mirror.init.gradle` — mounted into `~/.gradle/init.d/`
- `local/certs/*.crt` — installed into the system & Node trust store during `./setup.sh`
- `local/skills/` — optional organization skills mounted read-only at `/home/node/.pi/agent/local-skills`
- `local/selftest.sh` — extra checks run at the end of `./selftest.sh`

## Documentation

- [Security, guards, and isolation](docs/security.md) — threat model, `bin/gh` guard, `secret-guard`, `websearch` HITL policy, tightening `allowlist.txt`
- [Verification, skills, and plan mode](docs/verification.md) — `project-verify`, `backend-verification`, `frontend-verification` (Chromium/Playwright), `mobile-verification` (`--mobile`), `maven-inspection`, `dependency-audit`, `pi-subsession`, PDF/Office inspection
- [Kiro models gateway](docs/kiro-gateway.md) — setup, model sync, troubleshooting, security notes

## Troubleshooting

| Symptom | Fix |
|---|---|
| Something won't start or behaves oddly | Run `./pis --doctor` first |
| `Tool web_search not found` | The sandbox tool is `websearch`, called with a `query` argument. Its description and system-prompt guidance reinforce the exact name; run `/reload` to pick up extension changes. |
| Build or `curl` fails with proxy `403` | Check `podman logs pi-proxy \| grep DENIED`; add trusted hosts to `local/allowlist.txt` and run `./setup.sh --reload-proxy` |
| `TCP_TUNNEL/503` in proxy logs | Proxy allowed the domain but DNS failed; set `PIS_DNS="10.0.0.53 ..."` (corporate VPN DNS) and run `./setup.sh --reload-proxy` |
| Podman errors on macOS after reboot | Run `podman machine start` (and keep projects under `/Users`) |
| `pis` warns image is out of date | Run `./setup.sh` (or `./setup.sh --update` to refresh base/sidecar images) |
| `node_modules` volume stale after lockfile change | Run `npm ci` inside `pis`, or reset with `podman volume rm <pis-nm-...>` |

## Repository layout

| Path | Purpose |
|---|---|
| `Containerfile` | Sandbox image (Node 24, pi, JDKs 17/21/25, Maven, `osv-scanner`, Chromium, `playwright-core`, Python/Poppler, optional Go) |
| `pis`, `setup.sh`, `config.sh`, `selftest.sh` | Daily wrapper, setup/update, shared config, isolation tests |
| `proxy/` | Squid config and default domain allowlist |
| `local.example/`, `local/` | Template and gitignored drop-in for org mirrors, allowlists, CAs, and config |
| `extensions/` | `path-guard`, `secret-guard`, `plan-mode`, `context-usage`, `websearch` |
| `skills/` | `project-verify`, `backend-verification`, `frontend-verification`, `mobile-verification`, `maven-inspection`, `dependency-audit`, `pi-subsession`, `sandbox-postmortem` (evidence-backed session feedback and prioritized fixes) |
| `bin/` | `gh` command guard, `use-jdk`, default `maven-settings.xml`, host-side `pis-mobile-bridge` (not in the image) |
| `agent/` | Initial `AGENTS.md`, `settings.json`, `models.json` copied to `~/.pi-sandbox/agent/` |
| `docs/` | Detailed security, verification, and Kiro gateway guides |
| `tests/` | Unit tests for `path-guard`, `secret-guard`, `websearch`, `context-usage`, `gh` guard, `maven-inspection`, `pis-mobile-bridge`, executable bits of skill scripts, plus `fixtures/spring-demo` |
| `pis-usage` | Token usage report from `~/.pi-sandbox/agent/sessions/` |

## Updating

Renovate (`renovate.json`) tracks pinned versions in `Containerfile` and `config.sh`; `.github/workflows/ci.yml` runs unit tests, `shellcheck`, and a weekly `./setup.sh --update` + `./selftest.sh`. Locally, run `./setup.sh --update` monthly (or after Chromium/Node advisories) to pull fresh base/sidecar images and rebuild without cache.
