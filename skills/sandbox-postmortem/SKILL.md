---
name: sandbox-postmortem
description: Write an actionable post-mortem of the current session when asked for a sandbox post-mortem after completing a real task. Pis sandbox only.
---

# Sandbox post-mortem

Turn the completed task's session evidence into a short report and prioritized sandbox improvements, not a task recap.

## Rules

- Cite only events observed in the current session. Never invent errors, commands, file paths, tool availability, turn counts, or token savings. Mark unavailable evidence as **unknown** and untested explanations as **hypotheses**.
- Respect `secret-guard`: keep redaction markers intact; never include or reconstruct redacted values, read credentials, or bypass a guard to gather evidence. Use non-secret error text and source/location labels.
- Default to returning the report in chat. If the user asks to save it, write inside the workspace, or `/plans` in `--plan` mode. Never save to `/tmp`; it disappears on container exit.
- Do not modify `pi-sandbox` itself unless the user explicitly asks. Recommendations are not authorization to implement them.

## Steps

1. **Bound the session.** State the real task, outcome, and verification status. Use the visible conversation and tool results; flag gaps in compacted or unavailable history rather than reconstructing them.
2. **Collect evidence.** Identify useful skills/tools/guardrails, friction, retries, noisy output, dead ends, and missing capabilities. Quote the exact non-secret command/error or identify the tool call. Count turns/retries only where the history supports it; distinguish tool calls from conversational turns. Do not rerun failures just to fill the report.
3. **Assess gaps.** Record whether the right CLIs and skills were actually available and used. Separate missing, blocked, undiscovered, and unsuitable tools. Explain what would have made this task faster or cheaper; label untested alternatives and avoid speculative installation lists.
4. **Map fixes.** Use the surfaces below, checking exact files only when readable and needed. For an uninspected target, name the known surface and mark the exact file **to verify**. Separate shared repo changes from local/team configuration; do not treat an intentional security boundary as a defect.
5. **Prioritize and report.** Rank fixes by observed impact and recurrence, with effort and a checkable acceptance criterion. Use P1 (blocked task/security issue), P2 (repeated friction/waste), P3 (minor improvement). Include only evidence-backed items; use **none observed** for empty sections.

## Fix surfaces

| Observed issue | Candidate surface / ownership |
|---|---|
| Missing shared CLI, runtime, system dependency | `Containerfile` — fix in repo |
| Missing public domain needed by a shared workflow | `proxy/allowlist.txt` — fix in repo, subject to security review |
| Internal/provider-specific domains, mirrors, DNS, CAs | `local/allowlist.txt`, `local/config.sh`, or other verified overlay file — local/team config |
| Guard/tool behavior or confusing diagnostics | `extensions/` — fix in repo; identify the observed extension and verify its file |
| Stale guidance, discovery failure, missing workflow | `skills/`, `agent/AGENTS.md` — fix in repo; identify the relevant skill/file |
| Mounts, modes, startup flags, environment wiring | `pis` — fix in repo, or local/team config if deployment-specific |
| Installation, image refresh, proxy reload, provisioning | `setup.sh` — fix in repo; distinguish stale local setup from an installer defect |

These are routing candidates, not findings. A blocked host alone does not justify expanding an allowlist.

## Report template

```markdown
# Sandbox post-mortem

## Task & outcome
<Task; completed/partial/blocked; checks run; evidence limitations>

## What worked well
- <Skill/tool/guardrail → concrete benefit; observed command/result>

## Friction & surprises
- <Missing tool, proxy/guard message, stale guidance, or environment quirk; exact evidence; impact>

## Wasted turns & token bloat
- <Retry/noisy output/dead end/context growth; observed count or unknown; avoidable action>

## Tooling & skill gaps
- <Available/used/missing/blocked/undiscovered capability; what would help; evidence or hypothesis>

## Prioritized fixes
| Priority | Fix & exact surface | Ownership | Session evidence | Expected benefit / effort | Acceptance check |
|---|---|---|---|---|---|
| <P1–P3> | <Small concrete change; verified path or surface + exact file to verify> | <fix in repo / local/team config> | <Exact safe error/command/tool call; count if known> | <Qualitative impact; small/medium/large effort> | <Observable success condition> |
```

Done when every recommendation traces to current-session evidence, ownership and a verification check, with no changes beyond an explicitly requested report file.
