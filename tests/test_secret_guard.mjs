// Run: node --test tests/test_secret_guard.mjs   (Node >= 22.18 strips the TypeScript types itself)
import test from "node:test";
import assert from "node:assert/strict";
import { redact, blockReason, loadKnown } from "../extensions/secret-guard.ts";

const fake = (n, c = "a") => c.repeat(n);

test("github tokens", () => {
  const r = redact(`GH_TOKEN=gho_${fake(36, "Ab1")}`);
  assert.match(r.text, /REDACTED:github-token/);
  assert.ok(!r.text.includes("gho_"));
});

test("artifactory header in settings.xml", () => {
  const xml = `<property>\n<name>X-JFrog-Art-Api</name>\n<value>cmVmdGtuOjAxOjE4MjEwNzIxMjA6${fake(24, "Xy")}</value>`;
  const r = redact(xml);
  assert.ok(!r.text.includes("cmVmdGtu"), r.text);
  assert.ok(r.hits.length > 0);
});

test("google api key, jwt, bearer, private key, url password", () => {
  const s = [
    "key=AIzaSy" + fake(33, "b"),
    "eyJhbGciOiJIUzI1NiJ9." + fake(20, "e") + "." + fake(20, "s"),
    "Authorization: Bearer " + fake(30, "t0k"),
    "-----BEGIN RSA PRIVATE KEY-----\nMIIabc\n-----END RSA PRIVATE KEY-----",
    "jdbc:postgresql://user:hunter22pw@db:5432/x",
  ].join("\n");
  const r = redact(s);
  for (const needle of ["AIzaSyA", "eyJhbGci", "t0kt0k", "MIIabc", "hunter22pw"]) assert.ok(!r.text.includes(needle), needle);
});

test("xml password and assignments", () => {
  assert.ok(!redact("<password>s3cretValue9</password>").text.includes("s3cretValue9"));
  assert.ok(!redact('"password": "hunter22pw"').text.includes("hunter22pw"));
  assert.ok(!redact("DB_PASSWORD=abc12345xyz").text.includes("abc12345xyz"));
});

test("known values are matched in any format", () => {
  const r = redact("the key is plainsecretvalue here", ["plainsecretvalue"]);
  assert.equal(r.text, "the key is <REDACTED:known-secret> here");
});

test("ordinary code and numbers are left alone", () => {
  for (const s of [
    '"max_tokens": 256, "totalTokens": 12345678',
    "const token = getToken()",
    "password: ${DB_PASSWORD}",
    "password = request.password",
    "secret: <REDACTED>",
    "https://example.com/path?x=1",
    "tokenizer=cl100k_base",
  ]) assert.equal(redact(s).text, s, s);
});

test("env values and pi login become known values", () => {
  const known = loadKnown("/nonexistent", { GH_TOKEN: "gho_supersecretvalue1", PIS_PG_PASSWORD: "pis", HOME: "/home/node" });
  assert.deepEqual(known, ["gho_supersecretvalue1"]);
});

test("blocks credential files and environment dumps", () => {
  assert.ok(blockReason("read", { path: "~/.m2/settings.xml" }));
  assert.ok(blockReason("read", { path: "/home/node/.pi/agent/kiro-gw.key" }));
  assert.ok(blockReason("read", { path: "/work/app/.env" }));
  assert.equal(blockReason("read", { path: "/work/app/.env.example" }), undefined);
  assert.ok(blockReason("bash", { command: "cat ~/.npmrc" }));
  assert.ok(blockReason("bash", { command: "env | sort" }));
  assert.ok(blockReason("bash", { command: "cat /proc/self/environ" }));
  assert.equal(blockReason("bash", { command: "echo $JAVA_HOME && mvn -v" }), undefined);
  assert.equal(blockReason("read", { path: "/work/app/src/main.ts" }), undefined);
});
