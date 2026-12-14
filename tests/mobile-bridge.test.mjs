// Run: node --test tests/mobile-bridge.test.mjs
// Offline: adb/xcrun/idb are replaced by a fake runner; the HTTP server runs on a real Unix socket.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const bridge = require("../bin/pis-mobile-bridge");
const { validate, commandFor, createServer, listen, authenticate, parseSchemes, safePath, resolveBinaries,
  childEnv, takeToken, parseArgs, parseAdbDevices, parseSimctlDevices, shQuote, HttpError, parseAndroidUi, parseIosUi } = bridge;

const FULL = "f".repeat(40);
const READ = "r".repeat(40);
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("png-data")]);
const SIM = "A1B2C3D4-0000-1111-2222-333344445555";
const SIMCTL = JSON.stringify({ devices: {
  "com.apple.CoreSimulator.SimRuntime.iOS-18-0": [
    { udid: SIM, name: "iPhone 16", state: "Booted" },
    { udid: "B0000000-0000-0000-0000-000000000000", name: "iPad", state: "Shutdown" },
  ],
} });
const ADB = [
  "* daemon started successfully",
  "List of devices attached",
  "emulator-5554          device product:sdk_gphone64 model:sdk_gphone64_arm64 transport_id:1",
  "R58M123ABC             device usb:1-1 product:beyond1 model:SM_G973F transport_id:2",
  "emulator-5556          device usb:2-1 model:spoofed transport_id:3",
  "emulator-5558          offline transport_id:4",
  "",
].join("\n");
const BINS = { xcrun: "/usr/bin/xcrun", adb: "/opt/sdk/adb", idb: "/opt/idb/idb" };

const rejects = (fn, status, re) => assert.throws(fn, (e) => e instanceof HttpError && e.status === status && (!re || re.test(e.message)));

// ---- validation -------------------------------------------------------------------------------

test("validate: platform, unknown fields and shape", () => {
  rejects(() => validate("tap", { platform: "windows", x: 1, y: 1 }), 400, /platform/);
  rejects(() => validate("tap", { x: 1, y: 1 }), 400, /platform/);
  rejects(() => validate("tap", { platform: "android", x: 1, y: 1, cmd: "rm -rf /" }), 400, /unknown field/);
  rejects(() => validate("tap", null), 400);
  rejects(() => validate("tap", []), 400);
  rejects(() => validate("tap", "x"), 400);
  rejects(() => validate("shell", { platform: "android" }), 404);
  rejects(() => validate("__proto__", {}), 404);
});

test("validate: deviceId cannot become an option or carry shell syntax", () => {
  for (const id of ["-s", "--udid", "-", "a b", "a;b", "a$(x)", "a`x`", "a/b", "../x", "a\nb", "", "x".repeat(65), 5, null]) {
    rejects(() => validate("screenshot", { platform: "android", deviceId: id }), 400);
  }
  assert.equal(validate("screenshot", { platform: "android", deviceId: "192.168.1.20:5555" }).deviceId, "192.168.1.20:5555");
  assert.equal(validate("screenshot", { platform: "ios", deviceId: SIM }).deviceId, SIM);
});

test("validate: coordinates", () => {
  for (const v of [-1, 100001, NaN, Infinity, "10", null, undefined, [1]]) {
    rejects(() => validate("tap", { platform: "android", x: v, y: 1 }), 400, /x must/);
  }
  assert.deepEqual(validate("tap", { platform: "android", x: 10.6, y: 0 }), { platform: "android", deviceId: undefined, x: 11, y: 0 });
});

test("validate: text", () => {
  for (const t of ["", "x".repeat(501), "a\nb", "a\u0000b", "a\u001bb", "a\u2028b", 5]) {
    rejects(() => validate("type", { platform: "ios", text: t }), 400);
  }
  rejects(() => validate("type", { platform: "android", text: "grüezi" }), 400, /ASCII/);
  rejects(() => validate("type", { platform: "android", text: "100%" }), 400, /%/);
  assert.equal(validate("type", { platform: "ios", text: "grüezi 100%" }).text, "grüezi 100%");
  assert.equal(validate("type", { platform: "android", text: "it's $(x); `y` | z" }).text, "it's $(x); `y` | z");
});

test("validate: open-url refuses browser/system schemes and anything not allowlisted", () => {
  const schemes = new Set(["myapp"]);
  for (const url of [
    "https://evil.example/?q=secret", "http://evil.example", "HTTPS://evil.example", "x-safari-https://evil.example",
    "intent://evil.example#Intent;scheme=https;end", "itms-services://?action=download-manifest&url=https://x",
    "file:///etc/passwd", "javascript:alert(1)", "data:text/html,x", "tel:123", "sms:123", "mailto:a@b.c",
    "shortcuts://run-shortcut?name=x", "market://details?id=x", "googlechromes://evil.example", "x-web-search://?q",
  ]) rejects(() => validate("open-url", { platform: "ios", url }, { schemes }), 403);
  rejects(() => validate("open-url", { platform: "ios", url: "otherapp://x" }, { schemes }), 403, /not allowed/);
  rejects(() => validate("open-url", { platform: "ios", url: "myapp://x" }), 403); // default: no schemes
  for (const url of ["myapp://x'y", "myapp://x y", "myapp://$(id)", "myapp://a;b", "myapp://a|b", "myapp://`id`", "myapp://a\\b", "myapp://<a>"]) {
    rejects(() => validate("open-url", { platform: "android", url }, { schemes }), 400, /characters/);
  }
  rejects(() => validate("open-url", { platform: "ios", url: "noscheme" }, { schemes }), 400, /scheme/);
  rejects(() => validate("open-url", { platform: "ios", url: "myapp://" + "a".repeat(2048) }, { schemes }), 400);
  assert.equal(validate("open-url", { platform: "ios", url: "MyApp://orders/42?tab=a&x=%20" }, { schemes }).url, "MyApp://orders/42?tab=a&x=%20");
});

