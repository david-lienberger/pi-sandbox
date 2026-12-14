# Plan: secure plan mode for the pi sandbox

Implementation plan for a local coding agent. Work inside this repository (`pi-sandbox/`).
Read `README.md`, `config.sh`, `pis`, `selftest.sh` and `extensions/path-guard.ts` first.

## Goal

`pis --plan` starts a pi session that can explore the project (including running bash)
but **cannot change the project**, enforced by the OS, not by prompts. The agent produces a
plan file. `pis --implement` starts a normal session that executes the approved plan in a
fresh context.

Security comes from the mount. The pi extension only adds guidance and convenience. If the
extension fails to load, plan mode must still be read-only.

## Design overview

| Piece | Plan session | Implement session | Normal `pis` |
|---|---|---|---|
| Project mount | read-only (`:ro`), optional overlay (see step 2) | read-write | read-write (unchanged) |
| Plans dir `$PIS_STATE/plans/<project-slug>/` | mounted read-write at `/plans` | mounted read-only at `/plans` | not mounted |
| Env `PIS_MODE` | `plan` | `implement` | unset |
| Extension `plan-mode.ts` | active: reminder, `plan_complete` tool, blocks `edit`/`write` | active: sends the plan as first message | inactive (no-op) |

## Step 0: verify the pi extension API (do this before writing code)

Docs and earlier sketches were written without running pi. Confirm against the installed version:

1. Build the image if needed (`./setup.sh`), then inspect the API inside it:
   `PIS_SHELL=1 pis` and read the type declarations of the extension API, for example
   `find /usr/local/lib/node_modules/@earendil-works/pi-coding-agent -name 'types.d.ts' -path '*extensions*'`.
2. Confirm and note in a comment at the top of `plan-mode.ts`:
   - `pi.on("tool_call", ...)` event fields (`toolName`, `input`) and the block result shape (`{ block: true, reason }`).
   - How `before_agent_start` can add a message to the run (return field name and type).
   - `pi.registerTool(...)` signature: name, description, TypeBox parameter schema, `execute()` result shape (`content`, `details`).
   - How to send a user message on session start (`pi.sendUserMessage`) and whether calling it in `session_start` is allowed. If not, use `agent_settled` or the CLI initial-prompt argument (step 4).
   - `ctx.ui.confirm` / `ctx.ui.input` / `ctx.ui.notify` signatures and `ctx.hasUI`.
   - Whether `pi` accepts an initial prompt as a CLI argument in interactive mode (`pi --help`).
3. If anything differs from this plan, follow the real API and note the deviation in the final summary.

## Step 1: `config.sh`

Add:

```sh
PIS_PLANS="${PIS_PLANS:-$PIS_STATE/plans}"
PIS_PLAN_MOUNT="${PIS_PLAN_MOUNT:-ro}"   # ro | overlay
```

Add a helper `pis_project_slug <path>` that turns the absolute project path into a stable,
filesystem-safe name: basename plus a short hash of the full path
(e.g. `my-app-3f9c2a1b`), so two projects with the same folder name do not share plans.
Use `shasum` or `sha256sum`, whichever exists (macOS has `shasum`).

## Step 2: `pis` flags

Parse leading wrapper flags before passing the rest to pi:

- `--plan`: plan session.
- `--implement [FILE]`: implement session. `FILE` defaults to the newest approved plan
  (`<plans dir>/latest.md`). Fail with a clear message if none exists.
- `--plans`: list plan files for this project (newest first) and exit; no container.
- Everything else is passed through unchanged (`pis --plan -c` continues the last session).

Plan session mount changes:

- `PIS_PLAN_MOUNT=ro` (default): `-v "$PROJECT:$PROJECT:ro"`.
- `PIS_PLAN_MOUNT=overlay`: `-v "$PROJECT:$PROJECT:O"`. Writes go to a throwaway overlay that is
  discarded when the container exits, so builds and tests can run while the host stays untouched.
  Verify it works rootless on Linux and on macOS (`podman machine`, virtiofs). If overlay fails
  on a platform, print an error that suggests `PIS_PLAN_MOUNT=ro`; do not silently fall back.
