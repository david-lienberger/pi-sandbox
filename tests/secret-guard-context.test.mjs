import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import guard from '../extensions/secret-guard.ts';

// Synthetic values assembled at runtime; never use real credentials in fixtures.
const secret = ['synthetic', 'credential', '123456'].join('-');
function harness() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-test-'));
  const handlers = new Map();
  const notices = [];
  guard({ on: (name, handler) => handlers.set(name, handler) }, {
    agentDir: dir, env: { TEST_TOKEN: secret },
  });
  const ctx = { hasUI: true, ui: { notify: text => notices.push(text) } };
  return { dir, handlers, notices, ctx, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

test('context counts a distinct value once across messages and repeated requests', async () => {
  const h = harness();
  try {
    const messages = Array.from({ length: 19 }, (_, i) => ({ role: 'user', content: `${i}: ${secret}` }));
    const first = await h.handlers.get('context')({ messages }, h.ctx);
    assert.ok(first.messages.every(m => !m.content.includes(secret)), 'every occurrence must be redacted');
    assert.match(h.notices[0], /known-secret×1\b/);
    const replay = await h.handlers.get('context')({ messages: [...messages, { role: 'user', content: secret }] }, h.ctx);
    assert.ok(replay.messages.every(m => !m.content.includes(secret)), 'replays must still be redacted');
    assert.equal(h.notices.length, 1, 'already reported values must not warn again');
    const log = fs.readFileSync(path.join(h.dir, 'secret-guard.log'), 'utf8');
    assert.match(log, /env:TEST_TOKEN/);
    assert.match(log, /messages\[0\].*content/);
    assert.ok(!log.includes(secret));
    assert.equal(messages[0].content, `0: ${secret}`, 'do not mutate stored context');
  } finally { h.cleanup(); }
});

test('different pattern values count separately and remain redacted on replay', async () => {
  const h = harness();
  try {
    const a = ['sk', 'a1'.repeat(15)].join('-');
    const b = ['sk', 'b2'.repeat(15)].join('-');
    const messages = [{ role: 'user', content: `${a} ${a} ${b}` }];
    const result = await h.handlers.get('context')({ messages }, h.ctx);
    assert.match(h.notices[0], /api-key×2/);
    assert.ok(!result.messages[0].content.includes(a));
    assert.ok(!result.messages[0].content.includes(b));
    const replay = await h.handlers.get('context')({ messages }, h.ctx);
    assert.ok(!replay.messages[0].content.includes(a));
    assert.equal(h.notices.length, 1);
    const c = ['sk', 'c3'.repeat(15)].join('-');
    await h.handlers.get('context')({ messages: [...messages, { role: 'user', content: c }] }, h.ctx);
    assert.equal(h.notices.length, 2);
    assert.match(h.notices[1], /api-key×1/);
  } finally { h.cleanup(); }
});
