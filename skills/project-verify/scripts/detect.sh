#!/usr/bin/env bash
# detect.sh [--changed] [--run | --resolve] [--jdk DIR] [ROOT]
# Infer how to verify the projects under ROOT (default: .) without any AGENTS.md:
# build system, JDK, and the check commands. Monorepos are handled: every project
# found up to 3 levels deep gets its own plan.
#   (no flag)   print the plan
#   --run       execute every check, summarize, exit 1 if any failed
#   --resolve   preflight: only check that dependencies resolve (Maven/Gradle/npm) and name the
#               blocked host if not; run this before spending time on a change
#   --changed   only projects with uncommitted changes (git status) under them
#   --jdk DIR   print only the JDK major version for the project in DIR, then exit
set -uo pipefail

RUN=0; RESOLVE=0; CHANGED=0; JDK_FOR=""; ROOT="."
while [ $# -gt 0 ]; do
  case "$1" in
    --run) RUN=1 ;; --resolve) RESOLVE=1 ;; --changed) CHANGED=1 ;;
    --jdk) JDK_FOR="${2:?--jdk needs a directory}"; shift ;;
    *) ROOT="$1" ;;
  esac; shift
done

# --- helpers ---------------------------------------------------------------
xml() { grep -o -E "<$2>[^<]*" "$1" 2>/dev/null | head -1 | sed -E "s/<$2>//"; }

jdk_of() { # dir -> major version, empty if unknown
  local d="$1" v=""
  if [ -f "$d/pom.xml" ]; then
    for k in java.version maven.compiler.release release maven.compiler.source maven.compiler.target; do
      v="$(xml "$d/pom.xml" "$k")"; [ -n "$v" ] && break
    done
  fi
  if [ -z "$v" ]; then
    for f in "$d"/build.gradle.kts "$d"/build.gradle; do
      [ -f "$f" ] || continue
      v="$(grep -o -E 'JavaLanguageVersion\.of\([0-9]+|jvmToolchain\([0-9]+|(source|target)Compatibility *= *(JavaVersion\.VERSION_)?[0-9_.]+' "$f" | head -1 | grep -o -E '[0-9]+(\.[0-9]+)?$' | head -1)"
      [ -n "$v" ] && break
    done
  fi
  [ -z "$v" ] && [ -f "$d/.java-version" ] && v="$(head -1 "$d/.java-version")"
  [ -z "$v" ] && [ -f "$d/.sdkmanrc" ] && v="$(grep -o -E 'java=[0-9]+' "$d/.sdkmanrc" | head -1 | cut -d= -f2)"
  v="${v#1.}"                       # 1.8 -> 8
  echo "${v%%.*}"
}

pick_jdk() { # wanted major -> installed major (nearest not below), or empty
  local want="$1" have
  have="$(ls /opt/jdk 2>/dev/null | grep -E '^[0-9]+$' | sort -n)"
  [ -z "$want" ] && return
  for h in $have; do [ "$h" -ge "$want" ] && { echo "$h"; return; }; done
  echo "$have" | tail -1
}

if [ -n "$JDK_FOR" ]; then pick_jdk "$(jdk_of "$JDK_FOR")"; exit 0; fi

