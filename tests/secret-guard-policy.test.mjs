import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import guard, { blockReason, loadKnownSources } from '../extensions/secret-guard.ts';

const allowed = [
  "env | grep '^PI_'",
  "env | grep -E '^(PI_|JAVA_HOME)'",
  'env | grep -E "^(PI_MODEL|PI_PROVIDER)="',
  'printenv PI_MODEL PI_PROVIDER',
  'printenv CHROME_BIN',
  'printenv CHROME_BIN PUPPETEER_EXECUTABLE_PATH',
  "env | grep '^CHROME_BIN'",
  "env | grep -E '^(PI_|JAVA_HOME|CHROME_BIN|PUPPETEER_EXECUTABLE_PATH)='",
];
const blocked = [
  'env', 'printenv', 'export -p', 'declare -x', 'env -0', 'printenv GH_TOKEN',
  '  env', 'sudo env', '/usr/bin/env', '/bin/printenv',
  "env | grep '^PI_'\nenv",
  "env | grep 'PI_'", "env | grep -v '^PI_'", "env | grep -E '^(PI_|GH_TOKEN)'",
  "env | grep '^PI_' || env", "env | tee /tmp/env | grep '^PI_'",
  "env | grep '^PI_' > /tmp/env", "env | grep '^PI_' | sed 's/x/y/'",
  "env | grep \"$(echo '^PI_')\"", "env | grep '^PI_'; printenv",
  'printenv CHROME_BIN GH_TOKEN', 'printenv CHROME_BIN_OTHER',
  'pwd; ls -la; printenv CHROME_BIN',
  'printenv CHROME_BIN > /tmp/browser-path',
  'printenv CHROME_BIN | head -1', 'printenv CHROME_BIN\nprintenv GH_TOKEN',
  "env | grep -E '^(CHROME_BIN|GH_TOKEN)='",
];
for (const command of allowed) test(`allows narrow inspection: ${command}`, () => {
  assert.equal(blockReason('bash', { command }), undefined);
});
for (const command of blocked) test(`blocks ambiguous/dangerous dump: ${command}`, () => {
  assert.match(blockReason('bash', { command }) ?? '', /\[env-dump\]/);
});

test('filtered env inspection is rewritten to explicit safe variables', async () => {
  const handlers = new Map();
  guard({ on: (name, handler) => handlers.set(name, handler) }, { agentDir: '/nonexistent', env: {} });
  const event = { toolName: 'bash', input: { command: allowed[0] } };
  await handlers.get('tool_call')(event);
  assert.ok(!/^env\b/.test(event.input.command), 'must not execute a real environment dump');
  assert.ok(event.input.command.includes('$PI_MODEL'));
  assert.ok(!event.input.command.includes('PI_API_KEY'));
  const output = execFileSync('/bin/bash', ['--noprofile', '--norc', '-c', event.input.command], {
    encoding: 'utf8', env: { PI_MODEL: 'public-model', PI_API_KEY: 'never-print-this',
      UNRELATED: 'also-private\nPI_FAKE=injected' },
  });
  assert.equal(output, 'PI_MODEL=public-model\n');
});

test('browser inspection exposes only allowlisted paths and still redacts credentials', async () => {
  const handlers = new Map();
  const credential = ['fixture', 'credential', '123'].join('-');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-browser-'));
  try {
    guard({ on: (name, handler) => handlers.set(name, handler) }, {
      agentDir: dir, env: { API_KEY: credential },
    });
    for (const command of [
      'printenv CHROME_BIN',
      "env | grep -E '^(CHROME_BIN|PUPPETEER_EXECUTABLE_PATH)='",
    ]) {
      const event = { toolName: 'bash', input: { command } };
      assert.equal(await handlers.get('tool_call')(event), undefined);
      const output = execFileSync('/bin/bash', ['--noprofile', '--norc', '-c', event.input.command], {
        encoding: 'utf8', env: {
          CHROME_BIN: `/usr/local/bin/chromium-${credential}`,
          PUPPETEER_EXECUTABLE_PATH: '/usr/local/bin/chromium',
          CHROME_BIN_OTHER: 'unrelated-private-value', GH_TOKEN: 'never-print-this',
        },
      });
      assert.ok(output.includes('/usr/local/bin/chromium'));
      assert.ok(output.includes(credential), 'fixture credential must reach the redaction hook');
      assert.ok(!output.includes('unrelated-private-value'));
      assert.ok(!output.includes('never-print-this'));
      const result = await handlers.get('tool_result')({
        toolName: 'bash', content: [{ type: 'text', text: output }],
      });
      assert.ok(result.content[0].text.includes('/usr/local/bin/chromium'));
      assert.ok(result.content[0].text.includes('<REDACTED:known-secret>'));
      assert.ok(!result.content[0].text.includes(credential));
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('known values come from credential fields, not auth metadata or token-count settings', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-policy-'));
  const credential = ['simple', 'password', '123'].join('-');
  const model = 'long-but-public-model-name';
  try {
    fs.writeFileSync(path.join(dir, 'auth.json'), JSON.stringify({ provider: {
      type: 'oauth', model, baseUrl: 'https://example.org', access: credential,
    } }));
    const known = loadKnownSources(dir, { MAX_TOKENS: model, AUTH_MODE: model, API_KEY: credential });
    assert.ok(!known.some(k => k.value === model));
    assert.equal(known.length, 1);
    assert.ok(known[0].sources.some(s => s.includes('access')));
    assert.ok(known[0].sources.includes('env:API_KEY'));
    const handlers = new Map();
    guard({ on: (name, handler) => handlers.set(name, handler) }, { agentDir: dir, env: {} });
    const result = await handlers.get('context')({ messages: [{ role: 'assistant', model,
      provider: 'public-provider', content: credential }, { role: 'assistant', model: credential }] });
    assert.equal(result.messages[0].model, model);
    assert.equal(result.messages[0].provider, 'public-provider');
    assert.ok(!result.messages[0].content.includes(credential));
    assert.ok(!result.messages[1].model.includes(credential), 'do not exempt model fields from real secrets');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
