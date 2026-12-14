#!/usr/bin/env bash
# app.sh start [--port N] [--profile P] [DIR] | stop | logs [N] | errors
# Run a Spring Boot app in the background for verification, wait until it answers HTTP,
# and keep its log in /tmp/pis-app/app.log. Database settings come from the environment:
#   eval "$(db.sh create myapp)"; app.sh start
set -uo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
DETECT="$HERE/../../project-verify/scripts/detect.sh"
STATE=/tmp/pis-app; LOG="$STATE/app.log"; PIDF="$STATE/app.pid"; mkdir -p "$STATE"

cmd="${1:-}"; shift || true
case "$cmd" in
  start)
    PORT=18080; PROFILE=""; DIR="."
    while [ $# -gt 0 ]; do case "$1" in --port) PORT="$2"; shift ;; --profile) PROFILE="$2"; shift ;; *) DIR="$1" ;; esac; shift; done
    DIR="$(cd "$DIR" && pwd)"
    [ -f "$PIDF" ] && kill -0 "$(cat "$PIDF")" 2>/dev/null && { echo "already running (pid $(cat "$PIDF")); app.sh stop first" >&2; exit 1; }
    jdk="$("$DETECT" --jdk "$DIR")"
    [ -n "$jdk" ] && export JAVA_HOME="/opt/jdk/$jdk" PATH="/opt/jdk/$jdk/bin:$PATH"
    export SERVER_PORT="$PORT"
    export SPRING_DOCKER_COMPOSE_ENABLED=false        # no container runtime in the sandbox
    [ -n "$PROFILE" ] && export SPRING_PROFILES_ACTIVE="$PROFILE"
    if [ -f "$DIR/pom.xml" ]; then
      mvn="mvn"; [ -x "$DIR/mvnw" ] && mvn="./mvnw"
      run="$mvn -B -ntp -DskipTests spring-boot:run"
    elif [ -f "$DIR/build.gradle" ] || [ -f "$DIR/build.gradle.kts" ]; then
      g="gradle"; [ -x "$DIR/gradlew" ] && g="./gradlew"
      run="$g --console=plain bootRun"
    else echo "no pom.xml or build.gradle(.kts) in $DIR" >&2; exit 1; fi
    : > "$LOG"
    # job control gives the app its own process group (pgid = pid), so `stop` can kill mvn and the JVM it forks
    set -m
    cd "$DIR"
    bash -c "exec $run" >"$LOG" 2>&1 </dev/null &
    echo $! > "$PIDF"
    set +m
    echo "starting: $run (JDK ${jdk:-default}, port $PORT${PROFILE:+, profile $PROFILE})"
    for i in $(seq 1 120); do
      pid="$(cat "$PIDF")"
      if ! kill -0 "$pid" 2>/dev/null; then echo "app exited during startup. last 40 log lines:" >&2; tail -40 "$LOG" >&2; exit 1; fi
      if grep -q "APPLICATION FAILED TO START" "$LOG"; then echo "startup failed:" >&2; grep -A12 "APPLICATION FAILED TO START" "$LOG" >&2; "$0" stop >/dev/null; exit 1; fi
      code="$(curl -s -o /dev/null -w '%{http_code}' "http://localhost:$PORT/actuator/health" 2>/dev/null || true)"
      if [ "${code:-000}" != "000" ]; then
        echo "up after ~$((i*3))s: http://localhost:$PORT (GET /actuator/health -> $code)"
        curl -s "http://localhost:$PORT/actuator/health"; echo
        n="$(grep -c -E ' (ERROR|WARN) ' "$LOG" || true)"; echo "log: $LOG ($n ERROR/WARN lines so far)"
        # 5xx on health means a dependency (usually the database) is down: the app is not healthy
        case "$code" in 5*) echo "UNHEALTHY: health answered $code. Errors from the log:" >&2; "$0" errors >&2; "$0" stop >/dev/null; exit 1 ;; esac
        exit 0
      fi
      sleep 3
    done
    echo "not answering after 6 min. last 40 log lines:" >&2; tail -40 "$LOG" >&2; "$0" stop >/dev/null; exit 1 ;;
  stop)
    if [ -f "$PIDF" ]; then
      pid="$(cat "$PIDF")"; kill -- -"$pid" 2>/dev/null || kill "$pid" 2>/dev/null || true
      sleep 1; kill -9 -- -"$pid" 2>/dev/null || true; rm -f "$PIDF"; echo "stopped"
    else echo "not running"; fi ;;
  logs) tail -"${1:-60}" "$LOG" ;;
  errors) grep -n -E ' (ERROR|WARN) |Exception' "$LOG" | head -40 || true ;;
  *) echo "usage: app.sh start [--port N] [--profile P] [DIR] | stop | logs [N] | errors" >&2; exit 2 ;;
esac
