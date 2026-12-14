---
name: frontend-verification
description: Verify frontend changes in the browser by screenshot and console. Use after changing UI, CSS, templates or components, and when asked to check how a page looks or behaves. Pis sandbox only.
---

# Frontend verification

A frontend change is done when you have **seen** it render and the console is clean, not when the code compiles.

## Sandbox facts

- Chromium is `$CHROME_BIN`, a wrapper that already adds `--no-sandbox`. Pass `--headless` yourself. If `$CHROME_BIN` is unset you are outside the pis sandbox: stop and say so.
- Reachable: `localhost` and the proxy allowlist. A page that loads other hosts renders without them.
- `playwright-core` is installed globally (no browsers). Launch with `chromium.launch({ executablePath: process.env.CHROME_BIN })`. In a project's own `@playwright/test` config, set `use: { launchOptions: { executablePath: process.env.CHROME_BIN } }`. Scripts use `require`, because ESM ignores `NODE_PATH`.
- Only `claude-*` and `gpt-*` models can read images. On any other model, verify through `--dump-dom` and console output, and say that nothing was seen.
- **Signed-in apps** (MSAL / Entra ID, a redirect to `login.microsoftonline.com`): the real sign-in is unreachable. Fake it and mock the API as described in [`AUTH.md`](AUTH.md).

## Loop

1. **Serve.** Start the dev server in the background (`npm start > /tmp/dev.log 2>&1 &`), then poll `curl -sf http://localhost:PORT` until it answers. A build error shows in `/tmp/dev.log`.
2. **Capture.** `scripts/shot.cjs http://localhost:PORT/route /tmp/shot-desktop.png` for desktop, and again with `390x844` for mobile. It prints console errors, page errors, failed requests and HTTP errors, and exits 1 if there were any. `--full` captures the whole page; `--click SELECTOR` clicks first (repeatable); `--block GLOB` silently aborts third-party hosts outside the allowlist (monitoring, map tiles) so they do not drown the report.
3. **Look.** `read` the PNG and compare it with what the task asked for: layout, spacing, text, states. Name what you checked.
4. **Interact** when the change is behaviour: `--click` covers simple flows. For forms and longer flows, write a short `playwright-core` script (`require`, `executablePath`), assert on the DOM, and screenshot the end state.
5. **Stop** the server (`kill %1`).

Run the project's own checks with the `project-verify` skill too: lint, typecheck and unit tests catch what a screenshot cannot.

Done when every screenshot matches the intent, the console shows no errors or failed requests, **and** the project checks pass. A new console error is a failure even when the screenshot looks right.

## Report

State per route and viewport: seen (screenshot read), inferred (DOM or code only), or not checked. Name anything mocked (sign-in, API responses): the screenshot proves the frontend, not the backend. Keep screenshots in `/tmp`, under 1500 px, never in the repo.
