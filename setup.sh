#!/usr/bin/env bash
# One-time setup: builds the image, creates the isolated network, starts the
# egress proxy, prepares the sandbox's pi config and installs the `pis` command.
#
#   ./setup.sh                    full setup (safe to re-run)
#   ./setup.sh --update           pull fresh base/sidecar images, rebuild without cache, run selftest
#   ./setup.sh --reload-proxy     recreate the proxy after editing proxy/*.txt|conf or local/allowlist.txt
#   ./setup.sh --kiro             (re)create the Kiro gateway container (see README)
#   ./setup.sh --postgres         (re)create the Postgres sidecar for backend tests
#   PI_VERSION=x.y.z ./setup.sh   pin the pi version in the image
#   PLAYWRIGHT_CORE_VERSION=x.y.z ./setup.sh   pin playwright-core in the image
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=config.sh
. "$HERE/config.sh"
pis_require_podman

write_proxy_dns() {
  # Attaching the proxy to the internal network makes podman point its
  # /etc/resolv.conf at that network's DNS, which does not resolve external
  # names. So squid gets the upstream resolvers explicitly: either PIS_DNS
  # (e.g. PIS_DNS="10.0.0.53 10.0.0.54" for company resolvers) or whatever a
  # container on the default network sees.
  local ns="${PIS_DNS:-}"
  if [ -z "$ns" ]; then
    ns="$(podman run --rm --network podman --entrypoint cat "$PIS_PROXY_IMAGE" /etc/resolv.conf \
          | awk '/^nameserver/ {print $2}' | tr '\n' ' ')"
  fi
  [ -n "${ns// /}" ] || pis_die "could not determine DNS servers for the proxy; set PIS_DNS"
  mkdir -p "$PIS_STATE"
  printf 'dns_nameservers %s\n' "$ns" > "$PIS_STATE/squid-dns.conf"
  echo "proxy DNS: $ns"
}

write_proxy_allowlist() {
  mkdir -p "$PIS_STATE"
  cat "$HERE/proxy/allowlist.txt" > "$PIS_STATE/allowlist.txt"
  if [ "${PIS_ALLOW_KIRO:-0}" = "1" ] || podman container exists "$PIS_KIRO_GW_NAME" 2>/dev/null; then
    printf '\n# Kiro gateway (%s)\nruntime.%s.kiro.dev\nq.%s.amazonaws.com\noidc.%s.amazonaws.com\n' \
      "$PIS_KIRO_REGION" "$PIS_KIRO_REGION" "$PIS_KIRO_REGION" "$PIS_KIRO_REGION" >> "$PIS_STATE/allowlist.txt"
  fi
  if [ -f "$HERE/local/allowlist.txt" ]; then
    printf '\n' >> "$PIS_STATE/allowlist.txt"
    cat "$HERE/local/allowlist.txt" >> "$PIS_STATE/allowlist.txt"
  fi
}

create_proxy() {
  podman rm -f "$PIS_PROXY_NAME" >/dev/null 2>&1 || true
  write_proxy_dns
  write_proxy_allowlist
  # The proxy starts on the default network (route to the internet) and is then
  # attached to the internal network, where the sandbox can reach it by name.
  podman run -d --name "$PIS_PROXY_NAME" \
    --network podman \
    --cap-drop=all --cap-add=SETUID --cap-add=SETGID --cap-add=CHOWN --cap-add=DAC_OVERRIDE \
    --security-opt no-new-privileges \
    --security-opt label=disable \
    --memory 512m --pids-limit 128 \
    -v "$HERE/proxy/squid.conf:/etc/squid/squid.conf:ro" \
    -v "$PIS_STATE/allowlist.txt:/etc/squid/allowlist.txt:ro" \
    -v "$PIS_STATE/squid-dns.conf:/etc/squid/dns.conf:ro" \
    "$PIS_PROXY_IMAGE" >/dev/null
  podman network connect "$PIS_NETWORK" "$PIS_PROXY_NAME"
  echo "proxy: $PIS_PROXY_NAME running"
}

