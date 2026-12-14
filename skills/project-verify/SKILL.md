---
name: project-verify
description: Run a project's own checks (lint, typecheck, tests, build) before calling a change done. Infers them from build files when no AGENTS.md says how. Pis sandbox only.
---

# Project verify

A change is done when the project's checks pass, not when the code looks right.

## Steps

1. **Know the commands.** If `AGENTS.md`, `CLAUDE.md` or the README names verify commands, use those. Otherwise infer them:
   `scripts/detect.sh` prints the projects under the current directory (monorepos included), the JDK each needs, and the check commands. Add `--changed` to limit it to projects with uncommitted changes.
2. **Preflight.** `scripts/detect.sh --resolve` checks that dependencies resolve (`OK`/`FAIL` per project) in under a minute. Fix or report a `FAIL` before touching code.
3. **Run.** `scripts/detect.sh --run [--changed]` executes every check, picks the right JDK per project, and ends with a PASS/FAIL line per check. Failures print the last 40 log lines; full logs are in `/tmp/verify/`.
4. **Fix and repeat** until the summary shows only PASS. Re-run only what failed by running its printed command from the printed directory.

Done when every check in the plan passed, or you have named each check that could not run and why.

## What it infers

- Maven (`mvnw` if present): `verify`, plus `spotless`/`ktlint`/`detekt` when the POM declares them. Gradle: `check` and `build`. npm/pnpm/yarn: `lint`, `typecheck`, `test`, `build` scripts; Angular tests run as `ng test --watch=false --browsers=ChromeHeadless`.
- JDK from the build file (`java.version`, `jvmToolchain`, ...): 17, 21 and 25 are installed under `/opt/jdk`. In your own commands, `eval "$(use-jdk 25)"` switches the shell.

## Limits

- **Dependencies** come from the configured mirror/registry (or public registries via the proxy). Repositories that need credentials, artifacts the mirror lacks, and tools that download binaries at runtime (embedded MongoDB, Playwright browsers) still fail.
- **Read the `CAUSE:` line.** After a failed check the script prints one when the log shows a proxy 403, an unresolvable host or a missing artifact. That is an environment limit, never a code failure: report the host and stop retrying; do not work around the proxy. Tests that fail for this reason count as "not verifiable here".
- **`node_modules`** in the sandbox is a separate Linux volume, empty at first: `detect.sh` plans the install (`npm ci`) when it is empty or older than the lockfile. The host's copy is never touched.
- **Lockfiles.** Use `npm ci`, not `npm install`; `npm install` may write mirror URLs into `package-lock.json`. If a project's `postinstall` script tries to download blocked binaries (e.g., Playwright browsers), use `npm ci --ignore-scripts` and report the blocked host. Check `git diff` for lockfile changes you did not intend.
- **Credentials** are redacted from output (`<REDACTED:...>`) and credential files are off limits. Never try to recover a redacted value or work around a block.
- **UI/CSS/template changes:** Also run `frontend-verification` before reporting done—green unit tests and builds do not catch visual or runtime browser regressions.
- Checks that need a database: see `backend-verification`.
