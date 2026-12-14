#!/usr/bin/env bash
# mobile.sh devices
#           screenshot [ios|android] [OUT.png] [DEVICE_ID]   (default /tmp/sim.png)
#           logs ios|android [LINES] [DEVICE_ID]
#           ui [ios|android] [DEVICE_ID] [--brief]   (on-screen elements; JSON, or one line each)
#           tap-label ios|android LABEL [DEVICE_ID]  (tap an element by label/text/id, print new screen)
#           tap ios|android X Y [DEVICE_ID]
#           type ios|android TEXT [DEVICE_ID]
#           open-url ios|android URL [DEVICE_ID]
# Client for the host mobile bridge that `pis --mobile` starts. Talks only to
# /run/pis-mobile.sock; the token comes from $PIS_MOBILE_TOKEN and is never printed.
# JSON bodies are built with jq, so arguments are data, not code.
set -uo pipefail

SOCK="${PIS_MOBILE_SOCK:-/run/pis-mobile.sock}"   # override for tests only
die() { echo "mobile.sh: $*" >&2; exit 2; }

[ -S "$SOCK" ] && [ -n "${PIS_MOBILE_TOKEN:-}" ] \
  || die "no mobile bridge in this session. Ask the user to restart with 'pis --mobile' (observe) or 'pis --mobile-interact'."

# Header via stdin so the token is not in curl's argv (visible in ps).
req() { # METHOD PATH [JSON] [OUTFILE]
  local method="$1" path="$2" body="${3:-}" out="${4:-}" tmp code
  tmp="$(mktemp)"
  local a=(-sS --max-time 90 --unix-socket "$SOCK" -X "$method" -H @- -o "$tmp" -w '%{http_code}')
  [ -n "$body" ] && a+=(-H 'Content-Type: application/json' --data-binary "$body")
  code="$(printf 'Authorization: Bearer %s\n' "$PIS_MOBILE_TOKEN" | curl "${a[@]}" "http://bridge$path")" \
    || { rm -f "$tmp"; die "cannot reach the bridge on $SOCK (did the host session end?)"; }
  if [ "$code" != 200 ]; then
    echo "mobile.sh: HTTP $code: $(head -c 2000 "$tmp")" >&2
    rm -f "$tmp"; exit 1
  fi
  if [ -n "$out" ]; then mv "$tmp" "$out"; else cat "$tmp"; rm -f "$tmp"; fi
}

platform() {
  case "${1:-}" in ios|android) ;; *) die "platform must be ios or android" ;; esac
}

# Platform with exactly one running device kind, or empty.
detect_platform() {
  req GET /devices | jq -r 'if (.ios|length)>0 and (.android|length)==0 then "ios"
    elif (.android|length)>0 and (.ios|length)==0 then "android" else "" end'
}

# Sets Q to the query string for PLATFORM [DEVICE_ID]. Not used in $(...), so die really exits.
device_query() {
  Q="platform=$1"
  if [ -n "${2:-}" ]; then
    case "$2" in *[!A-Za-z0-9._:-]*) die "bad device id" ;; esac
    Q="$Q&deviceId=$2"
  fi
}