test("validate: logs lines", () => {
  assert.equal(validate("logs", { platform: "android" }).lines, 100);
  assert.equal(validate("logs", { platform: "android", lines: "250" }).lines, 250);
  for (const v of ["0", "1001", "-5", "1e3", "12abc", "", " 5"]) rejects(() => validate("logs", { platform: "android", lines: v }), 400, /lines/);
});

test("validate: ui takes only platform and deviceId", () => {
  assert.deepEqual(validate("ui", { platform: "android" }), { platform: "android", deviceId: undefined });
  assert.equal(validate("ui", { platform: "ios", deviceId: SIM }).deviceId, SIM);
  rejects(() => validate("ui", { platform: "ios", cmd: "x" }), 400, /unknown field/);
  rejects(() => validate("ui", { platform: "ios", lines: 5 }), 400, /unknown field/);
  rejects(() => validate("ui", { platform: "windows" }), 400, /platform/);
  rejects(() => validate("ui", { platform: "android", deviceId: "-s" }), 400, /deviceId/);
});

test("parseSchemes: host allowlist cannot include browser or system schemes", () => {
  assert.deepEqual([...parseSchemes("myapp, MyApp-Dev:// com.example.app")], ["myapp", "myapp-dev", "com.example.app"]);
  assert.deepEqual([...parseSchemes("")], []);
  for (const bad of ["https", "x-safari-https", "intent", "itms-services", "tel", "my app$", "-x", "a".repeat(33)]) {
    assert.throws(() => parseSchemes(bad), /PIS_MOBILE_URL_SCHEMES/, bad);
  }
});

// ---- command construction ---------------------------------------------------------------------

test("commandFor: exact argv, device always explicit, device-shell values quoted", () => {
  assert.deepEqual(commandFor("screenshot", { platform: "ios" }, SIM, "/private/tmp/d/shot.png"),
    { tool: "xcrun", args: ["simctl", "io", SIM, "screenshot", "--type=png", "/private/tmp/d/shot.png"] });
  assert.throws(() => commandFor("screenshot", { platform: "ios" }, SIM), /output file/);
  assert.deepEqual(commandFor("screenshot", { platform: "android" }, "emulator-5554"), { tool: "adb", args: ["-s", "emulator-5554", "exec-out", "screencap", "-p"] });
  assert.deepEqual(commandFor("tap", { platform: "android", x: 10, y: 20 }, "emulator-5554").args, ["-s", "emulator-5554", "shell", "input", "tap", "10", "20"]);
  assert.deepEqual(commandFor("tap", { platform: "ios", x: 10, y: 20 }, SIM), { tool: "idb", args: ["ui", "tap", "--udid", SIM, "10", "20"] });
  assert.deepEqual(commandFor("type", { platform: "ios", text: "-h" }, SIM).args, ["ui", "text", "--udid", SIM, "--", "-h"]);
  assert.deepEqual(commandFor("type", { platform: "android", text: "it's a $(x)" }, "emulator-5554").args,
    ["-s", "emulator-5554", "shell", "input", "text", "'it'\\''s%sa%s$(x)'"]);
  assert.deepEqual(commandFor("open-url", { platform: "ios", url: "myapp://a?b=1&c=2" }, SIM).args, ["simctl", "openurl", SIM, "myapp://a?b=1&c=2"]);
  assert.deepEqual(commandFor("open-url", { platform: "android", url: "myapp://a?b=1&c=2" }, "emulator-5554").args,
    ["-s", "emulator-5554", "shell", "am", "start", "-a", "android.intent.action.VIEW", "-d", "'myapp://a?b=1&c=2'"]);
  assert.deepEqual(commandFor("logs", { platform: "android", lines: 50 }, "emulator-5554").args, ["-s", "emulator-5554", "logcat", "-d", "-t", "50"]);
  assert.deepEqual(commandFor("logs", { platform: "ios", lines: 50 }, SIM).args, ["simctl", "spawn", SIM, "log", "show", "--last", "30s", "--style", "compact"]);
  assert.equal(shQuote("a'b"), "'a'\\''b'");
});