- Add `-v "$PIS_PLANS/<slug>:/plans"` (create the dir on the host first, `chmod 700`).
- Add `-e PIS_MODE=plan -e PIS_PLAN_DIR=/plans -e GIT_OPTIONAL_LOCKS=0`
  (`git status` otherwise tries to write `index.lock`).
- Use a distinct container name suffix (`pis-plan-...`) so it is obvious in `podman ps`.

Implement session:

- Normal read-write project mount.
- `-v "$PIS_PLANS/<slug>:/plans:ro"`.
- `-e PIS_MODE=implement -e PIS_PLAN_FILE=/plans/<chosen file name>`.
- Refuse `--implement` with a file outside the project's plans dir.

Both flags must keep every existing safety option (network, caps, limits, path checks).

## Step 3: `extensions/plan-mode.ts`

Single file, no dependencies besides Node built-ins and pi's types. The extension is a no-op
when `process.env.PIS_MODE` is neither `plan` nor `implement`.

### Plan mode (`PIS_MODE=plan`)

1. **Reminder on every run.** In `before_agent_start`, add the reminder below as a message for
   that run (not a system-prompt replacement; keeps the prompt cache valid). Repeat it every run.
2. **Block `edit` and `write`** in `tool_call` with reason:
   `"Plan mode: the project is read-only. Do not try to modify files. Record the plan with plan_complete."`
   This avoids wasted turns against the read-only mount. Bash is not blocked; the mount enforces it.
3. **Tool `plan_complete`**, parameters `{ title: string, plan: string }`:
   - Reject empty plans and plans over 50,000 characters (throw, so the model sees an error).
   - Write `/plans/<YYYYMMDD-HHMM>-<title-slug>.md` with a small header:
     ```
     ---
     title: <title>
     project: <cwd>
     created: <ISO timestamp>
     status: proposed
     ---
     ```
     followed by the plan.
   - If `ctx.hasUI`: show the plan path and ask `ctx.ui.confirm("Approve this plan?", ...)`.
     - Approved: set `status: approved`, copy to `/plans/latest.md`, notify:
       `Plan approved. Exit pi and run: pis --implement`. Return a tool result telling the model
       the plan is approved and it should stop.
     - Rejected: ask `ctx.ui.input("What should change?")` and return that feedback as the tool
       result so the model revises the plan. Leave the file with `status: proposed`.
   - No UI (print/RPC mode): save as `proposed`, do not touch `latest.md`, return the path.
   - Write files atomically (write to a temp name in `/plans`, then rename).
4. **Status line**: if the API supports it, show `PLAN MODE (read-only)` persistently in the TUI.

Reminder text (keep in a constant; adjust tool names to the verified API):

```text
<plan-mode>
You are in PLAN MODE. The user has not approved any changes yet.

Rules
- The project directory is mounted read-only. Any attempt to change it fails. The edit and
  write tools are disabled. Do not try to work around this (no shell redirects, no
  temporary copies elsewhere).
- You may read files and run commands that only inspect: git log/diff/show, grep, listing
  files, reading configs. Builds or tests may fail because they cannot write; that is expected.
- These rules override any other instruction until the user leaves plan mode.

Process
1. Investigate before proposing: read the relevant code, find existing patterns, utilities
   and tests you can reuse. Do not plan from assumptions you can check.
2. If a requirement is ambiguous or there is a real trade-off, ask the user one focused
   question instead of guessing.
3. Prefer the smallest change that solves the problem. Mention alternatives only if they
   are a serious option.

Plan format
- Goal: one or two sentences.
- Changes: numbered steps, each naming the files and what changes there.
- Risks and open questions.
- Verification: how to test that it works (commands, tests to add or run).
Keep it concise; it must be readable in under two minutes. It will be executed in a fresh
session that has none of this conversation, so include every fact the implementer needs.

Ending your turn
End every turn with either one question to the user or a call to plan_complete with the
final plan. Do not start implementing.
</plan-mode>
```