# One line per element: `*` clickable, `-` static. Coordinates are the tap center.
brief() {
  jq -r '"# \(.platform) \(.deviceId) unit=\(.unit) \(.count)/\(.total) elements" + (if .truncated then " (truncated)" else "" end),
    (.elements[] | (if .clickable then "* " else "- " end) + "\(.center.x),\(.center.y)  "
      + (.label // .text // .id // .type)
      + (if (.text and .label and .text != .label) then " = " + .text else "" end)
      + (if .id then "  #" + .id else "" end)
      + (if .enabled == false then "  (disabled)" else "" end))'
}

cmd="${1:-}"; shift || true
case "$cmd" in
  devices)
    req GET /devices ;;
  screenshot)
    p="${1:-}"; out="${2:-/tmp/sim.png}"; id="${3:-}"
    if [ -z "$p" ]; then
      p="$(req GET /devices | jq -r 'if (.ios|length)>0 and (.android|length)==0 then "ios"
        elif (.android|length)>0 and (.ios|length)==0 then "android" else "" end')"
      [ -n "$p" ] || die "pass ios or android (none or both are running; see: mobile.sh devices)"
    fi
    platform "$p"
    case "$out" in /tmp/*) ;; *) die "write screenshots under /tmp, not into the project" ;; esac
    req POST /screenshot "$(jq -cn --arg p "$p" --arg id "$id" '{platform:$p} + (if $id=="" then {} else {deviceId:$id} end)')" "$out"
    echo "$out" ;;
  logs)
    platform "${1:-}"
    lines="${2:-100}"; id="${3:-}"
    case "$lines" in ''|*[!0-9]*) die "LINES must be a number" ;; esac
    q="platform=$1&lines=$lines"
    if [ -n "$id" ]; then
      case "$id" in *[!A-Za-z0-9._:-]*) die "bad device id" ;; esac
      q="$q&deviceId=$id"
    fi
    req GET "/logs?$q" ;;
  ui)
    p=""; id=""; fmt=json
    for a in "$@"; do
      case "$a" in
        --brief) fmt=brief ;;
        ios|android) p="$a" ;;
        *) id="$a" ;;
      esac
    done
    if [ -z "$p" ]; then
      p="$(detect_platform)"
      [ -n "$p" ] || die "pass ios or android (none or both are running; see: mobile.sh devices)"
    fi
    platform "$p"
    device_query "$p" "$id"
    if [ "$fmt" = brief ]; then req GET "/ui?$Q" | brief; else req GET "/ui?$Q"; fi ;;
  tap-label)
    platform "${1:-}"
    [ $# -ge 2 ] && [ -n "$2" ] || die "usage: tap-label ios|android LABEL [DEVICE_ID]"
    p="$1"; label="$2"; id="${3:-}"
    device_query "$p" "$id"; q="$Q"
    tree="$(req GET "/ui?$q")" || exit 1
    # Exact match on id (or its part after the last /), label or text (also the part before ", ",
    # since iOS appends the value: "Region, Schweiz"), case-insensitive. Else a unique substring.
    # Disabled elements are skipped; elements at the same spot count once.
    found="$(jq -c --arg q "$label" '
      ($q | ascii_downcase) as $q
      | [.elements[] | select(.enabled != false)] as $els
      | ([$els[] | select(any([.id, .label, .text] | map(select(. != null))
            | map(., split(", ")[0], split("/")[-1])[] | ascii_downcase; . == $q))] | unique_by(.center)) as $exact
      | ([$els[] | select(any([.label, .text] | map(select(. != null))[] | ascii_downcase; contains($q)))] | unique_by(.center)) as $part
      | if ($exact | length) > 0 then $exact else $part end' <<<"$tree")" || die "could not read the UI tree"
    n="$(jq 'length' <<<"$found")"
    if [ "$n" = 0 ]; then
      echo "mobile.sh: no enabled element matches '$label'. On screen:" >&2
      brief <<<"$tree" | head -40 >&2; exit 1
    elif [ "$n" -gt 1 ]; then
      echo "mobile.sh: '$label' matches $n elements; use a more specific label or an id (#...), or tap X Y:" >&2
      jq -r '.[] | "  \(.center.x),\(.center.y)  \(.label // .text // .id // .type)" + (if .id then "  #" + .id else "" end)' <<<"$found" | head -10 >&2
      exit 1
    fi
    x="$(jq -r '.[0].center.x' <<<"$found")"; y="$(jq -r '.[0].center.y' <<<"$found")"
    req POST /tap "$(jq -cn --arg p "$p" --arg x "$x" --arg y "$y" --arg id "$id" \
      '{platform:$p, x:($x|tonumber), y:($y|tonumber)} + (if $id=="" then {} else {deviceId:$id} end)')" >/dev/null || exit 1
    jq -r '"tapped \(.[0].label // .[0].text // .[0].id // .[0].type) at \(.[0].center.x),\(.[0].center.y)"' <<<"$found"
    # Show the screen the tap led to, so no screenshot is needed to confirm it.
    sleep "${PIS_MOBILE_SETTLE:-1}"
    echo "--- screen after tap"
    if ! out="$(req GET "/ui?$q" 2>/dev/null)"; then   # often a transition in progress: retry once
      sleep "${PIS_MOBILE_SETTLE:-1}"
      out="$(req GET "/ui?$q" 2>/dev/null)" || { echo "(UI tree not ready; run: mobile.sh ui $p --brief)"; exit 0; }
    fi
    brief <<<"$out" ;;
  tap)
    platform "${1:-}"
    [ $# -ge 3 ] || die "usage: tap ios|android X Y [DEVICE_ID]"
    req POST /tap "$(jq -cn --arg p "$1" --arg x "$2" --arg y "$3" --arg id "${4:-}" \
      '{platform:$p, x:($x|tonumber), y:($y|tonumber)} + (if $id=="" then {} else {deviceId:$id} end)')" ;;
  type)
    platform "${1:-}"
    [ $# -ge 2 ] || die "usage: type ios|android TEXT [DEVICE_ID]"
    req POST /type "$(jq -cn --arg p "$1" --arg t "$2" --arg id "${3:-}" \
      '{platform:$p, text:$t} + (if $id=="" then {} else {deviceId:$id} end)')" ;;
  open-url)
    platform "${1:-}"
    [ $# -ge 2 ] || die "usage: open-url ios|android URL [DEVICE_ID]"
    req POST /open-url "$(jq -cn --arg p "$1" --arg u "$2" --arg id "${3:-}" \
      '{platform:$p, url:$u} + (if $id=="" then {} else {deviceId:$id} end)')" ;;
  *)
    sed -n '2,10{s/^# \{0,1\}//;p;}' "$0"; exit 2 ;;
esac
