// Run: node --test tests/secret-guard-mobile.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { redact, loadKnownSources } from "../extensions/secret-guard.ts";

test("PIS_MOBILE_TOKEN is a known secret and redacted wherever it appears", () => {
  const token = randomBytes(32).toString("hex"); // same shape pis generates
  const sources = loadKnownSources("/nonexistent", { PIS_MOBILE_TOKEN: token, PIS_MOBILE: "observe", HOME: "/home/node" });
  assert.deepEqual(sources, [{ value: token, sources: ["env:PIS_MOBILE_TOKEN"] }]);
  const known = sources.map((s) => s.value);
  for (const text of [
    `curl -H "Authorization: Bearer ${token}" --unix-socket /run/pis-mobile.sock http://bridge/devices`,
    `PIS_MOBILE_TOKEN=${token}`,
    `{"t":"${token}"}`,
    `plain ${token} text`,
  ]) {
    const r = redact(text, known);
    assert.ok(!r.text.includes(token), r.text);
    assert.ok(r.hits.includes("known-secret"), text);
  }
});
