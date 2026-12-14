# shellcheck shell=bash
# Shared settings for setup.sh, pis and selftest.sh. Override any value via env.
PIS_IMAGE="${PIS_IMAGE:-localhost/pi-sandbox:latest}"
PIS_PROXY_IMAGE="${PIS_PROXY_IMAGE:-docker.io/ubuntu/squid:latest@sha256:6a097f68bae708cedbabd6188d68c7e2e7a38cedd05a176e1cc0ba29e3bbe029}"
PIS_NETWORK="${PIS_NETWORK:-pi-internal}"
PIS_PROXY_NAME="${PIS_PROXY_NAME:-pi-proxy}"
# shellcheck disable=SC2034  # used by pis and selftest.sh
PIS_PROXY_URL="http://${PIS_PROXY_NAME}:3128"
PIS_STATE="${PIS_STATE:-$HOME/.pi-sandbox}"   # pi config, login and sessions for the sandbox
PIS_MEMORY="${PIS_MEMORY:-8g}"
PIS_PIDS="${PIS_PIDS:-2048}"
# shellcheck disable=SC2034  # used by pis and setup.sh
PIS_PLANS="${PIS_PLANS:-$PIS_STATE/plans}"
# shellcheck disable=SC2034  # used by pis
PIS_PLAN_MOUNT="${PIS_PLAN_MOUNT:-ro}"   # ro | overlay

pis_die() { echo "pis: $*" >&2; exit 1; }

# Resolve a path to its absolute, symlink-free form. readlink -f is a GNU
# extension (absent on macOS/BSD), so fall back to python3's realpath.
pis_realpath() {
  readlink -f "$1" 2>/dev/null || python3 -c 'import os,sys;print(os.path.realpath(sys.argv[1]))' "$1"
}

# Turn an absolute project path into a stable, filesystem-safe slug: basename
# plus a short hash of the full path, so two projects with the same folder
# name do not share a plans directory.
pis_project_slug() {
  local project="$1" base hash
  base="$(basename "$project" | tr -c 'a-zA-Z0-9_.-' '-')"
  if command -v shasum >/dev/null 2>&1; then
    hash="$(printf '%s' "$project" | shasum -a 256 | cut -c1-8)"
  elif command -v sha256sum >/dev/null 2>&1; then
    hash="$(printf '%s' "$project" | sha256sum | cut -c1-8)"
  else
    pis_die "need shasum or sha256sum to compute the project slug"
  fi
  printf '%s-%s\n' "$base" "$hash"
}

pis_require_podman() {
  command -v podman >/dev/null 2>&1 || pis_die "podman not found. Install it first (macOS: brew install podman && podman machine init && podman machine start)."
}

# Make sure the internal network and the proxy exist and the proxy is running.
pis_ensure_proxy() {
  podman network exists "$PIS_NETWORK" \
    || pis_die "network $PIS_NETWORK missing. Run setup.sh first."
  if ! podman container exists "$PIS_PROXY_NAME"; then
    pis_die "proxy container $PIS_PROXY_NAME missing. Run setup.sh first."
  fi
  if [ "$(podman inspect -f '{{.State.Running}}' "$PIS_PROXY_NAME")" != "true" ]; then
    podman start "$PIS_PROXY_NAME" >/dev/null
  fi
}

# Kiro gateway (optional, `./setup.sh --kiro`): third-party OpenAI/Anthropic-compatible
# proxy that uses the host's kiro-cli login. Pinned by digest; check updates yourself.
PIS_KIRO_GW_IMAGE="${PIS_KIRO_GW_IMAGE:-ghcr.io/jwadow/kiro-gateway:latest@sha256:b2235fa314d02a543544014e90306284da63c4a2b2fb491e9381ca4d20b7b806}"
PIS_KIRO_GW_NAME="${PIS_KIRO_GW_NAME:-pi-kiro-gw}"
PIS_KIRO_REGION="${PIS_KIRO_REGION:-eu-central-1}"
if [ -z "${PIS_KIRO_DB_DIR:-}" ]; then
  case "$(uname -s)" in
    Darwin) PIS_KIRO_DB_DIR="$HOME/Library/Application Support/kiro-cli" ;;
    *) PIS_KIRO_DB_DIR="$HOME/.local/share/kiro-cli" ;;
  esac
fi

# Postgres sidecar for backend verification (./setup.sh --postgres). Internal network only,
# not published to the host; fixed throwaway superuser because nothing outside the sandbox
# network can reach it. Match the version to production.
PIS_PG_IMAGE="${PIS_PG_IMAGE:-docker.io/library/postgres:19}"
PIS_PG_NAME="${PIS_PG_NAME:-pi-postgres}"
# One volume per major version: a data directory cannot be reused by another major.
_pg_major="${PIS_PG_IMAGE##*:}"
_pg_major="${_pg_major%%[-@]*}"
PIS_PG_VOLUME="${PIS_PG_VOLUME:-pis-pgdata-${_pg_major:-19}}"
PIS_PG_USER=pis
PIS_PG_PASSWORD=pis