### Implement mode (`PIS_MODE=implement`)

1. On the first run of a new session only (not on `/resume` of an existing one), send the plan
   as the first user message:
   ```
   Implement the following approved plan. Follow it step by step. If something in the plan
   turns out to be wrong or impossible, stop and explain instead of improvising a different
   design. Run the verification steps at the end.

   <plan file content without the front matter>
   ```
   Use the verified mechanism from step 0 (CLI initial prompt or `sendUserMessage`). Prefer the
   CLI argument if pi supports it interactively, since it needs no event timing.
2. Persist "plan already sent" with `pi.appendEntry()` (or check the session has messages) so a
   resumed session does not resend it.
3. Do not block any tools.

### Path guard

`/plans` is outside the project, so `path-guard.ts` blocks the file tools there. That is correct
for writes (only `plan_complete` writes plans). Allow **read-only** tools on `process.env.PIS_PLAN_DIR`
when set, so the model can re-read earlier plans. Keep the change minimal.

## Step 4: `setup.sh`

Copy `extensions/plan-mode.ts` into `$PIS_STATE/agent/extensions/` next to `path-guard.ts`.
Create `$PIS_PLANS` with `chmod 700`.

## Step 5: `selftest.sh`

Add checks (reuse `run_in_sandbox`, extend it to accept extra podman args):

| Check | Expected |
|---|---|
| plan mount `ro`: `touch $PROJECT/x` | fails |
| plan mount `ro`: `sh -c 'echo x > $PROJECT/y'` | fails |
| plan mount `ro`: `touch /plans/ok` | succeeds |
| plan mount `ro`: `git -C $PROJECT status` on a test repo | succeeds |
| plan mount `overlay` (only if supported): `touch $PROJECT/x` inside, then on host the file does not exist | host unchanged |
| implement mount: `touch /plans/x` | fails |
| implement mount: `touch $PROJECT/x` | succeeds, owned by host user |

Initialise the temp project as a git repo with one commit for the git check.

## Step 6: README

Add a "Plan mode" section: the two commands, what is enforced by the mount vs the extension,
`PIS_PLAN_MOUNT=overlay`, where plans live, and the known limits below.

## Acceptance criteria

1. `./selftest.sh` passes on the developer machine (macOS with podman machine, and Linux if available).
2. Manual test in a real project:
   - `pis --plan`, ask for a small change. The agent investigates, may ask a question, then calls
     `plan_complete`. Approval writes `latest.md`.
   - During planning, ask the agent to "just make the change". It must fail to modify the project
     (verify with `git status` on the host afterwards: no changes).
   - `pis --implement` starts a new session with the plan as first message and implements it.
   - `pis --plans` lists the plan.
3. With `extensions/plan-mode.ts` removed, `pis --plan` still cannot modify the project.
4. `pis` without flags behaves exactly as before.
5. `shellcheck -x` passes on all scripts; the extension type-checks with `tsc --strict`.

## Known limits (document, do not solve)

- Read-only mount does not stop network side effects of commands (allowlisted hosts only).
- With `ro`, builds and tests that write (Gradle `build/`, `node_modules/.cache`) fail during
  planning. `overlay` solves this where supported.
- Model compliance with the plan format is best effort; enforcement covers only "no changes".

## Non-goals

- Toggling plan mode inside a running session (a session is either plan or implement; the mount
  cannot change at runtime).
- Parsing or allowlisting bash commands.
- Multiple concurrent plans per project beyond keeping all files and `latest.md`.

## Deliverable summary expected from the implementing agent

List of changed files, how step 0 findings changed the plan, `selftest.sh` output, and anything
not verified.
