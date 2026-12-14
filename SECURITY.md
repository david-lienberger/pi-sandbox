# Security Policy

## Scope and Threat Model

`pi-sandbox` isolates the `pi` coding agent in a Podman container (rootless by default, depending on your host Podman setup) with an `--internal` network and a Squid egress allowlist. See [docs/security.md](docs/security.md) for the full breakdown of what is a **hard OS/network boundary** (container mounts, `--internal` network, `--cap-drop=all`, `:ro` agent config/extensions, `.git/hooks` mask) versus a **defense-in-depth convenience guard** (`path-guard`, `secret-guard`, `bin/gh`, `websearch` HITL).

## Reporting a Vulnerability

Please **do not** open a public GitHub issue for security vulnerabilities (such as a sandbox escape, proxy bypass, or credential leak).

Report vulnerabilities privately via GitHub Security Advisories ("Report a vulnerability" in the repository's **Security** tab) or contact the maintainer directly with:
- Steps to reproduce
- Affected file(s) and Podman/OS version
- Whether the issue bypasses the container/network boundary or only a convenience guard
