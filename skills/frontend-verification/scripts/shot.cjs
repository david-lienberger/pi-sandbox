#!/usr/bin/env node
// shot.cjs URL OUT.png [WIDTHxHEIGHT] [--full] [--click SELECTOR]...
//          [--auth entra [--claims FILE]] [--mock FILE] [--block URLGLOB]...
// Screenshot a page with the sandbox Chromium (playwright-core). Prints console errors and
// warnings, uncaught page errors, failed requests and HTTP >= 400 responses.
// Exit code 1 when any of those appeared, so it can gate a check.
//
// --auth entra   fake Microsoft Entra ID sign-in (see fake-entra.cjs). --claims: JSON object
//                of ID-token claims (name, preferred_username, roles, ...).
// --mock FILE    canned API responses (see mock-routes.cjs). Requests to a mocked origin
//                without an entry get 404 and are reported.
// --block GLOB   abort matching requests silently (third-party scripts such as monitoring).
const fs = require("fs");
const path = require("path");
const { chromium } = require("playwright-core");

const args = process.argv.slice(2);
const opts = { full: false, verbose: false, clicks: [], blocks: [], auth: null, claims: null, mock: null };
const pos = [];
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === "--full") opts.full = true;
  else if (a === "--verbose") opts.verbose = true;
  else if (a === "--click") opts.clicks.push(args[++i]);
  else if (a === "--block") opts.blocks.push(args[++i]);
  else if (a === "--auth") opts.auth = args[++i];
  else if (a === "--claims") opts.claims = args[++i];
  else if (a === "--mock") opts.mock = args[++i];
  else pos.push(a);
}
const [url, out, size = "1280x800"] = pos;
const usage = "usage: shot.cjs URL OUT.png [WxH] [--full] [--verbose] [--click SELECTOR]... [--auth entra [--claims FILE]] [--mock FILE] [--block GLOB]...";
if (!url || !out) { console.error(usage); process.exit(2); }
if (opts.auth && opts.auth !== "entra") { console.error(`shot.cjs: unknown --auth ${opts.auth} (supported: entra)`); process.exit(2); }
const [width, height] = size.split("x").map(Number);

(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN, headless: true });
  // A context (not browser.newPage) so routes also cover popups and new tabs
  const context = await browser.newContext({ viewport: { width, height } });
  let mocks = null;
  try {
    for (const glob of opts.blocks) await context.route(glob, (r) => r.abort("blockedbyclient"));
    if (opts.auth === "entra") {
      const claims = opts.claims ? JSON.parse(fs.readFileSync(opts.claims, "utf8")) : {};
      await require(path.join(__dirname, "fake-entra.cjs")).installFakeEntra(context, { claims });
    }
    if (opts.mock) mocks = await require(path.join(__dirname, "mock-routes.cjs")).installMocks(context, opts.mock);

    const page = await context.newPage();
    const problems = [];
    // "Failed to load resource" console lines repeat the HTTP/request-failed entries below.
    page.on("console", (m) => { if (["error", "warning"].includes(m.type()) && !m.text().startsWith("Failed to load resource")) problems.push(`console.${m.type()}: ${m.text()}`); });
    page.on("pageerror", (e) => problems.push(`pageerror: ${e.message}`));
    const noise = (u) => /\/favicon\.ico(\?|$)/.test(u);
    // ERR_ABORTED: cancelled by the page itself (navigation, sign-in redirect), not a failure
    const ignoredFailures = ["net::ERR_BLOCKED_BY_CLIENT", "net::ERR_ABORTED"];
    page.on("requestfailed", (r) => noise(r.url()) || ignoredFailures.some((e) => r.failure()?.errorText?.startsWith(e)) || problems.push(`request failed: ${r.url()} (${r.failure()?.errorText})`));
    page.on("response", (r) => { if (r.status() >= 400 && !noise(r.url())) problems.push(`HTTP ${r.status()}: ${r.url()}`); });

    await page.goto(url, { waitUntil: "networkidle", timeout: 30000 });
    if (opts.auth) {
      // The sign-in redirect lands on the app's redirect URI; go to the requested route afterwards
      await page.waitForLoadState("networkidle");
      if (new URL(page.url()).pathname !== new URL(url).pathname) {
        await page.goto(url, { waitUntil: "networkidle", timeout: 30000 });
      }
    }
    for (const sel of opts.clicks) { await page.click(sel, { timeout: 5000 }); await page.waitForLoadState("networkidle"); }
    await page.screenshot({ path: out, fullPage: opts.full });

    const trimProblem = (p) => {
      if (opts.verbose) return p;
      const lines = p.split(/\r?\n/);
      return lines.length <= 4 ? p : `${lines.slice(0, 4).join("\n")} ... (+${lines.length - 4} lines; pass --verbose)`;
    };
    const counts = new Map();
    for (const p of problems.map(trimProblem)) counts.set(p, (counts.get(p) || 0) + 1);
    for (const [p, n] of counts.entries()) console.log(n > 1 ? `${p} (x${n})` : p);
    if (mocks?.unmatched.length) console.log(`unmocked requests (404):\n  ${[...new Set(mocks.unmatched)].join("\n  ")}`);
    console.log(`final url: ${page.url()}`);
    console.log(`${problems.length} problem(s). screenshot: ${out} (${size}${opts.full ? ", full page" : ""})`);
    process.exitCode = problems.length ? 1 : 0;
  } finally {
    await browser.close();
  }
})().catch((e) => { console.error(`shot.cjs: ${e.message}`); process.exit(2); });
