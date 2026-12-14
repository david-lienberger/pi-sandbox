import assert from "node:assert/strict";
import fs from "node:fs";
import { registerHooks } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";

// Lightweight ANSI-aware pi-tui shim so `node --test` runs standalone outside Pi's loader.
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "@earendil-works/pi-tui") {
      const code = `
        const ANSI_RE = /\\x1b\\[[0-9;]*m/g;
        export function visibleWidth(str) {
          return String(str).replace(ANSI_RE, "").length;
        }
        export function truncateToWidth(str, maxWidth, ellipsis = "…") {
          const plain = String(str).replace(ANSI_RE, "");
          if (plain.length <= maxWidth) return str;
          if (maxWidth <= ellipsis.length) return ellipsis.slice(0, maxWidth);
          return plain.slice(0, maxWidth - ellipsis.length) + ellipsis;
        }
        export function matchesKey(data, key) {
          return data === key;
        }
      `;
      return {
        url: `data:text/javascript,${encodeURIComponent(code)}`,
        shortCircuit: true,
      };
    }
    return next(specifier, context);
  },
});

const {
  default: registerExtension,
  analyzeContextUsage,
  ContextUsageOverlay,
  formatPercent,
  formatTokens,
} = await import("../extensions/context-usage.ts");

hooks.deregister();

function makeFixture() {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "context-usage-test-")));
  const cwd = path.join(tmp, "project");
  const skillDir = path.join(tmp, ".agents/skills/lyne");
  const manualSkillDir = path.join(tmp, ".agents/skills/secret-ops");
  const extSkillDir = path.join(tmp, ".pi/agent/extensions/sample-ext");
  fs.mkdirSync(path.join(skillDir, "references"), { recursive: true });
  fs.mkdirSync(manualSkillDir, { recursive: true });
  fs.mkdirSync(extSkillDir, { recursive: true });
  fs.mkdirSync(cwd, { recursive: true });
  fs.writeFileSync(path.join(skillDir, "SKILL.md"), "# Lyne Skill\nComponent rules...");
  fs.writeFileSync(path.join(skillDir, "references/button.md"), "# Button\n Usage...");
  fs.writeFileSync(path.join(manualSkillDir, "SKILL.md"), "# Manual Skill");
  fs.writeFileSync(path.join(extSkillDir, "SKILL.md"), "# Sample Ext");

  return {
    tmp,
    cwd,
    skillDir,
    manualSkillDir,
    extSkillDir,
    cleanup: () => fs.rmSync(tmp, { recursive: true, force: true }),
  };
}

