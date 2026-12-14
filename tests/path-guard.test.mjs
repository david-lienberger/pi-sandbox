import assert from "node:assert/strict";
import test, { after } from "node:test";
import fs from "node:fs";
import path from "node:path";

// Use real directories: macOS /home resolves differently from the container.
const home = fs.realpathSync(fs.mkdtempSync(path.join(process.cwd(), ".path-guard-")));
const project = path.join(home, "project");
fs.mkdirSync(project);
const agent = path.join(home, ".pi/agent");
for (const dir of ["skills/tdd", "sandbox-skills/frontend-verification/scripts"]) {
  fs.mkdirSync(path.join(agent, dir), { recursive: true });
}
after(() => fs.rmSync(home, { recursive: true, force: true }));
process.env.HOME = home;
delete process.env.PIS_EXTRA_RO;
delete process.env.PIS_EXTRA_RW;
delete process.env.PIS_PLAN_DIR;
const { default: register } = await import("../extensions/path-guard.ts");
let guard;
register({ on(event, handler) {
  assert.equal(event, "tool_call");
  guard = handler;
} });
const check = (toolName, path) => guard({ toolName, input: { path } }, { cwd: project });
const skill = path.join(agent, "sandbox-skills/frontend-verification/SKILL.md");

test("read can load the sandbox-only frontend-verification skill", async () => {
  assert.equal(await check("read", skill), undefined);
});

test("inspection tools can access sandbox skill supporting files", async () => {
  for (const tool of ["read", "ls", "grep", "find"]) {
    assert.equal(await check(tool, path.join(agent, "sandbox-skills/frontend-verification/scripts/shot.cjs")), undefined);
  }
});

test("sandbox skills remain protected from file-tool writes", async () => {
  for (const tool of ["write", "edit"]) {
    assert.equal((await check(tool, skill))?.block, true);
  }
});

test("read does not gain access to other agent config or similarly named directories", async () => {
  for (const path of [
    `${agent}/auth.json`,
    `${agent}/sandbox-skills-other/SKILL.md`,
    `${agent}/sandbox-skills/../auth.json`,
  ]) {
    assert.equal((await check("read", path))?.block, true);
  }
});

test("shared skills remain readable", async () => {
  assert.equal(await check("read", path.join(agent, "skills/tdd/SKILL.md")), undefined);
});
