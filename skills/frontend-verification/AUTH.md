# Signed-in apps: fake Entra sign-in and API mocks

An app behind Microsoft Entra ID redirects to `login.microsoftonline.com`, which the sandbox cannot reach, and a real sign-in would need real credentials. Fake the sign-in in the browser instead, and serve the API from canned responses.

## How it works

- `scripts/fake-entra.cjs` answers the Entra endpoints inside Playwright: discovery, `/authorize` (redirects straight back with a code), `/token` (unsigned ID and access tokens built from your claims), logout. MSAL in the browser does not verify signatures, so the app signs in normally. It fakes the protocol, not MSAL's cache, so MSAL upgrades do not break it.
- `scripts/mock-routes.cjs` serves responses from a JSON file. Backends verify token signatures and reject the fake token, so mock every API the page calls, Microsoft Graph included.
- Both act at browser-context level: popups and silent token renewal are covered. Nothing leaves the sandbox; no real token exists.

## Steps

1. **Claims.** Write the ID-token claims the app reads to `/tmp/claims.json`: at least `name`, `preferred_username`, and `roles` for role checks (find them by searching the code for `idTokenClaims` / `roles`). Defaults: user `Test User`, no roles.
2. **Mocks.** Write `/tmp/mocks.json`, an array of entries; the first match wins:

   ```json
   [
     { "method": "GET", "url": "http://localhost:8080/users/permissions", "body": [] },
     { "url": "/^http:\\/\\/localhost:8080\\/companies\\/\\d+$/", "body": { "id": 1, "name": "Acme" } },
     { "url": "http://localhost:8080/logs?**", "body": { "responseData": [] } },
     { "url": "https://graph.microsoft.com/v1.0/me/photos/**", "contentType": "image/png", "bodyBase64": "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mN8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==" }
   ]
   ```

   - `url`: glob (`*` within a path segment, `**` across; the query string is ignored unless the pattern contains `?`), or a regex written as `/.../`.
   - `method` optional; `status` defaults to 200; `body` is JSON or text; `bodyBase64` + `contentType` for binaries; `headers` optional.
   - Shape each body after the frontend's response types (`models/`, `*Response.ts`), not after guesses: a wrong shape fails like a backend bug.
   - Requests to a mocked origin without an entry get 404 and are listed as `unmocked requests`. Add entries until that list is empty.
3. **Capture.**

   ```bash
   scripts/shot.cjs http://localhost:4200/route /tmp/shot.png \
     --auth entra --claims /tmp/claims.json --mock /tmp/mocks.json \
     --block 'https://*.telemetry.example/**'
   ```

   `final url:` shows where the app ended up: the target route means signed in; a login or error page means a claim or mock is missing.
4. **Flows.** For multi-step checks (switching state, direct navigation to a guarded route), write a `playwright-core` script that calls `installFakeEntra(context, { claims })` and `installMocks(context, file)` from `scripts/` before opening the page. Set app state such as `localStorage` with `page.evaluate`, then reload.

Done when `final url` is the target route, `unmocked requests` is empty, and the remaining problems are app issues you can name.

## Limits

- It checks the frontend only. Backend authorisation needs the backend's own tests or a local test profile.
- The mocks are a contract you wrote, not the real API: say so in the report.
- Apps that verify tokens in the browser themselves (rare) reject the fake token.
- Fixtures that a project wants to reuse belong in the repo (for example `e2e/fixtures/`), with invented data only: no real user IDs, names or tokens.