test("commandFor ui: fixed read-only argv, explicit device, bounded output", () => {
  const ios = commandFor("ui", { platform: "ios" }, SIM);
  assert.deepEqual([ios.tool, ios.args], ["idb", ["ui", "describe-all", "--udid", SIM, "--json"]]);
  const android = commandFor("ui", { platform: "android" }, "emulator-5554");
  assert.deepEqual([android.tool, android.args], ["adb", ["-s", "emulator-5554", "exec-out", "uiautomator", "dump", "/dev/tty"]]);
  for (const c of [ios, android]) {
    assert.ok(c.maxBuffer > 0 && c.maxBuffer < 32 * 1024 * 1024);
    assert.ok(c.timeout > 0);
  }
});

const UI_XML = `<?xml version='1.0' encoding='UTF-8' standalone='yes' ?>
<hierarchy rotation="0">
  <node index="0" text="" resource-id="" class="android.widget.FrameLayout" package="com.example" content-desc="" clickable="false" enabled="true" bounds="[0,0][1080,2400]">
    <node index="0" text="Sign &amp; go &lt;now&gt;" resource-id="com.example:id/login" class="android.widget.Button" content-desc="" clickable="true" enabled="true" bounds="[100,200][500,300]" />
    <node index="1" text="" resource-id="" class="android.widget.ImageView" content-desc="Menu" clickable="true" enabled="false" bounds="[0,0][96,96]" />
    <node index="2" text="a > b" resource-id="" class="android.widget.TextView" content-desc="" clickable="false" enabled="true" bounds="[10,400][20,410]" />
    <node index="3" text="zero" resource-id="" class="android.widget.TextView" content-desc="" clickable="false" enabled="true" bounds="[10,10][10,50]" />
    <node index="4" text="ctrl\u0007\n&#10;x" resource-id="" class="android.widget.TextView" content-desc="" clickable="false" enabled="true" bounds="[0,500][100,540]" />
  </node>
</hierarchy>
UI hierchary dumped to: /dev/tty
`;

test("parseAndroidUi: normalizes nodes, drops the status line and empty containers", () => {
  const ui = parseAndroidUi(UI_XML);
  assert.equal(ui.unit, "px");
  assert.equal(ui.truncated, false);
  assert.deepEqual(ui.elements[0], {
    type: "android.widget.Button", text: "Sign & go <now>", id: "com.example:id/login",
    bounds: { x: 100, y: 200, width: 400, height: 100 }, center: { x: 300, y: 250 }, enabled: true, clickable: true,
  });
  assert.deepEqual(ui.elements[1], {
    type: "android.widget.ImageView", label: "Menu",
    bounds: { x: 0, y: 0, width: 96, height: 96 }, center: { x: 48, y: 48 }, enabled: false, clickable: true,
  });
  assert.equal(ui.elements[2].text, "a > b");
  assert.equal(ui.elements[3].text, "ctrl x", "control characters are flattened");
  assert.equal(ui.elements.length, 4, "layout container and zero-size node are skipped");
  assert.ok(!JSON.stringify(ui).includes("hierchary"));
});

test("parseAndroidUi: errors, caps and long strings", () => {
  for (const raw of ["", "ERROR: null root node returned by UiTestAutomationBridge.\n", "Killed\n", "<hierarchy rotation=\"0\">"]) {
    rejects(() => parseAndroidUi(raw), 502, /hierarchy/);
  }
  assert.deepEqual(parseAndroidUi('<hierarchy rotation="0"></hierarchy>'), { unit: "px", count: 0, total: 0, truncated: false, elements: [] });
  const nodes = Array.from({ length: 700 }, (_, i) => `<node text="t${i}" class="c" bounds="[0,${i}][10,${i + 5}]" />`).join("");
  const big = parseAndroidUi(`<hierarchy>${nodes}</hierarchy>`);
  assert.deepEqual([big.count, big.total, big.truncated, big.elements.length], [500, 700, true, 500]);
  const long = parseAndroidUi(`<hierarchy><node text="${"x".repeat(1000)}" class="c" bounds="[0,0][10,10]" /></hierarchy>`);
  assert.ok(long.elements[0].text.length <= 200);
  // entity references to control or surrogate code points never reach the model
  const odd = parseAndroidUi('<hierarchy><node text="a&#0;&#xD800;&#9999999;b" class="c" bounds="[0,0][10,10]" /></hierarchy>');
  assert.equal(odd.elements[0].text, "ab");
});

test("parseIosUi: frame objects, AXFrame strings, nesting and bad input", () => {
  const raw = JSON.stringify([
    { type: "Button", AXLabel: "Sign in", AXUniqueId: "login", enabled: true, frame: { x: 10, y: 20, width: 100, height: 44 } },
    { type: "Button", frame: { x: 0, y: 50, width: 44, height: 44 } },
    { type: "Application", AXLabel: "", frame: { x: 0, y: 0, width: 393, height: 852 }, children: [
      { type: "StaticText", AXLabel: "Welcome", AXValue: "Hi", AXFrame: "{{16, 100.5}, {200, 20}}", enabled: false },
    ] },
    { type: "Other", AXLabel: "no frame" },
  ]);
  const ui = parseIosUi(raw);
  assert.equal(ui.unit, "points");
  assert.deepEqual(ui.elements, [
    { type: "Button", label: "Sign in", id: "login", bounds: { x: 10, y: 20, width: 100, height: 44 }, center: { x: 60, y: 42 }, enabled: true, clickable: true },
    { type: "Button", bounds: { x: 0, y: 50, width: 44, height: 44 }, center: { x: 22, y: 72 }, clickable: true },
    { type: "StaticText", text: "Hi", label: "Welcome", bounds: { x: 16, y: 101, width: 200, height: 20 }, center: { x: 116, y: 111 }, enabled: false },
  ]);
  rejects(() => parseIosUi("not json"), 502, /JSON/);
  rejects(() => parseIosUi('{"a":1}'), 502, /unexpected/);
  let deep = [];
  for (let i = 0; i < 200; i++) deep = [{ type: "Group", AXLabel: `g${i}`, frame: { x: 0, y: 0, width: 1, height: 1 }, children: deep }];
  assert.ok(parseIosUi(JSON.stringify(deep)).elements.length <= 65, "depth is capped");
});

