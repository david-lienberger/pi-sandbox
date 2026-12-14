---
name: dependency-audit
description: Scan project dependencies for CVEs (with osv-scanner, govulncheck, npm audit) or triage pasted vulnerability reports (e.g. from a security portal or CVE export), then apply and verify minimal patches. Pis sandbox only.
---

# Dependency audit and CVE patching

A vulnerability patch is done when the vulnerable version is no longer resolved **and** the project's tests still pass, not when a manifest line is edited.

## Sandbox facts

- `osv-scanner` is installed globally and reaches `api.osv.dev` through the proxy. It scans lockfiles and manifests across npm, Maven, Gradle, Go, and Python.
- `govulncheck` works for Go (`vuln.go.dev` is allowlisted).
- `npm audit` works against `registry.npmjs.org`; if a private npm mirror does not proxy the audit endpoint (403/404), use `osv-scanner` instead.
- No Docker/Trivy daemon is available. Do not try to pull container vulnerability DBs from blocked hosts.

## Workflow

### 1. Gather findings (local scan or pasted CVE report)

- **If the user provides a CVE list / security portal export** (pasted text, table, or CSV): parse each `(CVE, package, affected/fixed version)` and treat it as the authoritative target list.
- **For a local scan**, run what matches the repo:
  - Cross-ecosystem: `osv-scanner scan source -r .` (or `--format json` for large repos).
  - Go: `govulncheck ./...` (reports whether vulnerable symbols are actually called).
  - Node: `npm audit --omit=dev` (or full `npm audit`).

### 2. Locate exact resolved versions (direct vs. transitive)

Before editing anything, verify how the package enters the build:
- **Maven:** `mvn dependency:tree -Dincludes=groupId:artifactId` (or inspect `pom.xml` / BOMs). Use the `maven-inspection` skill if a parent POM or library internals need checking.
- **Gradle:** `./gradlew dependencies --configuration runtimeClasspath` (or check `gradle/libs.versions.toml`).
- **npm:** `npm ls <pkg>` and inspect `package-lock.json` (remember `node_modules` in the sandbox is a Linux volume; run `npm ci` if empty).
- **Go:** `go list -m all | grep <module>` / `go mod why -m <module>`.

### 3. Apply the minimal safe patch

Prefer the smallest version bump that reaches the fixed version without unnecessary major upgrades:
- **Direct dependency:** bump to the fixed version in `pom.xml`, `build.gradle*`, `package.json`, or `go.mod`.
- **Transitive dependency:**
  - Maven: pin the fixed version in `<dependencyManagement>` (or upgrade the parent/BOM if a newer patch BOM fixes it).
  - Gradle: add a `constraints` block or `resolutionStrategy` / BOM bump.
  - npm: check if updating the direct parent fixes it first (`npm update <parent>`), otherwise use `"overrides"` in `package.json` + regenerate lockfile. Never run `npm audit fix --force` blindly.
  - Go: `go get <module>@vX.Y.Z && go mod tidy`.
- **Check lockfile diffs:** if `NPM_CONFIG_REGISTRY` is set to a mirror, ensure `package-lock.json` did not rewrite public URLs unexpectedly.

### 4. Verify

- Run the `project-verify` skill (`scripts/detect.sh --run`) to confirm lint, typecheck, build, and tests pass after the bump.
- Re-run the scanner (`osv-scanner` / `govulncheck`) or `npm ls` / `mvn dependency:tree` to confirm the vulnerable version is gone.

## Report

Summarize per CVE/package:
- **Package & CVE:** resolved version before -> after (direct or via `<parent>`).
- **Action taken:** exact manifest/lockfile change, or why it cannot be bumped without a breaking major upgrade.
- **Verification:** scan result + `project-verify` pass/fail.