# Turn a failed log into a one-line cause, so a network/registry problem is not mistaken for a code failure.
hint() { # logfile
  local f="$1" hosts
  if grep -q -E "Unable to tunnel through proxy.*403|Tunnel connection failed: 403|status code: 403|HTTP 403|ERR_TUNNEL|403 Forbidden" "$f"; then
    hosts="$(grep -E "could not download|Could not transfer|Could not GET|download https?://|Failed to .*https?://|npm (error|ERR!).*https?://|request to https?://" "$f" | grep -o -E 'https?://[A-Za-z0-9.-]+' | sed -E 's#https?://##' | sort -u | tr '\n' ' ')"
    echo "CAUSE: blocked by the proxy (403): ${hosts:-host not named in the log}. Not a code failure; the host is not in proxy/allowlist.txt."
  elif grep -q -E "Name or service not known|UnknownHostException|ENOTFOUND|EAI_AGAIN" "$f"; then
    hosts="$(grep -E "Name or service not known|UnknownHost|ENOTFOUND|EAI_AGAIN" "$f" | grep -o -E '[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+' | grep -v -E '^(java|org|com|sun|io|jdk)\.' | sort -u | head -3 | tr '\n' ' ')"
    echo "CAUSE: host did not resolve: ${hosts:-?}. No route out except the proxy; Not a code failure."
  elif grep -q -E "Could not find artifact|Could not resolve dependencies|Could not resolve all|Cannot resolve|404 Not Found.*(artifactory|registry)|E404" "$f"; then
    echo "CAUSE: dependency not found in the Artifactory mirror (private or missing version). Not a code failure."
  fi
}

pkg_script() { # dir name -> script body, empty if absent
  jq -r --arg n "$2" '.scripts[$n] // empty' "$1/package.json" 2>/dev/null
}
pkg_mgr() {
  if [ -f "$1/pnpm-lock.yaml" ]; then echo pnpm; elif [ -f "$1/yarn.lock" ]; then echo yarn; else echo npm; fi
}

# --- find projects ---------------------------------------------------------
ROOT="$(cd "$ROOT" && pwd)"
mapfile -t DIRS < <(find "$ROOT" -maxdepth 3 \( -name node_modules -o -name target -o -name build -o -name .git -o -name dist -o -name .gradle \) -prune -o \
  \( -name pom.xml -o -name build.gradle -o -name build.gradle.kts -o -name package.json \) -print 2>/dev/null \
  | xargs -n1 dirname | sort -u)