test("attributes skills (catalog, /skill: blocks, read calls/results), plugins, MCP, context files & conversation with exact sums", () => {
  const fx = makeFixture();
  try {
    const skills = [
      {
        name: "lyne",
        description: "Build frontends with the SBB Lyne design system.",
        filePath: path.join(fx.skillDir, "SKILL.md"),
        baseDir: fx.skillDir,
        sourceInfo: {
          path: path.join(fx.skillDir, "SKILL.md"),
          source: "local",
          scope: "user",
          origin: "top-level",
          baseDir: fx.skillDir,
        },
        disableModelInvocation: false,
      },
      {
        name: "secret-ops",
        description: "Manual-only ops runbook.",
        filePath: path.join(fx.manualSkillDir, "SKILL.md"),
        baseDir: fx.manualSkillDir,
        sourceInfo: {
          path: path.join(fx.manualSkillDir, "SKILL.md"),
          source: "local",
          scope: "user",
          origin: "top-level",
          baseDir: fx.manualSkillDir,
        },
        disableModelInvocation: true,
      },
      {
        name: "sample-ext",
        description: "Sample extension-contributed skill.",
        filePath: path.join(fx.extSkillDir, "SKILL.md"),
        baseDir: fx.extSkillDir,
        sourceInfo: {
          path: path.join(fx.extSkillDir, "index.ts"),
          source: "local",
          scope: "user",
          origin: "top-level",
          baseDir: fx.extSkillDir,
        },
        disableModelInvocation: false,
      },
    ];

    const allTools = [
      {
        name: "read",
        description: "Read file contents",
        parameters: { type: "object", properties: { path: { type: "string" } } },
        promptGuidelines: ["Use read to examine files."],
        exposure: "direct",
        sourceInfo: { path: "builtin:read", source: "builtin", scope: "temporary", origin: "top-level" },
      },
      {
        name: "bash",
        description: "Execute bash commands",
        parameters: { type: "object", properties: { command: { type: "string" } } },
        promptGuidelines: ["Use bash for ls, rg, find."],
        exposure: "direct",
        sourceInfo: { path: "builtin:bash", source: "builtin", scope: "temporary", origin: "top-level" },
      },
      {
        name: "plan_complete",
        description: "Submit the completed implementation plan.",
        parameters: { type: "object", properties: { plan: { type: "string" }, title: { type: "string" } } },
        exposure: "direct",
        sourceInfo: {
          path: path.join(fx.tmp, ".pi/agent/extensions/plan-mode.ts"),
          source: "local",
          scope: "user",
          origin: "top-level",
        },
      },
      {
        name: "mcp__github__list_issues",
        description: "List issues in a GitHub repository",
        parameters: { type: "object", properties: { repo: { type: "string" } } },
        exposure: "direct",
        namespace: { name: "mcp__github", aliases: ["github"], description: "GitHub MCP" },
        sourceInfo: { path: "builtin:mcp", source: "builtin", scope: "temporary", origin: "top-level" },
      },
      {
        name: "mcp__github__create_issue",
        description: "Deferred GitHub tool that should cost 0 static tokens",
        parameters: { type: "object", properties: { title: { type: "string" }, body: { type: "string" } } },
        exposure: "deferred",
        namespace: { name: "mcp__github", aliases: ["github"], description: "GitHub MCP" },
        sourceInfo: { path: "builtin:mcp", source: "builtin", scope: "temporary", origin: "top-level" },
      },
      {
        name: "lint_check",
        description: "Run package lint check",
        parameters: { type: "object", properties: {} },
        exposure: "direct",
        sourceInfo: {
          path: path.join(fx.tmp, "node_modules/@acme/pi-lint/index.js"),
          source: "npm:@acme/pi-lint@2.1.0",
          scope: "project",
          origin: "package",
        },
      },
    ];

    const activeTools = ["read", "bash", "plan_complete", "mcp__github__list_issues", "lint_check"];

    const commands = [
      {
        name: "sample-ext",
        description: "Run sample extension command",
        source: "extension",
        sourceInfo: {
          path: path.join(fx.extSkillDir, "index.ts"),
          source: "local",
          scope: "user",
          origin: "top-level",
          baseDir: fx.extSkillDir,
        },
      },
    ];

    const skillBlockMsg = [
      `<skill name="secret-ops" location="${path.join(fx.manualSkillDir, "SKILL.md")}">`,
      "Step 1: Verify deployment checklist.",
      "</skill>",
      "",
      "Please run the checklist and inspect src/app.ts.",
    ].join("\n");

    const projectedMessages = [
      { role: "user", content: skillBlockMsg },
      {
        role: "custom",
        customType: "plan-mode",
        content: "<plan-mode>\nYou are in PLAN MODE.\n</plan-mode>",
      },
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "Let me load the Lyne button reference and check src/app.ts." },
          {
            type: "toolCall",
            id: "call_skill_1",
            name: "read",
            arguments: { path: `@${path.join(fx.skillDir, "references/button.md")}` },
          },
          {
            type: "toolCall",
            id: "call_code_1",
            name: "read",
            arguments: { path: path.join(fx.cwd, "src/app.ts") },
          },
          {
            type: "toolCall",
            id: "call_mcp_1",
            name: "mcp__github__list_issues",
            arguments: { repo: "sbb/lyne" },
          },
          { type: "text", text: "Here is what I found in the button guidelines and open issues." },
        ],
      },
      {
        role: "toolResult",
        toolCallId: "call_skill_1",
        toolName: "read",
        content: [{ type: "text", text: "# Lyne Button Reference\n".repeat(40) }],
      },
      {
        role: "toolResult",
        toolCallId: "call_code_1",
        toolName: "read",
        content: [{ type: "text", text: "export const app = true;\n".repeat(20) }],
      },
      {
        role: "toolResult",
        toolCallId: "call_mcp_1",
        toolName: "mcp__github__list_issues",
        content: [{ type: "text", text: "Issue #42: Button focus ring\n".repeat(15) }],
      },
    ];

    const report = analyzeContextUsage({
      cwd: fx.cwd,
      homeDir: fx.tmp,
      modelName: "anthropic/claude-sonnet-4-5",
      contextUsage: {
        tokens: 10_000,
        contextWindow: 200_000,
        percent: 5.0,
      },
      systemPromptOptions: {
        cwd: fx.cwd,
        selectedTools: activeTools,
        toolSnippets: {
          read: "Read file contents",
          bash: "Execute bash commands",
        },
        toolGuidelines: {
          read: ["Use read to examine files."],
          bash: ["Use bash for ls, rg, find."],
        },
        sections: {
          guard_policy: "Never read outside project root.",
        },
        contextFiles: [
          { path: path.join(fx.tmp, ".pi/agent/AGENTS.md"), content: "Global instructions ".repeat(30) },
          { path: path.join(fx.cwd, "AGENTS.md"), content: "Project instructions ".repeat(20) },
        ],
        skills,
      },
      allTools,
      activeTools,
      commands,
      projectedMessages,
    });

    // 1. Calibration & exact integer summation invariants
    assert.equal(report.calibration, "provider");
    assert.equal(report.totalTokens, 10_000);
    assert.equal(report.windowPercent, 5.0);
    assert.equal(report.staticTokens + report.dynamicTokens, report.totalTokens);

    const catSum = report.categories.reduce((s, c) => s + c.tokens, 0);
    assert.equal(catSum, 10_000, "category tokens must sum to exact calibrated total");

    for (const cat of report.categories) {
      assert.equal(cat.staticTokens + cat.dynamicTokens, cat.tokens);
      const itemSum = cat.items.reduce((s, i) => s + i.tokens, 0);
      assert.equal(itemSum, cat.tokens, `items in ${cat.id} must sum to category total`);
    }

    // 2. Skills breakdown: lyne has both catalog + read tokens; secret-ops has 0 static + /skill: dynamic
    const skillsCat = report.categories.find((c) => c.id === "skills");
    assert.ok(skillsCat);
    const lyne = skillsCat.items.find((i) => i.label === "lyne");
    assert.ok(lyne);
    assert.ok(lyne.staticTokens > 0, "lyne is in <skills> catalog");
    assert.ok(lyne.dynamicTokens > 0, "lyne supporting file read is attributed to lyne skill");
    assert.match(lyne.detail, /1 skill file read/);

    const secretOps = skillsCat.items.find((i) => i.label === "secret-ops");
    assert.ok(secretOps);
    assert.equal(secretOps.staticTokens, 0, "disableModelInvocation skill has 0 static catalog tokens");
    assert.ok(secretOps.dynamicTokens > 0, "/skill:secret-ops block is attributed to secret-ops");
    assert.match(secretOps.detail, /1 \/skill: invocation/);

    const sampleExtSkill = skillsCat.items.find((i) => i.label === "sample-ext");
    assert.ok(sampleExtSkill);
    assert.equal(sampleExtSkill.badge, "ext:sample-ext", "extension-contributed skill carries extension badge");

    // 3. Built-in tool activity only counts non-skill `read` (call_code_1), not call_skill_1
    const activityCat = report.categories.find((c) => c.id === "tool_activity");
    assert.ok(activityCat);
    const readActivity = activityCat.items.find((i) => i.label === "read");
    assert.ok(readActivity);
    assert.match(readActivity.detail, /^1 call · 1 result/, "skill read must not be double-counted in built-in read activity");

    // 4. Extensions, Packages & MCP grouping
    const pluginsCat = report.categories.find((c) => c.id === "plugins");
    assert.ok(pluginsCat);

    const githubMcp = pluginsCat.items.find((i) => i.label === "mcp:github");
    assert.ok(githubMcp);
    assert.ok(githubMcp.staticTokens > 0, "active MCP tool schema counted");
    assert.ok(githubMcp.dynamicTokens > 0, "MCP tool call & result counted");
    const deferredGithubTool = githubMcp.children?.find((c) => c.label === "mcp__github__create_issue");
    assert.ok(deferredGithubTool);
    assert.equal(deferredGithubTool.tokens, 0, "deferred MCP tool uses 0 tokens");
    assert.equal(deferredGithubTool.badge, "deferred");

    const planModeExt = pluginsCat.items.find((i) => i.label === "ext:plan-mode");
    assert.ok(planModeExt);
    assert.ok(planModeExt.staticTokens > 0, "plan_complete tool schema");
    assert.ok(planModeExt.dynamicTokens > 0, "plan-mode custom message grouped with ext:plan-mode");
    assert.equal(planModeExt.children?.length, 2);

    const npmPkg = pluginsCat.items.find((i) => i.label === "pkg:@acme/pi-lint");
    assert.ok(npmPkg);
    assert.ok(npmPkg.staticTokens > 0);

    const sampleExt = pluginsCat.items.find((i) => i.label === "ext:sample-ext");
    assert.ok(sampleExt, "command-only extension is listed so user sees it uses 0 tokens");
    assert.equal(sampleExt.tokens, 0);
    assert.match(sampleExt.detail, /commands: \/sample-ext/);
    assert.match(sampleExt.detail, /skills counted in Skills: sample-ext/);

    // 5. Context files shortened cleanly
    const filesCat = report.categories.find((c) => c.id === "context_files");
    assert.ok(filesCat);
    assert.deepEqual(
      filesCat.items.map((i) => i.label),
      ["~/.pi/agent/AGENTS.md", "AGENTS.md"],
    );
  } finally {
    fx.cleanup();
  }
});

