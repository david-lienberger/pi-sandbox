---
name: backend-verification
description: Run and exercise a Spring Boot (Kotlin/Java) backend against a real Postgres. Use after changing controllers, services, repositories, Flyway migrations or application config. Pis sandbox only.
---

# Backend verification

Tests passing is not the same as the service working: migrations apply, the app boots, endpoints answer, the log is clean.

## Sandbox facts

- A Postgres sidecar is reachable at `$PIS_PG_HOST:5432` (superuser from `$PIS_PG_USER`/`$PIS_PG_PASSWORD`). If `$PIS_PG_HOST` is unset, tell the user to run `./setup.sh --postgres` on the host and restart `pis`. Do not look for Docker or Testcontainers: there is no container runtime.
- JDK 17, 21 and 25 and Maven are installed; the scripts pick the JDK from the build file.
- Dependencies resolve through the configured registry/mirror (or public registries via the proxy). Anything that downloads from another host at test time (embedded MongoDB, for example) fails with a proxy 403: report the host, do not work around it.
- Apps that use `spring-boot-docker-compose` are started with `SPRING_DOCKER_COMPOSE_ENABLED=false`; the sidecar replaces the compose database.

## Loop

1. **Database.** `eval "$(scripts/db.sh create <name>)"` creates a throwaway database and exports `SPRING_DATASOURCE_*` and `SPRING_FLYWAY_*` for it, so tests and the app use it without config changes.
2. **Checks.** Run the `project-verify` skill (`detect.sh --resolve`, then `--run`) in the same shell, so the tests see the database.
3. **Boot.** `scripts/app.sh start [--profile P] [--port N] [DIR]` runs the app in the background and returns when it answers HTTP (default port 18080). A startup failure prints the Spring failure analysis.
4. **Exercise.** `curl` the endpoints the change touches: the success case, a validation or error case, and one that reads what the first one wrote. Check status codes and bodies against what the task asked for. Endpoints behind auth: use the app's test profile or a test token, never real credentials.
5. **Log.** `scripts/app.sh errors` lists ERROR/WARN lines and exceptions. A 200 with an exception in the log is a failure.
6. **Clean up.** `scripts/app.sh stop`, then `scripts/db.sh drop` (`db.sh prune` removes leftovers from runs that were killed). Inspect data in between with `scripts/db.sh psql -c "select ..."`.

Done when the checks passed, the app booted with migrations applied, every touched endpoint returned what was asked, and the log shows no new errors.

## Report

Per endpoint: request, status, relevant body. Say what ran against the database and what was only reasoned from code. Name anything you could not run (blocked hosts, missing auth).