# a module inside a Maven/Gradle multi-module build is covered by its parent: drop children
# of a directory that already has pom.xml or settings.gradle(.kts)
FILTERED=()
for d in "${DIRS[@]:-}"; do
  [ -n "$d" ] || continue
  skip=0
  for p in "${FILTERED[@]:-}"; do
    [ -n "$p" ] || continue
    case "$d/" in "$p"/*) [ -f "$p/pom.xml" ] || [ -f "$p/settings.gradle" ] || [ -f "$p/settings.gradle.kts" ] && [ ! -f "$d/package.json" ] && skip=1 ;; esac
  done
  [ $skip = 0 ] && FILTERED+=("$d")
done
DIRS=("${FILTERED[@]:-}")

CHANGED_FILES=""
[ $CHANGED = 1 ] && CHANGED_FILES="$(git -C "$ROOT" status --porcelain 2>/dev/null | cut -c4-)"
TOPLEVEL="$(git -C "$ROOT" rev-parse --show-toplevel 2>/dev/null || echo "$ROOT")"

# --- build the plan: arrays of "dir<TAB>label<TAB>command" ------------------
PLAN=()
add() { PLAN+=("$1"$'\t'"$2"$'\t'"$3"); }
INFO=()
WARN=()
RES=()

for d in "${DIRS[@]:-}"; do
  [ -n "$d" ] || continue
  rel="${d#"$TOPLEVEL"/}"; [ "$d" = "$TOPLEVEL" ] && rel=""
  if [ $CHANGED = 1 ]; then
    echo "$CHANGED_FILES" | grep -q -E "^\"?${rel:+$rel/}" || continue
  fi
  name="${d#"$ROOT"/}"; [ "$d" = "$ROOT" ] && name="."

  if [ -f "$d/pom.xml" ]; then
    mvn="mvn"; [ -x "$d/mvnw" ] && mvn="./mvnw"
    lang="java"; grep -q -E "kotlin-maven-plugin|<kotlin.version>" "$d/pom.xml" && lang="kotlin"
    boot=""; grep -q "spring-boot" "$d/pom.xml" && boot=" spring-boot"
    want="$(jdk_of "$d")"; jdk="$(pick_jdk "$want")"
    INFO+=("$name"$'\t'"maven $lang$boot"$'\t'"java ${want:-?} -> JDK ${jdk:-?}")
    grep -q "spotless-maven-plugin" "$d/pom.xml" && add "$d" lint "$mvn -B -ntp spotless:check"
    grep -q "ktlint" "$d/pom.xml" && add "$d" lint "$mvn -B -ntp ktlint:check"
    grep -q "detekt" "$d/pom.xml" && add "$d" lint "$mvn -B -ntp detekt:check"
    RES+=("$d"$'\t'"resolve"$'\t'"$mvn -B -ntp -q dependency:resolve dependency:resolve-plugins")
    add "$d" test "$mvn -B -ntp verify"   # compile, unit + integration tests, checkstyle if bound
  elif [ -f "$d/build.gradle.kts" ] || [ -f "$d/build.gradle" ]; then
    g="gradle"; [ -x "$d/gradlew" ] && g="./gradlew"
    lang="java"; grep -q -E "kotlin" "$d"/build.gradle* && lang="kotlin"
    boot=""; grep -q "org.springframework.boot" "$d"/build.gradle* && boot=" spring-boot"
    want="$(jdk_of "$d")"; jdk="$(pick_jdk "$want")"
    INFO+=("$name"$'\t'"gradle $lang$boot"$'\t'"java ${want:-?} -> JDK ${jdk:-?}")
    RES+=("$d"$'\t'"resolve"$'\t'"$g --console=plain -q dependencies")
    add "$d" test "$g --console=plain check"   # tests plus whatever lint is wired into check
    add "$d" build "$g --console=plain build -x check"
  elif [ -f "$d/package.json" ]; then
    pm="$(pkg_mgr "$d")"; run="$pm run"; [ "$pm" = npm ] && run="npm run"
    kind="node"; [ -f "$d/angular.json" ] && kind="angular"
    INFO+=("$name"$'\t'"$kind ($pm)"$'\t'"")
    # node_modules in the sandbox is a Linux-only volume (see pis), empty until the first install.
    # It is "installed" when non-empty and not older than the lockfile.
    nm="$d/node_modules"; lock=""
    for l in package-lock.json pnpm-lock.yaml yarn.lock; do [ -f "$d/$l" ] && { lock="$d/$l"; break; }; done
    if [ -z "$(ls -A "$nm" 2>/dev/null)" ] || { [ -n "$lock" ] && [ "$lock" -nt "$nm/.package-lock.json" ] && [ "$pm" = npm ] && [ -f "$nm/.package-lock.json" ]; }; then
      need_install=1
    else
      need_install=0
      plat="$(ls "$nm"/@esbuild "$nm"/@rollup 2>/dev/null | grep -E '^(rollup-)?(darwin|linux)' | sed -E 's/^rollup-//; s/-.*//' | sort -u | tr '\n' ' ')"
      case "$plat" in *darwin*) case "$plat" in *linux*) ;; *) WARN+=("$name: node_modules holds macOS binaries (PIS_NODE_MODULES=shared?). Do not run 'npm ci' over it without asking the user.") ;; esac ;; esac
    fi
    [ $need_install = 1 ] && RES+=("$d"$'\t'"resolve"$'\t'"npm ping && $([ "$pm" = npm ] && echo "npm ci --dry-run" || echo "$pm --version")")
    [ $need_install = 1 ] && add "$d" install "$([ "$pm" = npm ] && { [ -f "$d/package-lock.json" ] && echo "npm ci" || echo "npm install"; } || echo "$pm install")"
    for s in lint; do [ -n "$(pkg_script "$d" $s)" ] && add "$d" lint "$run $s"; done
    for s in typecheck type-check tsc; do [ -n "$(pkg_script "$d" $s)" ] && { add "$d" typecheck "$run $s"; break; }; done
    t="$(pkg_script "$d" test)"
    if [ -n "$t" ]; then
      case "$t" in
        *"ng test"*) add "$d" test "CI=1 $run test -- --watch=false --browsers=ChromeHeadless" ;;
        *vitest*)    add "$d" test "CI=1 $run test -- --run" ;;
        *)           add "$d" test "CI=1 $run test" ;;
      esac
    fi
    [ -n "$(pkg_script "$d" build)" ] && add "$d" build "$run build"
  fi
