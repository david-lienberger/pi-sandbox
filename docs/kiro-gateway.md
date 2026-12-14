# Kiro Models (Optional Sidecar Gateway)

Kiro models can run alongside GitHub Copilot in `pis` via the optional `pi-kiro-gw` sidecar container.

```
sandbox (pi) ──x-api-key──► pi-kiro-gw ──HTTPS_PROXY──► pi-proxy ──► runtime.<region>.kiro.dev
                             │ mounts (read-only)                     q.<region>.amazonaws.com
                             ▼                                        oidc.<region>.amazonaws.com
                 host kiro-cli login DB
```

## How the sidecar is mounted and wired

When you run `./setup.sh --kiro`, `setup.sh` creates the `pi-kiro-gw` container on the `pi-internal` network:
- **Host DB mount (read-only):** Your host `kiro-cli` SQLite database (`~/Library/Application Support/kiro-cli/data.sqlite3` on macOS, `~/.local/share/kiro-cli/data.sqlite3` on Linux; override via `PIS_KIRO_DB_DIR`) is mounted `:ro` at `/kiro` inside `pi-kiro-gw` with `SQLITE_READONLY=true`. The agent container never sees this file.
- **Gateway key:** `setup.sh --kiro` generates a random `~/.pi-sandbox/agent/kiro-gw.key` (`0600`) and seeds `~/.pi-sandbox/agent/models.json` with the `kiro-gw` provider (`http://pi-kiro-gw:8000/v1`).
- **Proxy allowlist:** `setup.sh --kiro` automatically appends the Kiro/AWS endpoints for `$PIS_KIRO_REGION` (default `eu-central-1`) to the Squid allowlist and reloads `pi-proxy`.

## One-time setup

```sh
kiro-cli login                 # on the host; IAM Identity Center
./setup.sh --kiro              # start pi-kiro-gw, generate gateway key & models.json, update proxy allowlist
```

If `~/.pi-sandbox/agent/models.json` already exists without `kiro-gw`, merge `agent/models.json` into it by hand. Do not install `pi-kiro-models` inside sandbox settings (it expects `kiro-cli` inside the container).

## Daily workflow

1. **Authenticate on the host when needed:** If your Kiro SSO session expires, run `kiro-cli login` on the host and `podman restart pi-kiro-gw`.
2. **Start `pis` as usual:** `pis` automatically starts `pi-kiro-gw` (via `pis_ensure_kiro_gw`) and refreshes `~/.pi-sandbox/agent/models.json` from `kiro-cli chat --list-models` every 6 hours.
3. **Select or switch models inside `pi`:**
   - Start directly on Kiro: `pis --model kiro-gw/claude-sonnet-4.6`
   - Switch mid-session: `/model` (or `Ctrl+P` to cycle; `/scoped-models` to restrict the cycle to one Copilot and one Kiro model)
   - Set as default on the host in `~/.pi-sandbox/agent/settings.json`:
     `"defaultProvider": "kiro-gw", "defaultModel": "claude-sonnet-4.6"`
   - Run `/compact` before switching to a model with a smaller context window.
4. **Use with `pi-subsession`:** Child `pi -p` sessions can target `--provider kiro-gw --model claude-haiku-4.5` (or `claude-sonnet-4.6`) to offload scans/reviews without burning your main quota.

Force a model catalog refresh anytime with:

```sh
source config.sh; pis_sync_kiro_models --force
```

## Troubleshooting & maintenance

| Symptom | Fix |
|---|---|
| Auth errors on Kiro requests | Run `kiro-cli login` on the host, then `podman restart pi-kiro-gw` |
| Other gateway errors | `podman logs --tail 30 pi-kiro-gw` |
| `Failed to initialize tiktoken` in logs | Harmless (token counts are estimates); do not allowlist `openaipublic.blob.core.windows.net` |
| Missing new Kiro model | `source config.sh; pis_sync_kiro_models --force` |
| Different AWS region | Set `PIS_KIRO_REGION=us-east-1` in `local/config.sh` and re-run `./setup.sh --kiro` |

Update the gateway by updating the digest in `PIS_KIRO_GW_IMAGE` (`config.sh`) and running `./setup.sh --kiro`.

## Security notes

- Runs `ghcr.io/jwadow/kiro-gateway` (AGPL-3.0), pinned by digest in `config.sh`, with `--cap-drop=all` on `pi-internal`.
- Mounts the `kiro-cli` SQLite DB read-only; the sandbox only receives `~/.pi-sandbox/agent/kiro-gw.key`.
- Uses Kiro's private API via an unofficial client—confirm with your Kiro/enterprise admins that this is permitted (or mirror the audited image internally via `PIS_KIRO_GW_IMAGE` in `local/config.sh`).