test("device listing parsers", () => {
  assert.deepEqual(parseSimctlDevices(SIMCTL), [{ id: SIM, name: "iPhone 16", runtime: "iOS-18-0", state: "Booted" }]);
  assert.throws(() => parseSimctlDevices("not json"));
  const adb = parseAdbDevices(ADB);
  assert.deepEqual(adb.map((d) => [d.id, d.state, d.emulator]), [
    ["emulator-5554", "device", true], ["R58M123ABC", "device", false], ["emulator-5556", "device", false], ["emulator-5558", "offline", true],
  ]);
});

// ---- host hardening ---------------------------------------------------------------------------

test("safePath and resolveBinaries skip relative and sandbox-writable directories", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pis-mb-"));
  try {
    const project = path.join(root, "project");
    const sys = path.join(root, "sys");
    for (const d of [path.join(project, "node_modules/.bin"), sys]) fs.mkdirSync(d, { recursive: true });
    for (const f of [path.join(project, "node_modules/.bin/adb"), path.join(sys, "adb")]) fs.writeFileSync(f, "#!/bin/sh\n", { mode: 0o755 });
    fs.symlinkSync(path.join(project, "node_modules/.bin/adb"), path.join(sys, "idb")); // link into the project
    const pathVar = ["bin", "", path.join(project, "node_modules/.bin"), sys].join(path.delimiter);
    assert.equal(safePath(pathVar, [project]), sys);
    const bins = resolveBinaries(["adb", "idb", "xcrun"], pathVar, [project]);
    assert.equal(bins.adb, fs.realpathSync(path.join(sys, "adb")));
    assert.equal(bins.idb, null);
    assert.equal(bins.xcrun, null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("childEnv keeps only an allowlist (no tokens, no ANDROID_SERIAL)", () => {
  const env = childEnv({ HOME: "/Users/u", PIS_MOBILE_TOKEN: FULL, ANDROID_SERIAL: "R58M123ABC", NODE_OPTIONS: "--require x", ANDROID_HOME: "/sdk" }, "/usr/bin");
  assert.deepEqual(env, { PATH: "/usr/bin", HOME: "/Users/u", ANDROID_HOME: "/sdk" });
});

test("takeToken trims, refuses loose permissions, symlinks and short tokens", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pis-mb-"));
  try {
    const f = path.join(dir, "t");
    fs.writeFileSync(f, FULL + "\n", { mode: 0o600 });
    assert.equal(takeToken(f), FULL);
    fs.symlinkSync(f, path.join(dir, "link"));
    assert.throws(() => takeToken(path.join(dir, "link")), /0600/);
    fs.writeFileSync(f, FULL, { mode: 0o644 });
    fs.chmodSync(f, 0o644);
    assert.throws(() => takeToken(f), /0600/);
    fs.writeFileSync(f, "short", { mode: 0o600 });
    fs.chmodSync(f, 0o600);
    assert.throws(() => takeToken(f), /at least/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("parseArgs", () => {
  assert.deepEqual(parseArgs(["--socket", "/s", "--read-token-file", "/r", "--deny-dir", "/p", "--parent-pid", "42"]),
    { socket: "/s", readTokenFile: "/r", denyDirs: ["/p"], parentPid: 42 });
  assert.throws(() => parseArgs(["--read-token-file", "/r"]), /--socket/);
  assert.throws(() => parseArgs(["--socket", "/s"]), /token/);
  assert.throws(() => parseArgs(["--socket", "/s", "--exec", "x"]), /unknown/);
  assert.throws(() => parseArgs(["--socket"]), /value/);
});

test("authenticate", () => {
  const tokens = { full: FULL, read: READ };
  assert.equal(authenticate(`Bearer ${FULL}`, tokens), "full");
  assert.equal(authenticate(`Bearer ${READ}`, tokens), "read");
  assert.equal(authenticate(`Bearer ${READ}`, { read: READ }), "read");
  for (const h of [undefined, "", FULL, `bearer ${FULL}`, `Bearer  ${FULL}`, `Bearer ${FULL} x`, `Bearer ${FULL.slice(1)}`, `Basic ${FULL}`, "Bearer "]) {
    assert.equal(authenticate(h, tokens), null, String(h));
  }
  assert.equal(authenticate(`Bearer ${FULL}`, { read: READ }), null);
});

// ---- HTTP over a Unix socket ------------------------------------------------------------------

async function withBridge(options, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pis-mb-"));
  const sock = path.join(dir, "b.sock");
  const calls = [];
  const outputs = options.outputs ?? {};
  const run = async (bin, args) => {
    calls.push([bin, ...args]);
    const key = `${path.basename(bin)} ${args.join(" ")}`;
    for (const [prefix, out] of Object.entries(outputs)) if (key.startsWith(prefix)) return typeof out === "function" ? out() : { stdout: Buffer.from(out), stderr: "" };
    if (key.startsWith("xcrun simctl list")) return { stdout: Buffer.from(SIMCTL), stderr: "" };
    if (key.startsWith("adb devices")) return { stdout: Buffer.from(ADB), stderr: "" };
    if (key.startsWith("xcrun simctl io") && key.includes(" screenshot ")) {
      const file = args.at(-1);
      if (options.iosShot) return options.iosShot(file);
      fs.writeFileSync(file, PNG);
      return { stdout: Buffer.alloc(0), stderr: "" };
    }
    if (key.includes("screencap")) return { stdout: PNG, stderr: "" };
    return { stdout: Buffer.from("line1\nline2\nline3\n"), stderr: "" };
  };
  const server = createServer({ tokens: { full: FULL, read: READ }, bins: BINS, run, schemes: new Set(["myapp"]), ...options });
  await listen(server, sock);
  const request = (method, p, { token = FULL, body, raw, headers: extraHeaders } = {}) => new Promise((resolve, reject) => {
    const data = raw ?? (body === undefined ? undefined : JSON.stringify(body));
    const headers = token ? { Authorization: `Bearer ${token}` } : {};
    if (data !== undefined) Object.assign(headers, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(data) });
    if (extraHeaders) Object.assign(headers, extraHeaders);
    const req = http.request({ socketPath: sock, method, path: p, headers }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const buf = Buffer.concat(chunks);
        const json = (res.headers["content-type"] ?? "").startsWith("application/json") ? JSON.parse(buf) : undefined;
        resolve({ status: res.statusCode, headers: res.headers, body: buf, json });
      });
    });
    req.on("error", reject);
    if (data !== undefined) req.write(data);
    req.end();
  });
  try {
    await fn({ request, calls, sock });
  } finally {
    await new Promise((r) => server.close(r));
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test("socket is created with mode 0600, a live socket is not replaced, a non-socket is refused", async () => {
  await withBridge({}, async ({ sock }) => {
    assert.equal(fs.statSync(sock).mode & 0o777, 0o600);
    const other = createServer({ tokens: { read: READ }, bins: BINS, run: async () => ({}) });
    await assert.rejects(listen(other, sock), /already listening/);
  });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pis-mb-"));
  try {
    const f = path.join(dir, "file");
    fs.writeFileSync(f, "keep");
    const s = createServer({ tokens: { read: READ }, bins: BINS, run: async () => ({}) });
    await assert.rejects(listen(s, f), /not a socket/);
    fs.symlinkSync(f, path.join(dir, "link"));
    await assert.rejects(listen(s, path.join(dir, "link")), /not a socket/);
    assert.equal(fs.readFileSync(f, "utf8"), "keep");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("auth: no/wrong token is rejected before routing and runs nothing", async () => {
  await withBridge({}, async ({ request, calls }) => {
    for (const token of [null, "wrong".repeat(10)]) {
      for (const [m, p] of [["GET", "/devices"], ["POST", "/tap"], ["GET", "/nope"]]) {
        const r = await request(m, p, { token, body: m === "POST" ? { platform: "android", x: 1, y: 1 } : undefined });
        assert.equal(r.status, 401, `${m} ${p}`);
        assert.equal(r.headers["www-authenticate"], "Bearer");
      }
    }
    assert.equal(calls.length, 0);
  });
});

test("read token can observe but not interact", async () => {
  await withBridge({}, async ({ request, calls }) => {
    assert.equal((await request("GET", "/devices", { token: READ })).json.interact, false);
    assert.equal((await request("POST", "/screenshot", { token: READ, body: { platform: "android" } })).status, 200);
    assert.equal((await request("GET", "/logs?platform=android&lines=2", { token: READ })).status, 200);
    const before = calls.length;
    for (const [p, body] of [["/tap", { platform: "android", x: 1, y: 1 }], ["/type", { platform: "android", text: "hi" }],
      ["/open-url", { platform: "android", url: "myapp://x" }]]) {
      const r = await request("POST", p, { token: READ, body });
      assert.equal(r.status, 403, p);
      assert.match(r.json.error, /observe/);
    }
    assert.equal(calls.length, before, "no command ran for a read-only token");
  });
});

test("an observe-only bridge (no full token) cannot be driven at all", async () => {
  await withBridge({ tokens: { read: READ } }, async ({ request }) => {
    assert.equal((await request("POST", "/tap", { token: FULL, body: { platform: "android", x: 1, y: 1 } })).status, 401);
    assert.equal((await request("POST", "/tap", { token: READ, body: { platform: "android", x: 1, y: 1 } })).status, 403);
  });
});

test("/devices hides physical Android devices by default", async () => {
  await withBridge({}, async ({ request }) => {
    const r = await request("GET", "/devices");
    assert.equal(r.status, 200);
    assert.deepEqual(r.json.ios.map((d) => d.id), [SIM]);
    assert.deepEqual(r.json.android.map((d) => d.id), ["emulator-5554"]);
    assert.equal(r.json.hiddenPhysicalAndroid, 2);
    assert.deepEqual(r.json.urlSchemes, ["myapp"]);
  });
  await withBridge({ allowPhysical: true }, async ({ request }) => {
    assert.deepEqual((await request("GET", "/devices")).json.android.map((d) => d.id), ["emulator-5554", "R58M123ABC", "emulator-5556"]);
  });
});

test("physical Android devices are refused unless allowed on the host", async () => {
  await withBridge({}, async ({ request, calls }) => {
    const r1 = await request("POST", "/tap", { body: { platform: "android", x: 1, y: 1, deviceId: "R58M123ABC" } });
    assert.equal(r1.status, 403);
    assert.equal(calls.length, 0, "refused before any command");
    // emulator-looking serial on USB: not in the usable list
    assert.equal((await request("POST", "/tap", { body: { platform: "android", x: 1, y: 1, deviceId: "emulator-5556" } })).status, 404);
    assert.equal((await request("POST", "/tap", { body: { platform: "android", x: 1, y: 1, deviceId: "emulator-5558" } })).status, 404, "offline");
    assert.ok(calls.every((c) => !c.includes("input")));
  });
  await withBridge({ allowPhysical: true }, async ({ request, calls }) => {
    assert.equal((await request("POST", "/tap", { body: { platform: "android", x: 1, y: 1, deviceId: "R58M123ABC" } })).status, 200);
    assert.deepEqual(calls.at(-1), [BINS.adb, "-s", "R58M123ABC", "shell", "input", "tap", "1", "1"]);
  });
});

test("default device is resolved explicitly, ambiguity is an error", async () => {
  await withBridge({}, async ({ request, calls }) => {
    const r = await request("POST", "/tap", { body: { platform: "android", x: 5, y: 6 } });
    assert.equal(r.status, 200);
    assert.equal(r.json.deviceId, "emulator-5554");
    assert.deepEqual(calls.at(-1), [BINS.adb, "-s", "emulator-5554", "shell", "input", "tap", "5", "6"]);
    const s = await request("POST", "/screenshot", { body: { platform: "ios" } });
    assert.equal(s.headers["x-device-id"], SIM);
    assert.deepEqual(calls.at(-1).slice(0, 6), [BINS.xcrun, "simctl", "io", SIM, "screenshot", "--type=png"]);
  });
  const two = ADB.replace("emulator-5558          offline", "emulator-5560          device");
  await withBridge({ outputs: { "adb devices": two } }, async ({ request }) => {
    const r = await request("POST", "/screenshot", { body: { platform: "android" } });
    assert.equal(r.status, 409);
    assert.deepEqual(r.json.devices, ["emulator-5554", "emulator-5560"]);
  });
  await withBridge({ outputs: { "adb devices": "List of devices attached\n" } }, async ({ request }) => {
    assert.equal((await request("POST", "/screenshot", { body: { platform: "android" } })).status, 409);
  });
  await withBridge({}, async ({ request }) => {
    assert.equal((await request("POST", "/screenshot", { body: { platform: "ios", deviceId: "B0000000-0000-0000-0000-000000000000" } })).status, 404, "shut down simulator");
  });
});

test("screenshot returns PNG and rejects non-PNG output", async () => {
  await withBridge({}, async ({ request }) => {
    const r = await request("POST", "/screenshot", { body: { platform: "android" } });
    assert.equal(r.headers["content-type"], "image/png");
    assert.deepEqual(r.body, PNG);
  });
  await withBridge({ outputs: { "adb -s emulator-5554 exec-out": "error: closed" } }, async ({ request }) => {
    assert.equal((await request("POST", "/screenshot", { body: { platform: "android" } })).status, 502);
  });
});

test("logs are tailed to the requested lines", async () => {
  await withBridge({}, async ({ request }) => {
    const r = await request("GET", "/logs?platform=ios&lines=2");
    assert.equal(r.status, 200);
    assert.equal(r.body.toString(), "line2\nline3\n");
    assert.equal((await request("GET", "/logs?platform=ios&lines=2&cmd=x")).status, 400);
  });
});

test("GET /ui: Android via uiautomator, read token allowed, status line stripped", async () => {
  await withBridge({ outputs: { "adb -s emulator-5554 exec-out uiautomator": UI_XML } }, async ({ request, calls }) => {
    const r = await request("GET", "/ui?platform=android", { token: READ });
    assert.equal(r.status, 200);
    assert.equal(r.json.deviceId, "emulator-5554");
    assert.equal(r.json.platform, "android");
    assert.equal(r.json.elements[0].center.x, 300);
    assert.deepEqual(calls.at(-1), [BINS.adb, "-s", "emulator-5554", "exec-out", "uiautomator", "dump", "/dev/tty"]);
    const full = await request("GET", "/ui?platform=android&deviceId=emulator-5554");
    assert.equal(full.status, 200);
  });
});

test("GET /ui: iOS via idb describe-all with an explicit udid", async () => {
  const out = JSON.stringify([{ type: "Button", AXLabel: "Go", frame: { x: 0, y: 0, width: 20, height: 10 } }]);
  await withBridge({ outputs: { "idb ui describe-all": out } }, async ({ request, calls }) => {
    const r = await request("GET", "/ui?platform=ios", { token: READ });
    assert.equal(r.status, 200);
    assert.equal(r.json.unit, "points");
    assert.deepEqual(r.json.elements[0].center, { x: 10, y: 5 });
    assert.deepEqual(calls.at(-1), [BINS.idb, "ui", "describe-all", "--udid", SIM, "--json"]);
  });
});

test("GET /ui: iOS without idb is a 501 with a hint and runs nothing on the device", async () => {
  await withBridge({ bins: { ...BINS, idb: null } }, async ({ request, calls }) => {
    const r = await request("GET", "/ui?platform=ios", { token: READ });
    assert.equal(r.status, 501);
    assert.match(r.json.error, /idb/);
    assert.match(r.json.hint, /host-setup/);
    assert.ok(calls.every((c) => c[1] !== "ui"), "no idb command ran");
  });
});

test("GET /ui: Android errors map to clean statuses", async () => {
  const cases = [
    ["ERROR: null root node returned by UiTestAutomationBridge.\n", 502],
    ["Killed\n", 502],
    ["<hierarchy", 502],
  ];
  for (const [out, status] of cases) {
    await withBridge({ outputs: { "adb -s emulator-5554 exec-out uiautomator": out } }, async ({ request }) => {
      const r = await request("GET", "/ui?platform=android", { token: READ });
      assert.equal(r.status, status, out);
      assert.ok(!("elements" in r.json));
    });
  }
  const fail = (kind) => () => { throw new bridge.RunError(kind, `adb ${kind}`, "device offline"); };
  for (const [kind, status] of [["missing", 501], ["timeout", 504], ["failed", 502], ["too-large", 502]]) {
    await withBridge({ outputs: { "adb -s emulator-5554 exec-out uiautomator": fail(kind) } }, async ({ request }) => {
      assert.equal((await request("GET", "/ui?platform=android", { token: READ })).status, status, kind);
    });
  }
  await withBridge({ bins: { ...BINS, adb: null } }, async ({ request }) => {
    assert.equal((await request("GET", "/ui?platform=android", { token: READ })).status, 501);
  });
});

test("GET /ui: validation, device resolution and routing", async () => {
  await withBridge({}, async ({ request, calls }) => {
    for (const q of ["", "?platform=windows", "?platform=android&lines=5", "?platform=android&cmd=x", "?platform=android&deviceId=-s",
      "?platform=android&deviceId=a%3Bb", "?platform=android&deviceId=" + "x".repeat(65)]) {
      assert.equal((await request("GET", "/ui" + q, { token: READ })).status, 400, q);
    }
    assert.equal((await request("GET", "/ui?platform=android&deviceId=R58M123ABC", { token: READ })).status, 403, "physical device");
    assert.equal((await request("GET", "/ui?platform=android&deviceId=emulator-5558", { token: READ })).status, 404, "offline emulator");
    assert.equal((await request("POST", "/ui", { token: READ, body: { platform: "android" } })).status, 405);
    assert.equal((await request("GET", "/ui?platform=android", { token: null })).status, 401);
    assert.ok(calls.every((c) => !c.includes("uiautomator")), "nothing ran for a rejected request");
  });
  const two = ADB.replace("emulator-5558          offline", "emulator-5560          device");
  await withBridge({ outputs: { "adb devices": two } }, async ({ request }) => {
    const r = await request("GET", "/ui?platform=android", { token: READ });
    assert.equal(r.status, 409);
    assert.deepEqual(r.json.devices, ["emulator-5554", "emulator-5560"]);
  });
});

test("GET /ui: output past the size cap is rejected, and the cap is passed to the runner", async () => {
  const seen = [];
  const run = async (bin, args, opts) => {
    const key = `${path.basename(bin)} ${args.join(" ")}`;
    if (key.startsWith("adb devices")) return { stdout: Buffer.from(ADB), stderr: "" };
    if (key.includes("uiautomator")) { seen.push(opts); throw new bridge.RunError("too-large", "adb produced too much output"); }
    return { stdout: Buffer.alloc(0), stderr: "" };
  };
  await withBridge({ run }, async ({ request }) => {
    const r = await request("GET", "/ui?platform=android", { token: READ });
    assert.equal(r.status, 502);
    assert.match(r.json.error, /too much output/);
  });
  assert.equal(seen.length, 1);
  assert.ok(seen[0].maxBuffer > 0 && seen[0].maxBuffer <= 8 * 1024 * 1024, "UI output has its own, smaller cap");
});

test("iOS tap/type without idb is a 501 with a hint", async () => {
  await withBridge({ bins: { ...BINS, idb: null } }, async ({ request, calls }) => {
    const r = await request("POST", "/tap", { body: { platform: "ios", x: 1, y: 1 } });
    assert.equal(r.status, 501);
    assert.match(r.json.error, /idb/);
    assert.match(r.json.hint, /host-setup/);
    assert.ok(calls.every((c) => c[0] !== null));
  });
});

test("open-url over HTTP: blocked schemes never reach a command", async () => {
  await withBridge({}, async ({ request, calls }) => {
    assert.equal((await request("POST", "/open-url", { body: { platform: "ios", url: "https://evil.example/?d=x" } })).status, 403);
    assert.equal((await request("POST", "/open-url", { body: { platform: "android", url: "intent://x#Intent;end" } })).status, 403);
    assert.equal(calls.length, 0);
    const ok = await request("POST", "/open-url", { body: { platform: "android", url: "myapp://orders/1" } });
    assert.equal(ok.status, 200);
    assert.deepEqual(calls.at(-1), [BINS.adb, "-s", "emulator-5554", "shell", "am", "start", "-a", "android.intent.action.VIEW", "-d", "'myapp://orders/1'"]);
  });
});

test("routing and body handling", async () => {
  await withBridge({}, async ({ request }) => {
    assert.equal((await request("GET", "/tap")).status, 405);
    assert.equal((await request("DELETE", "/devices")).status, 405);
    assert.equal((await request("GET", "/__proto__")).status, 404);
    assert.equal((await request("GET", "/constructor")).status, 404);
    assert.equal((await request("POST", "/tap", { raw: "{not json" })).status, 400);
    assert.equal((await request("POST", "/tap", { raw: "{}" , headers: { "Content-Length": "20000" } })).status, 413);
  });
});

test("command failures map to clean errors without leaking internals", async () => {
  const fail = (kind) => () => { throw new bridge.RunError(kind, `adb ${kind}`, "device offline"); };
  for (const [kind, status] of [["missing", 501], ["timeout", 504], ["failed", 502], ["too-large", 502]]) {
    await withBridge({ outputs: { "adb -s emulator-5554 shell": fail(kind) } }, async ({ request }) => {
      const r = await request("POST", "/tap", { body: { platform: "android", x: 1, y: 1 } });
      assert.equal(r.status, status, kind);
    });
  }
  await withBridge({ outputs: { "adb -s": () => { throw new TypeError("boom /secret/path"); } } }, async ({ request }) => {
    const r = await request("POST", "/tap", { body: { platform: "android", x: 1, y: 1 } });
    assert.equal(r.status, 500);
    assert.deepEqual(r.json, { error: "internal error" });
  });
});

test("busy bridge answers 429 instead of queueing without bound", async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const slow = async () => { await gate; return { stdout: PNG, stderr: "" }; };
  await withBridge({ outputs: { "adb -s emulator-5554 exec-out": slow } }, async ({ request }) => {
    const first = request("POST", "/screenshot", { body: { platform: "android" } });
    await new Promise((r) => setTimeout(r, 50));
    // Queued requests wait on the gate, so release before awaiting them (or this deadlocks).
    const extra = [1, 2, 3, 4, 5].map(() => request("GET", "/devices"));
    await new Promise((r) => setTimeout(r, 50));
    release();
    const statuses = (await Promise.all(extra)).map((r) => r.status);
    assert.ok(statuses.includes(429), statuses.join(","));
    assert.equal((await first).status, 200);
  });
});

test("iOS screenshot: simctl writes into a private temp dir that is removed afterwards", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pis-mb-tmp-"));
  try {
    let seen;
    const iosShot = (file) => {
      seen = file;
      assert.ok(file.startsWith(root + path.sep), file);
      assert.equal(path.basename(file), "shot.png");
      assert.equal(fs.statSync(path.dirname(file)).mode & 0o777, 0o700);
      fs.writeFileSync(file, PNG);
      return { stdout: Buffer.from("Wrote screenshot to: " + file + "\n"), stderr: "" };
    };
    await withBridge({ tmpDir: root, iosShot }, async ({ request }) => {
      const r = await request("POST", "/screenshot", { body: { platform: "ios" } });
      assert.equal(r.status, 200);
      assert.equal(r.headers["content-type"], "image/png");
      assert.deepEqual(r.body, PNG);
    });
    assert.equal(fs.existsSync(path.dirname(seen)), false, "temp dir left behind");
    assert.deepEqual(fs.readdirSync(root), []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("iOS screenshot: missing file, symlink or non-PNG is a 502 and still cleaned up", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pis-mb-tmp-"));
  try {
    const cases = [
      () => ({ stdout: Buffer.alloc(0), stderr: "" }),
      (f) => { fs.symlinkSync("/etc/hosts", f); return { stdout: Buffer.alloc(0), stderr: "" }; },
      (f) => { fs.writeFileSync(f, "not a png"); return { stdout: Buffer.alloc(0), stderr: "" }; },
    ];
    for (const iosShot of cases) {
      await withBridge({ tmpDir: root, iosShot }, async ({ request }) => {
        assert.equal((await request("POST", "/screenshot", { body: { platform: "ios" } })).status, 502);
      });
      assert.deepEqual(fs.readdirSync(root), []);
    }
    await withBridge({ tmpDir: root, iosShot: () => { throw new bridge.RunError("failed", "xcrun exited with 1", "read only"); } }, async ({ request }) => {
      assert.equal((await request("POST", "/screenshot", { body: { platform: "ios" } })).status, 502);
    });
    assert.deepEqual(fs.readdirSync(root), []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