test("uses estimated (~chars/4) baseline on fresh session before first model turn", () => {
  const report = analyzeContextUsage({
    cwd: "/workspace/app",
    homeDir: "/Users/alice",
    modelName: "openai/gpt-5",
    contextUsage: { tokens: 0, contextWindow: 128_000, percent: 0 },
    systemPromptOptions: {
      cwd: "/workspace/app",
      selectedTools: ["read"],
      skills: [],
      contextFiles: [{ path: "/workspace/app/AGENTS.md", content: "Follow TDD." }],
    },
    allTools: [
      {
        name: "read",
        description: "Read file",
        parameters: { type: "object" },
        exposure: "direct",
        sourceInfo: { path: "builtin:read", source: "builtin", scope: "temporary", origin: "top-level" },
      },
    ],
    activeTools: ["read"],
    projectedMessages: [],
  });

  assert.equal(report.calibration, "estimated");
  assert.ok(report.totalTokens > 0, "fresh session still shows non-zero baseline prompt overhead");
  assert.equal(report.dynamicTokens, 0);
  assert.equal(report.staticTokens, report.totalTokens);
  assert.ok((report.windowPercent ?? 0) > 0);
});

test("overlay renders within box width, supports 2-level drill-down, Tab view switch, and RPC fallback", async () => {
  const theme = {
    fg: (_color, text) => text,
    bold: (text) => text,
  };
  const keybindings = {
    matches(data, id) {
      const map = {
        "tui.select.up": "up",
        "tui.select.down": "down",
        "tui.select.pageUp": "pageUp",
        "tui.select.pageDown": "pageDown",
        "tui.select.confirm": "enter",
        "tui.select.cancel": "escape",
        "tui.input.tab": "tab",
      };
      return map[id] === data;
    },
  };

  const report = analyzeContextUsage({
    cwd: "/workspace/app",
    homeDir: "/Users/alice",
    modelName: "anthropic/claude-sonnet-4-5",
    contextUsage: { tokens: 4000, contextWindow: 200_000, percent: 2.0 },
    systemPromptOptions: {
      cwd: "/workspace/app",
      selectedTools: ["mcp__docs__search"],
      skills: [],
      contextFiles: [],
    },
    allTools: [
      {
        name: "mcp__docs__search",
        description: "Search docs".repeat(20),
        parameters: { type: "object" },
        exposure: "direct",
        sourceInfo: { path: "builtin:mcp", source: "builtin", scope: "temporary", origin: "top-level" },
      },
    ],
    activeTools: ["mcp__docs__search"],
    projectedMessages: [],
  });

  let closed = false;
  let renderRequests = 0;
  const tui = {
    terminal: { columns: 92, rows: 28 },
    requestRender() {
      renderRequests += 1;
    },
  };

  const overlay = new ContextUsageOverlay(tui, theme, keybindings, report, () => {
    closed = true;
  });

  for (const width of [52, 88]) {
    overlay.invalidate();
    const lines = overlay.render(width);
    assert.ok(lines.length <= Math.floor(28 * 0.86), "never exceeds maxHeight");
    for (const line of lines) {
      assert.equal(line.length, width, `every rendered row must have exact box width ${width}`);
    }
  }

  // Root shows Context Breakdown; Core System Prompt is #1, Extensions & MCP is #2
  let rendered = overlay.render(84).join("\n");
  assert.match(rendered, /Context Breakdown/);
  assert.match(rendered, /Extensions & MCP/);

  // Select Extensions & MCP (#2) and drill into Extensions & MCP -> mcp:docs -> mcp__docs__search
  overlay.handleInput("down");
  overlay.handleInput("enter");
  rendered = overlay.render(84).join("\n");
  assert.match(rendered, /Context › Extensions & MCP/);
  assert.match(rendered, /mcp:docs/);

  overlay.handleInput("right");
  rendered = overlay.render(84).join("\n");
  assert.match(rendered, /mcp:docs/);
  assert.match(rendered, /mcp__docs__search/);

  // Escape pops back one level at a time without closing until root
  overlay.handleInput("escape");
  assert.equal(closed, false);
  assert.match(overlay.render(84).join("\n"), /Context › Extensions & MCP/);

  overlay.handleInput("left");
  assert.equal(closed, false);
  assert.match(overlay.render(84).join("\n"), /Context Breakdown/);

  // Tab switches to Top Consumers view
  overlay.handleInput("tab");
  assert.match(overlay.render(84).join("\n"), /Top Consumers/);

  // Escape at root closes overlay
  overlay.handleInput("escape");
  assert.equal(closed, true);
  assert.ok(renderRequests > 0);

  // Verify extension command registration & non-TUI RPC notification fallback
  const commands = new Map();
  registerExtension({
    on() {},
    registerCommand: (name, def) => commands.set(name, def),
    getAllTools: () => [],
    getActiveTools: () => [],
    getCommands: () => [],
    getMcpServers: () => [],
  });
  assert.ok(commands.has("context"));
  assert.ok(commands.get("context").getArgumentCompletions("sk")?.some((c) => c.value === "skills"));

  const notices = [];
  await commands.get("context").handler("", {
    cwd: "/workspace/app",
    mode: "rpc",
    hasUI: true,
    model: { provider: "anthropic", id: "claude-sonnet-4-5", contextWindow: 200_000 },
    getContextUsage: () => ({ tokens: 2500, contextWindow: 200_000, percent: 1.25 }),
    getSystemPromptOptions: () => ({ cwd: "/workspace/app", skills: [], contextFiles: [] }),
    getSystemPrompt: () => "",
    sessionManager: { buildSessionProjection: () => ({ messages: [] }) },
    ui: { notify: (msg) => notices.push(msg) },
  });
  assert.equal(notices.length, 1);
  assert.match(notices[0], /Context: 2\.5k \/ 200k \(1\.3% window, provider\)/);

  assert.equal(formatTokens(950), "950");
  assert.equal(formatTokens(2500), "2.5k");
  assert.equal(formatPercent(0.02), "<0.1%");
});