# Start Postgres if it was set up, and wait until it accepts connections. No-op otherwise.
pis_ensure_postgres() {
  podman container exists "$PIS_PG_NAME" || return 0
  if [ "$(podman inspect -f '{{.State.Running}}' "$PIS_PG_NAME")" != "true" ]; then
    podman start "$PIS_PG_NAME" >/dev/null
  fi
  local i
  for i in 1 2 3 4 5 6 7 8 9 10; do
    podman exec "$PIS_PG_NAME" pg_isready -U "$PIS_PG_USER" -q 2>/dev/null && return 0
    sleep 1
  done
  echo "warning: $PIS_PG_NAME is not ready yet" >&2
}

# Start the Kiro gateway if it was set up, so pis can use it. No-op otherwise.
pis_ensure_kiro_gw() {
  podman container exists "$PIS_KIRO_GW_NAME" || return 0
  if [ "$(podman inspect -f '{{.State.Running}}' "$PIS_KIRO_GW_NAME")" != "true" ]; then
    podman start "$PIS_KIRO_GW_NAME" >/dev/null
  fi
}

# Regenerate the kiro-gw model list in the sandbox models.json from the host's
# kiro-cli (the same catalog the Kiro app shows). The gateway's own /v1/models is
# stale, but it routes newer model IDs fine. Throttled (6h) unless forced; never
# fatal: on any failure the existing models.json stays as it is.
#   pis_sync_kiro_models [--force]
pis_sync_kiro_models() {
  local file="$PIS_STATE/agent/models.json" stamp="$PIS_STATE/.kiro-models-synced" tmp
  command -v kiro-cli >/dev/null 2>&1 && command -v jq >/dev/null 2>&1 || return 0
  [ -f "$file" ] || return 0
  if [ "${1:-}" != "--force" ] && [ -f "$stamp" ] && [ -z "$(find "$stamp" -mmin +360 2>/dev/null)" ]; then
    return 0
  fi
  tmp="$(mktemp)"
  if ! kiro-cli chat --list-models --format json 2>/dev/null | jq -e --slurpfile cur "$file" '
      ($cur[0].providers["kiro-gw"].models // []) as $old
      | .models
      | map(select(.model_id != "auto"))   # rejected by the subscription
      | map(. as $m | {
          id: $m.model_id,
          name: ("Kiro " + $m.model_name),
          contextWindow: $m.context_window_tokens,
          maxTokens: 32000,
          # Claude and GPT accept images (tested through the gateway); MiniMax/Qwen reject them
          input: (if ($m.model_id | test("^(claude|gpt)-")) then ["text", "image"] else ["text"] end)
        }
        # keep hand-set per-model compat; Opus 4.7+ rejects temperature
        + ((($old | map(select(.id == $m.model_id)) | .[0].compat) // (
            if ($m.model_id | test("^claude-opus-(4\\.([7-9]|[1-9][0-9])|[5-9])")) then {supportsTemperature: false} else null end
          )) as $c | if $c then {compat: $c} else {} end))
      | . as $models
      | if length == 0 then error("empty catalog") else $cur[0] | .providers["kiro-gw"].models = $models end
    ' > "$tmp" 2>/dev/null; then
    rm -f "$tmp"; echo "kiro: model sync failed, keeping existing models.json" >&2; return 0
  fi
  if ! cmp -s "$tmp" "$file"; then
    cp "$file" "$file.bak" && cat "$tmp" > "$file"
    echo "kiro: models.json updated from kiro-cli"
  fi
  rm -f "$tmp"; touch "$stamp"
}

# Compute a short hash of the image inputs so `pis` and `pis --doctor` can
# detect when the local image was built from an older Containerfile / bin/.
pis_build_hash() {
  local here="${1:-$HERE}" files=() f
  for f in "$here/Containerfile" "$here/bin/gh" "$here/bin/use-jdk" "$here/bin/maven-settings.xml"; do
    [ -f "$f" ] && files+=("$f")
  done
  if [ -d "$here/local/certs" ]; then
    for f in "$here/local/certs"/*.crt; do
      [ -f "$f" ] && files+=("$f")
    done
  fi
  if command -v shasum >/dev/null 2>&1; then
    cat "${files[@]}" | shasum -a 256 | cut -c1-12
  elif command -v sha256sum >/dev/null 2>&1; then
    cat "${files[@]}" | sha256sum | cut -c1-12
  else
    echo "unknown"
  fi
}

# Load organization/environment-specific overrides when present (gitignored).
if [ -n "${HERE:-}" ] && [ -f "$HERE/local/config.sh" ]; then
  # shellcheck source=/dev/null
  . "$HERE/local/config.sh"
fi