create_kiro_gw() {
  # Third-party gateway that turns the host's kiro-cli login into an
  # Anthropic/OpenAI-compatible API for pi. It sits only on the internal
  # network and reaches Kiro/AWS through the squid proxy. The kiro-cli DB is
  # mounted read-only, so the gateway never writes to your kiro-cli login;
  # run `kiro-cli login` on the host when the session expires.
  local db="$PIS_KIRO_DB_DIR/data.sqlite3" keyfile="$PIS_STATE/agent/kiro-gw.key" key
  [ -f "$db" ] || pis_die "kiro-cli DB not found at $db. Run 'kiro-cli login' first (or set PIS_KIRO_DB_DIR)."
  podman network exists "$PIS_NETWORK" || pis_die "network $PIS_NETWORK missing. Run ./setup.sh first."
  mkdir -p "$PIS_STATE/agent"
  if [ ! -s "$keyfile" ]; then
    (umask 077; openssl rand -hex 24 > "$keyfile")
  fi
  key="$(cat "$keyfile")"
  if [ ! -f "$PIS_STATE/agent/models.json" ]; then
    cp "$HERE/agent/models.json" "$PIS_STATE/agent/models.json"
  elif ! grep -q '"kiro-gw"' "$PIS_STATE/agent/models.json"; then
    echo "   models.json exists without a kiro-gw provider; merge $HERE/agent/models.json by hand"
  fi
  podman rm -f "$PIS_KIRO_GW_NAME" >/dev/null 2>&1 || true
  podman run -d --name "$PIS_KIRO_GW_NAME" \
    --network "$PIS_NETWORK" \
    --userns=keep-id:uid=999,gid=999 \
    --cap-drop=all --security-opt no-new-privileges \
    --security-opt label=disable \
    --memory 1g --pids-limit 256 \
    -v "$PIS_KIRO_DB_DIR:/kiro:ro" \
    -e KIRO_CLI_DB_FILE=/kiro/data.sqlite3 \
    -e SQLITE_READONLY=true \
    -e "KIRO_REGION=$PIS_KIRO_REGION" -e "KIRO_API_REGION=$PIS_KIRO_REGION" \
    -e "VPN_PROXY_URL=$PIS_PROXY_URL" \
    -e "PROXY_API_KEY=$key" \
    -e FAKE_REASONING=false \
    "$PIS_KIRO_GW_IMAGE" >/dev/null
  pis_sync_kiro_models --force
  echo "kiro gateway: $PIS_KIRO_GW_NAME running (http://$PIS_KIRO_GW_NAME:8000 inside the sandbox network)"
}

create_postgres() {
  # Throwaway Postgres for backend tests and local runs. Reachable as $PIS_PG_NAME:5432
  # from the sandbox only; data survives in the $PIS_PG_VOLUME volume.
  podman network exists "$PIS_NETWORK" || pis_die "network $PIS_NETWORK missing. Run ./setup.sh first."
  podman rm -f "$PIS_PG_NAME" >/dev/null 2>&1 || true
  podman run -d --name "$PIS_PG_NAME" \
    --network "$PIS_NETWORK" \
    --cap-drop=all --cap-add=CHOWN --cap-add=SETUID --cap-add=SETGID --cap-add=FOWNER --cap-add=DAC_OVERRIDE \
    --security-opt no-new-privileges --security-opt label=disable \
    --memory 1g --pids-limit 256 \
    -v "$PIS_PG_VOLUME:/var/lib/postgresql" \
    -e "POSTGRES_USER=$PIS_PG_USER" -e "POSTGRES_PASSWORD=$PIS_PG_PASSWORD" -e POSTGRES_DB=postgres \
    "$PIS_PG_IMAGE" >/dev/null
  pis_ensure_postgres
  echo "postgres: $PIS_PG_NAME running ($PIS_PG_IMAGE; $PIS_PG_NAME:5432 inside the sandbox network)"
}

if [ "${1:-}" = "--help" ] || [ "${1:-}" = "-h" ]; then
  sed -n '2,9p' "$0" | sed 's/^# \{0,1\}//'
  exit 0
fi

if [ "${1:-}" = "--postgres" ]; then
  podman pull -q "$PIS_PG_IMAGE" >/dev/null
  create_postgres
  exit 0
fi

if [ "${1:-}" = "--reload-proxy" ]; then
  create_proxy
  exit 0
fi

if [ "${1:-}" = "--kiro" ]; then
  podman pull -q "$PIS_KIRO_GW_IMAGE" >/dev/null
  create_kiro_gw
  PIS_ALLOW_KIRO=1 create_proxy
  exit 0
fi

UPDATE_MODE=false
if [ "${1:-}" = "--update" ]; then
  UPDATE_MODE=true
  shift
fi

