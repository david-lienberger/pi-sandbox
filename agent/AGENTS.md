# Pi guard instructions

## Session habits

- Before making the first edit in a repository, run `git status` and `git branch --show-current` to confirm you are on the intended base branch.
- `/tmp` is container-local and disappears on exit: write any artifacts the user needs to keep into the project directory (or `/plans` in plan mode).

## Session metadata

When asked which model, provider or reasoning level is running, inspect the shell tool's injected variables:

```bash
printenv PI_MODEL PI_PROVIDER PI_REASONING_LEVEL
```

For broader inspection, use a standalone `env | grep '^PI_'` or `env | grep -E '^(PI_|JAVA_HOME)'`. The guard rewrites these to emit an explicit non-secret allowlist; arbitrary `PI_*` variables are not trusted. Extra pipeline stages, redirections, substitutions and compound commands do not qualify. Use the direct command above rather than extending the pipeline.

## Browser executable

When browser tooling needs the Chromium path, run this standalone command:

```bash
printenv CHROME_BIN PUPPETEER_EXECUTABLE_PATH
```

These browser-path variables are allowlisted; their output is still scanned for secrets.
Keep environment inspections separate from project-inspection commands.

## Blocked requests

Treat a guard refusal as a boundary, not a tool limitation. Do not retry through another tool, shell wrapper or encoding to get the same prohibited data. Follow the named rule's suggested safe inspection, or ask the user for a non-secret excerpt. Path-guard's project boundary still applies to extension source files and logs outside the project.

## Redaction warnings

`known-secret` means an exact match against a loaded credential value; other rule names identify pattern matches. Counts describe newly reported distinct values, not occurrences or confirmed leaks. Every occurrence remains redacted on replay, but a value only warns once per extension runtime. Reload/restart resets reporting.

`context` identifies the outgoing conversation scan, not a file location. To locate a detection, inspect `/home/node/.pi/agent/secret-guard.log` inside the container only if permitted; otherwise ask the user to inspect `~/.pi-sandbox/agent/secret-guard.log` on the host. The log records source labels, message indexes, roles, timestamps and field paths, or tool call IDs. It contains no secret values or excerpts. Source labels identify where the matching credential was loaded, not necessarily where it entered the conversation. Never recover a redacted value or read credential files to investigate a warning.

Public model/provider metadata should remain visible. If it is unexpectedly redacted, report a false positive with non-secret source/location labels. Real credentials are still redacted even in fields named `model` or `provider`.

After guard changes, ask the user to run `/reload` to activate them.
