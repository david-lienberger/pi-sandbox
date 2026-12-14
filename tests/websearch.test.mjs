// Run: node --test tests/websearch.test.mjs
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";

// Lightweight typebox shim so `node --test` runs standalone outside Pi's loader.
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "typebox") {
      const code = `
        export const Type = {
          Object: (properties) => ({ type: "object", properties }),
          String: (opts = {}) => ({ type: "string", ...opts }),
          Number: (opts = {}) => ({ type: "number", ...opts }),
          Optional: (schema) => schema,
        };
      `;
      return { shortCircuit: true, url: `data:text/javascript,${encodeURIComponent(code)}` };
    }
    return next(specifier, context);
  },
});

const {
  default: register,
  formatResults,
  parseDuckDuckGoLite,
  validateQuery,
} = await import("../extensions/websearch.ts");

function setupTool() {
  let tool;
  register({
    registerTool(def) {
      tool = def;
    },
  });
  assert.ok(tool, "websearch tool should be registered");
  return tool;
}

test("tool advertises its exact name and web search guidance", () => {
  const tool = setupTool();
  assert.equal(tool.name, "websearch");
  assert.match(tool.description, /Call websearch \(exact tool name\)/);
  assert.match(tool.promptSnippet, /Search the public web/);
  assert.ok(tool.promptGuidelines.some((rule) => /Use websearch/.test(rule) && /exact registered name/.test(rule)));
});

test("validateQuery allows clean public technical queries", () => {
  const res = validateQuery("  typescript TS2345 generic record mismatch  ");
  assert.deepEqual(res, { ok: true, query: "typescript TS2345 generic record mismatch" });
});

test("validateQuery blocks empty, multiline, and oversized queries", () => {
  assert.equal(validateQuery("   ").ok, false);
  assert.equal(validateQuery("line1\nline2").ok, false);
  assert.equal(validateQuery("a".repeat(161)).ok, false);
  assert.equal(validateQuery("a ".repeat(80).trim()).ok, true);
});

test("validateQuery blocks secret-guard patterns and known secrets", () => {
  assert.equal(validateQuery("ghp_" + "a".repeat(36)).ok, false);
  assert.equal(validateQuery("AKIA1234567890ABCDEF").ok, false);
  assert.equal(validateQuery("error with mysecretvalue123", ["mysecretvalue123"]).ok, false);
});

test("validateQuery blocks local paths, private IPs, internal domains, and scopes", () => {
  for (const bad of [
    "error in /Users/david/project/app.ts",
    "check /home/dev/config.yaml",
    "connect 10.12.34.56 timeout",
    "http://192.168.1.5:8080 error",
    "http://172.16.0.10/api",
    "127.0.0.1 connection refused",
    "auth.corp.internal 502",
    "jenkins.lan build failed",
    "registry.local timeout",
  ]) {
    assert.equal(validateQuery(bad).ok, false, `expected block for: ${bad}`);
  }
});

test("validateQuery blocks code snippets, stack traces, and encoded blobs", () => {
  for (const bad of [
    "const x = { a: 1 }",
    "at Object.run (app.ts:12:4)",
    "decode " + "A".repeat(32),
  ]) {
    assert.equal(validateQuery(bad).ok, false, `expected block for: ${bad}`);
  }
});

test("parseDuckDuckGoLite extracts and unwraps results", () => {
  const html = `
    <table>
      <tr>
        <td>1.&nbsp;</td>
        <td><a rel="nofollow" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fnodejs.org%2Fapi%2Ftest.html&amp;rut=1" class='result-link'>Node.js <b>Test</b> Runner</a></td>
      </tr>
      <tr>
        <td></td>
        <td class='result-snippet'>Built-in &amp; zero-dependency test runner in Node.js.</td>
      </tr>
      <tr>
        <td>2.&nbsp;</td>
        <td><a rel="nofollow" href="https://example.com/docs" class="result-link">Example Docs</a></td>
      </tr>
      <tr>
        <td></td>
        <td class="result-snippet">Second snippet.</td>
      </tr>
    </table>
  `;

  const results = parseDuckDuckGoLite(html, 5);
  assert.equal(results.length, 2);
  assert.deepEqual(results[0], {
    title: "Node.js Test Runner",
    url: "https://nodejs.org/api/test.html",
    snippet: "Built-in & zero-dependency test runner in Node.js.",
  });
  assert.deepEqual(results[1], {
    title: "Example Docs",
    url: "https://example.com/docs",
    snippet: "Second snippet.",
  });

  const limited = parseDuckDuckGoLite(html, 1);
  assert.equal(limited.length, 1);

  const formatted = formatResults("nodejs test", results);
  assert.match(formatted, /1\. Node\.js Test Runner/);
  assert.match(formatted, /https:\/\/nodejs\.org\/api\/test\.html/);
});

test("tool execute fails closed when hasUI is false", async () => {
  const tool = setupTool();
  const res = await tool.execute("id-1", { query: "nodejs test runner" }, undefined, undefined, {
    hasUI: false,
  });
  assert.equal(res.isError, true);
  assert.match(res.content[0].text, /no UI available/i);
});

test("tool execute cancels when user declines or cancels", async () => {
  const tool = setupTool();
  const res = await tool.execute("id-2", { query: "nodejs test runner" }, undefined, undefined, {
    hasUI: true,
    ui: {
      select: async () => "Cancel",
    },
  });
  assert.equal(res.isError, true);
  assert.match(res.content[0].text, /cancelled by user/i);
});

test("tool execute re-validates edited query before network call", async () => {
  const tool = setupTool();
  const res = await tool.execute("id-3", { query: "nodejs test runner" }, undefined, undefined, {
    hasUI: true,
    ui: {
      select: async () => "Edit query",
      editor: async () => "auth.corp.internal error",
    },
  });
  assert.equal(res.isError, true);
  assert.match(res.content[0].text, /Blocked edited query/i);
});