if [ $# -gt 0 ]; then
  pis_die "unknown option: $1 (try ./setup.sh --help)"
fi

INSTALL_JDK="${INSTALL_JDK:-true}"
INSTALL_CHROMIUM="${INSTALL_CHROMIUM:-true}"
INSTALL_GO="${INSTALL_GO:-false}"
BUILD_HASH="$(pis_build_hash "$HERE")"
BUILD_OPTS="jdk=${INSTALL_JDK},cr=${INSTALL_CHROMIUM},go=${INSTALL_GO},pi=${PI_VERSION:-},jdks=${JDK_VERSIONS:-},pw=${PLAYWRIGHT_CORE_VERSION:-}"

if [ "$UPDATE_MODE" = false ] && podman image exists "$PIS_IMAGE" 2>/dev/null; then
  img_hash="$(podman image inspect --format '{{index .Config.Labels "pis.build_hash"}}' "$PIS_IMAGE" 2>/dev/null || true)"
  img_opts="$(podman image inspect --format '{{index .Config.Labels "pis.build_opts"}}' "$PIS_IMAGE" 2>/dev/null || true)"
  if [ "$img_hash" = "$BUILD_HASH" ] && [ "$img_opts" = "$BUILD_OPTS" ]; then
    echo "== image $PIS_IMAGE is up to date (skipping build; pass --update to rebuild)"
  else
    NEED_BUILD=true
  fi
else
  NEED_BUILD=true
fi

if [ "${NEED_BUILD:-false}" = true ]; then
  echo "== building image $PIS_IMAGE"
  mkdir -p "$HERE/.pis-certs"
  trap 'rm -rf "$HERE/.pis-certs"' EXIT
  if [ -d "$HERE/local/certs" ]; then
    for cert in "$HERE/local/certs"/*.crt; do
      [ -f "$cert" ] && cp -p "$cert" "$HERE/.pis-certs/"
    done
  fi

  build_target="sandbox-base"
  [ "$INSTALL_GO" = "true" ] && build_target="sandbox-go"

  build_args=(
    -t "$PIS_IMAGE"
    --target "$build_target"
    --build-arg "INSTALL_JDK=$INSTALL_JDK"
    --build-arg "INSTALL_CHROMIUM=$INSTALL_CHROMIUM"
    --build-arg "INSTALL_GO=$INSTALL_GO"
    --build-arg "PIS_BUILD_HASH=$BUILD_HASH"
    --build-arg "PIS_BUILD_OPTS=$BUILD_OPTS"
    --build-arg "PIS_BUILD_DATE=$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  )
  [ -n "${PI_VERSION:-}" ] && build_args+=(--build-arg "PI_VERSION=$PI_VERSION")
  [ -n "${JDK_VERSIONS:-}" ] && build_args+=(--build-arg "JDK_VERSIONS=$JDK_VERSIONS")
  [ -n "${PLAYWRIGHT_CORE_VERSION:-}" ] && build_args+=(--build-arg "PLAYWRIGHT_CORE_VERSION=$PLAYWRIGHT_CORE_VERSION")
  if [ "$UPDATE_MODE" = true ]; then
    build_args+=(--pull=always --no-cache)
  fi
  podman build "${build_args[@]}" -f "$HERE/Containerfile" "$HERE"
fi

echo "== network $PIS_NETWORK (internal, no route out)"
if ! podman network exists "$PIS_NETWORK"; then
  podman network create --internal "$PIS_NETWORK" >/dev/null
fi

echo "== egress proxy"
if [ "$UPDATE_MODE" = true ] || ! podman image exists "$PIS_PROXY_IMAGE" 2>/dev/null; then
  podman pull -q "$PIS_PROXY_IMAGE" >/dev/null
fi
create_proxy

echo "== sandbox pi config in $PIS_STATE"
mkdir -p "$PIS_STATE/agent" "$PIS_STATE/sessions" "$PIS_PLANS"
chmod 700 "$PIS_STATE" "$PIS_STATE/agent" "$PIS_STATE/sessions" "$PIS_PLANS"
if [ ! -f "$PIS_STATE/agent/AGENTS.md" ]; then
  cp "$HERE/agent/AGENTS.md" "$PIS_STATE/agent/AGENTS.md"
else
  echo "   AGENTS.md exists, left unchanged (merge guard instructions from $HERE/agent/AGENTS.md)"
fi
if [ ! -f "$PIS_STATE/agent/settings.json" ]; then
  cp "$HERE/agent/settings.json" "$PIS_STATE/agent/settings.json"
else
  echo "   settings.json exists, left unchanged (make sure enableInstallTelemetry is false)"
fi

echo "== installing pis into ~/.local/bin"
mkdir -p "$HOME/.local/bin"
ln -sf "$HERE/pis" "$HOME/.local/bin/pis"
chmod +x "$HERE/pis" "$HERE/selftest.sh"
case ":$PATH:" in
  *":$HOME/.local/bin:"*) ;;
  *) echo "   add ~/.local/bin to your PATH: export PATH=\"\$HOME/.local/bin:\$PATH\"" ;;
esac

if [ "$UPDATE_MODE" = true ]; then
  if podman container exists "$PIS_PG_NAME" 2>/dev/null; then
    echo "== updating postgres sidecar"
    podman pull -q "$PIS_PG_IMAGE" >/dev/null
    create_postgres
  fi
  if podman container exists "$PIS_KIRO_GW_NAME" 2>/dev/null; then
    echo "== updating kiro gateway"
    podman pull -q "$PIS_KIRO_GW_IMAGE" >/dev/null
    create_kiro_gw
  fi
  echo "== running selftest"
  "$HERE/selftest.sh"
  exit 0
fi

echo
echo "Done. Next:"
echo "  $HERE/selftest.sh     verify isolation"
echo "  cd <project> && pis   start pi, then /login -> GitHub Copilot"