done

# --- print -----------------------------------------------------------------
if [ ${#INFO[@]} -eq 0 ]; then
  echo "no projects found under $ROOT${CHANGED:+ (changed only)}"; exit 0
fi
echo "ROOT $ROOT"
for i in "${INFO[@]}"; do IFS=$'\t' read -r n t j <<<"$i"; printf 'PROJECT %s: %s%s\n' "$n" "$t" "${j:+, $j}"; done
for w in "${WARN[@]:-}"; do [ -n "$w" ] && echo "WARNING $w"; done
echo
n=0
for e in "${PLAN[@]:-}"; do
  [ -n "$e" ] || continue
  IFS=$'\t' read -r d l c <<<"$e"; n=$((n+1))
  printf '%2d. [%s] (cd %s && %s)\n' "$n" "$l" "${d#"$ROOT"/}" "$c"
done
if [ $RESOLVE = 1 ]; then
  echo; echo "==== dependency preflight"; mkdir -p /tmp/verify; fails=0; n=0
  for e in "${RES[@]:-}"; do
    [ -n "$e" ] || continue
    IFS=$'\t' read -r d l c <<<"$e"; n=$((n+1)); log="/tmp/verify/resolve-$n.log"
    jdk="$(pick_jdk "$(jdk_of "$d")")"; start=$SECONDS
    ( cd "$d" && { [ -n "$jdk" ] && export JAVA_HOME="/opt/jdk/$jdk" PATH="/opt/jdk/$jdk/bin:$PATH"; }; eval "$c" ) >"$log" 2>&1 </dev/null
    rc=$?
    if [ $rc = 0 ]; then echo "OK    ${d#"$ROOT"/}  ($((SECONDS-start))s)"
    else echo "FAIL  ${d#"$ROOT"/}  log: $log"; hint "$log" | sed 's/^/      /'; tail -5 "$log" | sed 's/^/      | /'; fails=$((fails+1)); fi
  done
  [ $fails = 0 ]; exit $?
fi
[ $RUN = 1 ] || exit 0

# --- run -------------------------------------------------------------------
echo; mkdir -p /tmp/verify; rm -f /tmp/verify/*.log
fails=0; n=0; SUMMARY=()
for e in "${PLAN[@]:-}"; do
  [ -n "$e" ] || continue
  IFS=$'\t' read -r d l c <<<"$e"; n=$((n+1)); log="/tmp/verify/$n-$l.log"
  jdk="$(pick_jdk "$(jdk_of "$d")")"
  start=$SECONDS
  ( cd "$d" && { [ -n "$jdk" ] && export JAVA_HOME="/opt/jdk/$jdk" PATH="/opt/jdk/$jdk/bin:$PATH"; }; eval "$c" ) >"$log" 2>&1 </dev/null
  rc=$?; secs=$((SECONDS-start))
  if [ $rc = 0 ]; then SUMMARY+=("PASS  $l  ${d#"$ROOT"/}  (${secs}s)")
  else
    SUMMARY+=("FAIL  $l  ${d#"$ROOT"/}  (${secs}s)  log: $log"); fails=$((fails+1))
    echo "---- FAIL: [$l] ${d#"$ROOT"/}: $c (last 40 lines of $log)"; tail -40 "$log"; hint "$log"; echo
  fi
done
echo "==== summary"; printf '%s\n' "${SUMMARY[@]}"
[ $fails = 0 ]
