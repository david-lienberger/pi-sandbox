// context-usage: interactive `/context` breakdown showing what percentage of
// the prompt and model context window is used by skills, extensions/plugins,
// MCP servers, context files (AGENTS.md), built-in tools, core system prompt,
// and session conversation.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  BuildSystemPromptOptions,
  ContextUsage,
  ExtensionAPI,
  ExtensionCommandContext,
  RegisteredMcpServer,
  Skill,
  SlashCommandInfo,
  SourceInfo,
  Theme,
  ToolInfo,
} from "@earendil-works/pi-coding-agent";
import {
  type AutocompleteItem,
  type Component,
  type KeybindingsManager,
  matchesKey,
  truncateToWidth,
  type TUI,
  visibleWidth,
} from "@earendil-works/pi-tui";

const CHARS_PER_TOKEN = 4;
const ESTIMATED_IMAGE_CHARS = 4800;
const SKILL_BLOCK_RE = /^<skill name="([^"]+)" location="([^"]+)">\n([\s\S]*?)\n<\/skill>(?:\n\n([\s\S]+))?$/;
const MCP_RESOURCE_TOOLS = new Set([
  "list_mcp_resources",
  "list_mcp_resource_templates",
  "read_mcp_resource",
]);
const CORE_SECTION_NAMES = new Set([
  "preamble",
  "tools",
  "rules",
  "docs",
  "addendum",
  "project_context",
  "skills",
  "cwd",
]);

export type CategoryId =
  | "skills"
  | "plugins"
  | "context_files"
  | "builtin_tools"
  | "system_core"
  | "tool_activity"
  | "conversation";

export interface UsageItem {
  id: string;
  categoryId: CategoryId;
  label: string;
  badge?: string;
  detail: string;
  staticChars: number;
  dynamicChars: number;
  totalChars: number;
  staticTokens: number;
  dynamicTokens: number;
  tokens: number;
  promptPercent: number;
  windowPercent: number | null;
  children?: UsageItem[];
}

export interface CategorySummary {
  id: CategoryId;
  label: string;
  description: string;
  staticTokens: number;
  dynamicTokens: number;
  tokens: number;
  promptPercent: number;
  windowPercent: number | null;
  items: UsageItem[];
}

export interface ContextReport {
  modelName: string;
  contextWindow: number;
  totalTokens: number;
  staticTokens: number;
  dynamicTokens: number;
  windowPercent: number | null;
  calibration: "provider" | "estimated";
  postCompactionPending: boolean;
  rawEstimatedTokens: number;
  categories: CategorySummary[];
  topItems: UsageItem[];
}

export interface AnalyzeContextInput {
  cwd: string;
  homeDir?: string;
  modelName?: string;
  contextWindow?: number;
  contextUsage?: ContextUsage;
  systemPromptOptions: BuildSystemPromptOptions;
  systemPrompt?: string;
  forcedSystemPrompt?: string;
  allTools: ToolInfo[];
  activeTools: string[];
  commands?: SlashCommandInfo[];
  mcpServers?: RegisteredMcpServer[];
  projectedMessages?: ReadonlyArray<Record<string, unknown>>;
}

interface RawLeaf {
  id: string;
  categoryId: CategoryId;
  groupKey?: string;
  groupLabel?: string;
  groupBadge?: string;
  groupDetailParts?: string[];
  label: string;
  badge?: string;
  detail: string;
  staticChars: number;
  dynamicChars: number;
}

const CATEGORY_META: Record<CategoryId, { label: string; description: string }> = {
  skills: {
    label: "Skills",
    description: "<skills> prompt catalog + invoked /skill: blocks & read SKILL.md files",
  },
  plugins: {
    label: "Extensions & MCP",
    description: "Extension/package/MCP tool schemas, rules, prompt sections, custom messages & calls",
  },
  context_files: {
    label: "Context Files",
    description: "Loaded AGENTS.md / project & global instruction files in <project_context>",
  },
  builtin_tools: {
    label: "Built-in Tools",
    description: "Core Pi tool JSON declarations, <tools> snippets & <rules> guidelines",
  },
  system_core: {
    label: "Core System Prompt",
    description: "Pi preamble, harness <docs>, base <rules>, <addendum> & <cwd>",
  },
  tool_activity: {
    label: "Built-in Tool Activity",
    description: "Session tool calls & results for built-in tools (excluding skill reads)",
  },
  conversation: {
    label: "Conversation",
    description: "User prompts, assistant responses & thinking, !bash outputs & summaries",
  },
};

export function formatTokens(count: number): string {
  if (count < 1000) return `${count}`;
  if (count < 10_000) return `${(count / 1000).toFixed(1)}k`;
  if (count < 1_000_000) return `${Math.round(count / 1000)}k`;
  return `${(count / 1_000_000).toFixed(1)}M`;
}

export function formatPercent(pct: number | null): string {
  if (pct === null || Number.isNaN(pct)) return "—";
  if (pct <= 0) return "0.0%";
  if (pct < 0.05) return "<0.1%";
  return `${pct.toFixed(1)}%`;
}

function safeJsonLength(value: unknown): number {
  try {
    return (JSON.stringify(value) ?? "").length;
  } catch {
    return 0;
  }
}

function escapeXml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function shortenPath(targetPath: string, cwd: string, homeDir: string): string {
  if (!targetPath) return targetPath;
  const resolvedTarget = path.resolve(targetPath);
  const resolvedCwd = path.resolve(cwd);
  if (resolvedTarget === resolvedCwd) return ".";
  const relCwd = path.relative(resolvedCwd, resolvedTarget);
  if (relCwd && !relCwd.startsWith(`..${path.sep}`) && relCwd !== ".." && !path.isAbsolute(relCwd)) {
    return relCwd;
  }
  if (homeDir) {
    const resolvedHome = path.resolve(homeDir);
    if (resolvedTarget === resolvedHome) return "~";
    const relHome = path.relative(resolvedHome, resolvedTarget);
    if (relHome && !relHome.startsWith(`..${path.sep}`) && relHome !== ".." && !path.isAbsolute(relHome)) {
      return `~/${relHome.split(path.sep).join("/")}`;
    }
  }
  return targetPath;
}

function cleanPackageName(source: string): string {
  if (source.startsWith("npm:")) {
    const body = source.slice(4);
    const atIndex = body.startsWith("@") ? body.indexOf("@", 1) : body.indexOf("@");
    return atIndex > 0 ? body.slice(0, atIndex) : body;
  }
  if (source.startsWith("git:")) {
    const body = source.slice(4).replace(/^https?:\/\//, "").replace(/^github\.com\//, "");
    const atIndex = body.indexOf("@");
    return atIndex > 0 ? body.slice(0, atIndex) : body;
  }
  return source;
}

function ownerFromSourceInfo(
  info: SourceInfo | undefined,
  cwd: string,
  homeDir: string,
): { key: string; label: string; badge: string; shortPath?: string } {
  if (!info) {
    return { key: "ext:unknown", label: "ext:unknown", badge: "ext" };
  }
  if (
    info.origin === "package" ||
    (info.source && !["local", "builtin", "sdk", "cli", "inline"].includes(info.source))
  ) {
    const pkg = cleanPackageName(info.source);
    return {
      key: `pkg:${pkg}`,
      label: `pkg:${pkg}`,
      badge: info.scope,
      shortPath: info.path ? shortenPath(info.path, cwd, homeDir) : undefined,
    };
  }
  if (info.source === "sdk") {
    return { key: "sdk:custom", label: "sdk:custom", badge: "sdk" };
  }
  if (info.path.startsWith("<") && info.path.endsWith(">")) {
    const inner = info.path.slice(1, -1).replace(/^inline:/, "");
    return { key: `ext:${inner}`, label: `ext:${inner}`, badge: info.scope };
  }
  const parsed = path.parse(info.path);
  const stem = parsed.name;
  const genericStem = stem === "index" || stem === "main" || stem === "extension";
  const dirPath = info.baseDir ?? parsed.dir;
  const name = genericStem && dirPath ? path.basename(dirPath) : stem || path.basename(info.path);
  return {
    key: `ext:${name}`,
    label: `ext:${name}`,
    badge: info.scope,
    shortPath: shortenPath(info.path, cwd, homeDir),
  };
}

function parseMcpServerName(toolName: string, tool?: ToolInfo): string | undefined {
  if (toolName.startsWith("mcp__")) {
    const rest = toolName.slice(5);
    const sep = rest.indexOf("__");
    if (sep > 0) return rest.slice(0, sep);
  }
  if (tool?.namespace?.name?.startsWith("mcp__")) {
    return tool.namespace.aliases?.[0] ?? tool.namespace.name.slice(5);
  }
  if (MCP_RESOURCE_TOOLS.has(toolName) || tool?.sourceInfo?.path === "builtin:mcp") {
    return "resources";
  }
  return undefined;
}

function classifyToolOwner(
  toolName: string,
  tool: ToolInfo | undefined,
  cwd: string,
  homeDir: string,
): {
  isBuiltin: boolean;
  key: string;
  label: string;
  badge: string;
  shortPath?: string;
} {
  const mcpServer = parseMcpServerName(toolName, tool);
  if (mcpServer) {
    return {
      isBuiltin: false,
      key: `mcp:${mcpServer}`,
      label: `mcp:${mcpServer}`,
      badge: "mcp",
    };
  }
  if (!tool || tool.sourceInfo?.source === "builtin") {
    return {
      isBuiltin: true,
      key: `builtin:${toolName}`,
      label: toolName,
      badge: "built-in",
    };
  }
  const owner = ownerFromSourceInfo(tool.sourceInfo, cwd, homeDir);
  return { isBuiltin: false, ...owner };
}

function skillBadge(skill: Skill, cwd: string, homeDir: string): { badge: string; extOwnerKey?: string } {
  const info = skill.sourceInfo;
  if (!info) return { badge: "skill" };
  if (
    info.origin === "package" ||
    (info.source && !["local", "builtin", "user", "project", "path"].includes(info.source))
  ) {
    const pkg = cleanPackageName(info.source);
    return { badge: `pkg:${pkg}`, extOwnerKey: `pkg:${pkg}` };
  }
  // Detect skills contributed by an extension directory (e.g. extensions/my-ext/SKILL.md)
  const normalized = info.path.split(path.sep).join("/");
  if (normalized.includes("/extensions/")) {
    const owner = ownerFromSourceInfo(info, cwd, homeDir);
    return { badge: owner.label, extOwnerKey: owner.key };
  }
  return { badge: info.scope };
}

function estimateContentChars(content: unknown): { textChars: number; imageChars: number; texts: string[] } {
  if (typeof content === "string") {
    return { textChars: content.length, imageChars: 0, texts: [content] };
  }
  if (!Array.isArray(content)) {
    return { textChars: 0, imageChars: 0, texts: [] };
  }
  let textChars = 0;
  let imageChars = 0;
  const texts: string[] = [];
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    const typed = block as { type?: string; text?: string };
    if (typed.type === "text" && typeof typed.text === "string") {
      textChars += typed.text.length;
      texts.push(typed.text);
    } else if (typed.type === "image") {
      imageChars += ESTIMATED_IMAGE_CHARS;
    }
  }
  return { textChars, imageChars, texts };
}

/**
 * Largest-remainder (Hamilton) integer allocation so component tokens always
 * sum cleanly to parent totals and to the overall prompt token count.
 */
function allocateTokens(weights: number[], targetTotal: number): number[] {
  const result = new Array<number>(weights.length).fill(0);
  if (targetTotal <= 0 || weights.length === 0) return result;
  const totalWeight = weights.reduce((sum, w) => sum + (w > 0 ? w : 0), 0);
  if (totalWeight <= 0) return result;

  const remainders: Array<{ index: number; frac: number; weight: number }> = [];
  let allocated = 0;
  for (let i = 0; i < weights.length; i++) {
    const w = weights[i]!;
    if (w <= 0) continue;
    const exact = (w / totalWeight) * targetTotal;
    const whole = Math.floor(exact);
    result[i] = whole;
    allocated += whole;
    remainders.push({ index: i, frac: exact - whole, weight: w });
  }

  let leftover = targetTotal - allocated;
  remainders.sort((a, b) => b.frac - a.frac || b.weight - a.weight || a.index - b.index);
  for (let i = 0; i < leftover && i < remainders.length; i++) {
    result[remainders[i]!.index]! += 1;
  }
  return result;
}

export function analyzeContextUsage(input: AnalyzeContextInput): ContextReport {
  const cwd = input.cwd;
  const homeDir = input.homeDir ?? os.homedir();
  const options = input.systemPromptOptions;
  const allTools = input.allTools ?? [];
  const activeToolSet = new Set(input.activeTools ?? options.selectedTools ?? []);
  const hiddenToolSet = new Set(options.hiddenTools ?? []);
  const projectedMessages = input.projectedMessages ?? [];

  const realpathCache = new Map<string, string>();
  const resolveCanonical = (rawPath: string): string => {
    const cleaned = rawPath.replace(/^@/, "");
    const resolved = path.resolve(cwd, cleaned);
    const cached = realpathCache.get(resolved);
    if (cached !== undefined) return cached;
    let canonical = resolved;
    try {
      canonical = fs.realpathSync(resolved);
    } catch {
      // Non-existent or inaccessible paths stay resolved lexicographically.
    }
    realpathCache.set(resolved, canonical);
    return canonical;
  };

  // Replay persisted system messages if present in the session projection.
  const replayedSections = new Map<string, string>();
  const replayedSystemContent: string[] = [];
  const replayedTools = new Map<string, { name: string; description?: string; parameters?: unknown }>();
  let hasSystemMessages = false;

  for (const msg of projectedMessages) {
    if (msg.role !== "system") continue;
    hasSystemMessages = true;
    const { texts } = estimateContentChars(msg.content);
    const joined = texts.join("\n").trim();
    if (joined.length > 0) replayedSystemContent.push(joined);

    const sections = msg.sections as Record<string, string | null> | undefined;
    if (sections && typeof sections === "object") {
      for (const [name, val] of Object.entries(sections)) {
        if (val === null) replayedSections.delete(name);
        else if (typeof val === "string") replayedSections.set(name, val);
      }
    }
    const toolsRemoved = msg.toolsRemoved as Array<{ name: string }> | undefined;
    for (const removed of toolsRemoved ?? []) {
      if (removed?.name) replayedTools.delete(removed.name);
    }
    const toolsAdded = msg.toolsAdded as Array<{ name: string; description?: string; parameters?: unknown }> | undefined;
    for (const added of toolsAdded ?? []) {
      if (added?.name) replayedTools.set(added.name, added);
    }
  }

  const toolByName = new Map<string, ToolInfo>();
  for (const t of allTools) toolByName.set(t.name, t);

  // Declared tools sent to the model.
  const declaredToolMap = new Map<string, { name: string; description?: string; parameters?: unknown }>();
  if (hasSystemMessages && replayedTools.size > 0) {
    for (const [name, decl] of replayedTools) {
      if (!hiddenToolSet.has(name)) declaredToolMap.set(name, decl);
    }
  } else {
    for (const name of activeToolSet) {
      if (hiddenToolSet.has(name)) continue;
      const info = toolByName.get(name);
      if (info) {
        declaredToolMap.set(name, {
          name: info.name,
          description: info.description,
          parameters: info.parameters,
        });
      }
    }
  }

  const effectiveForcedPrompt = input.forcedSystemPrompt ?? options.forceSystemPrompt;
  const promptReplacedOpaque =
    effectiveForcedPrompt !== undefined &&
    !effectiveForcedPrompt.includes("<skills>") &&
    !effectiveForcedPrompt.includes("<project_context>") &&
    !effectiveForcedPrompt.includes("<cwd>");

  const leaves: RawLeaf[] = [];

  // Track plugin/extension/MCP groups so 0-token extensions & deferred tools are visible too.
  interface PluginGroupMeta {
    key: string;
    label: string;
    badge: string;
    shortPath?: string;
    contributedSkills: string[];
    commands: string[];
  }
  const pluginGroups = new Map<string, PluginGroupMeta>();
  const ensurePluginGroup = (
    key: string,
    label: string,
    badge: string,
    shortPath?: string,
  ): PluginGroupMeta => {
    let existing = pluginGroups.get(key);
    if (!existing) {
      existing = { key, label, badge, shortPath, contributedSkills: [], commands: [] };
      pluginGroups.set(key, existing);
    } else if (!existing.shortPath && shortPath) {
      existing.shortPath = shortPath;
    }
    return existing;
  };

  for (const server of input.mcpServers ?? []) {
    const owner = ownerFromSourceInfo(
      { path: server.extensionPath, source: "local", scope: "user", origin: "top-level" },
      cwd,
      homeDir,
    );
    ensurePluginGroup(`mcp:${server.name}`, `mcp:${server.name}`, "mcp", owner.shortPath);
  }

  for (const cmd of input.commands ?? []) {
    if (cmd.source === "extension") {
      const owner = ownerFromSourceInfo(cmd.sourceInfo, cwd, homeDir);
      const group = ensurePluginGroup(owner.key, owner.label, owner.badge, owner.shortPath);
      group.commands.push(`/${cmd.name}`);
    }
  }

  // -------------------------------------------------------------------------
  // 1. Skills (static <skills> catalog + skill directory index for read matching)
  // -------------------------------------------------------------------------
  const skills = options.skills ?? [];
  interface SkillAccumulator {
    skill?: Skill;
    name: string;
    badge: string;
    filePath?: string;
    canonicalFile?: string;
    canonicalDir?: string;
    disableModelInvocation: boolean;
    staticChars: number;
    dynamicChars: number;
    readCount: number;
    invocationCount: number;
  }
  const skillAccByName = new Map<string, SkillAccumulator>();
  const skillMatchers: Array<{ name: string; canonicalFile: string; canonicalDir: string }> = [];

  const selectedForSkills = options.selectedTools ?? [...activeToolSet];
  const hasSkillReader = selectedForSkills.includes("read") || selectedForSkills.includes("bash");
  const visibleSkills = skills.filter((s) => !s.disableModelInvocation);
  const skillsIncludedInPrompt = !promptReplacedOpaque && hasSkillReader && visibleSkills.length > 0;

  for (const skill of skills) {
    const { badge, extOwnerKey } = skillBadge(skill, cwd, homeDir);
    if (extOwnerKey) {
      const owner = ownerFromSourceInfo(skill.sourceInfo, cwd, homeDir);
      const group = ensurePluginGroup(extOwnerKey, owner.label, owner.badge, owner.shortPath);
      group.contributedSkills.push(skill.name);
    }
    const xmlBlock =
      skillsIncludedInPrompt && !skill.disableModelInvocation
        ? [
            "  <skill>",
            `    <name>${escapeXml(skill.name)}</name>`,
            `    <description>${escapeXml(skill.description)}</description>`,
            `    <location>${escapeXml(skill.filePath)}</location>`,
            "  </skill>",
          ].join("\n").length + 1
        : 0;
    const canonicalFile = resolveCanonical(skill.filePath);
    const canonicalDir = resolveCanonical(skill.baseDir);
    skillAccByName.set(skill.name, {
      skill,
      name: skill.name,
      badge,
      filePath: skill.filePath,
      canonicalFile,
      canonicalDir,
      disableModelInvocation: skill.disableModelInvocation,
      staticChars: xmlBlock,
      dynamicChars: 0,
      readCount: 0,
      invocationCount: 0,
    });
    skillMatchers.push({ name: skill.name, canonicalFile, canonicalDir });
  }
  // Deepest baseDir first so nested skill directories match the most specific skill.
  skillMatchers.sort((a, b) => b.canonicalDir.length - a.canonicalDir.length);

  const matchSkillPath = (rawPath: string): string | undefined => {
    const target = resolveCanonical(rawPath);
    for (const m of skillMatchers) {
      if (
        target === m.canonicalFile ||
        target === m.canonicalDir ||
        target.startsWith(`${m.canonicalDir}${path.sep}`)
      ) {
        return m.name;
      }
    }
    return undefined;
  };

  if (skillsIncludedInPrompt) {
    const readerLine =
      !hiddenToolSet.has("read") && selectedForSkills.includes("read")
        ? "Use the read tool to load a skill's file when the task matches its description."
        : !hiddenToolSet.has("bash") && selectedForSkills.includes("bash")
          ? "Use bash to load a skill's file when the task matches its description."
          : "Load a skill's file when the task matches its description.";
    const framingChars = [
      "<skills>",
      "The following skills provide specialized instructions for specific tasks.",
      readerLine,
      "Resolve relative paths against the skill's directory (parent of SKILL.md). Use absolute paths in tool calls.",
      "",
      "<available_skills>",
      "</available_skills>",
      "</skills>",
    ].join("\n").length;
    leaves.push({
      id: "skills:__framing__",
      categoryId: "skills",
      label: "<skills> instructions & XML tags",
      badge: "framing",
      detail: `Shared <skills> prompt header wrapping ${visibleSkills.length} visible skill${visibleSkills.length === 1 ? "" : "s"}`,
      staticChars: framingChars,
      dynamicChars: 0,
    });
  }

  // -------------------------------------------------------------------------
  // 2. Tools (Built-in vs Extensions/Packages/MCP) — static schemas & rules
  // -------------------------------------------------------------------------
  const snippets = options.toolSnippets ?? {};
  const toolGuidelines = options.toolGuidelines ?? {};
  const hasDefaultToolPrompt = !promptReplacedOpaque && !options.customPrompt;

  // Track dynamic call/result stats per tool name.
  const toolDynamicStats = new Map<string, { chars: number; calls: number; results: number }>();
  const addToolDynamic = (toolName: string, chars: number, kind: "call" | "result") => {
    const cur = toolDynamicStats.get(toolName) ?? { chars: 0, calls: 0, results: 0 };
    cur.chars += chars;
    if (kind === "call") cur.calls += 1;
    else cur.results += 1;
    toolDynamicStats.set(toolName, cur);
  };

  // Scan conversation messages first so dynamic stats can be combined cleanly.
  const skillReadCallIds = new Map<string, string>();
  let userPromptChars = 0;
  let userPromptCount = 0;
  let userImageChars = 0;
  let userImageCount = 0;
  let assistantTextChars = 0;
  let assistantMsgCount = 0;
  let assistantThinkingChars = 0;
  let assistantThinkingCount = 0;
  let bashExecChars = 0;
  let bashExecCount = 0;
  let summaryChars = 0;
  let summaryCount = 0;
  const customMessageByType = new Map<string, { chars: number; count: number }>();

  for (const msg of projectedMessages) {
    const role = msg.role as string | undefined;
    if (!role || role === "system") continue;

    if (role === "user") {
      const { imageChars, texts } = estimateContentChars(msg.content);
      if (imageChars > 0) {
        userImageChars += imageChars;
        userImageCount += Math.round(imageChars / ESTIMATED_IMAGE_CHARS);
      }
      let countedUserTurn = false;
      for (const text of texts) {
        const skillMatch = text.match(SKILL_BLOCK_RE);
        if (skillMatch) {
          const skillName = skillMatch[1]!;
          const location = skillMatch[2]!;
          const body = skillMatch[3]!;
          const trailing = skillMatch[4];
          const skillBlockLen = `<skill name="${skillName}" location="${location}">\n${body}\n</skill>`.length;
          let acc = skillAccByName.get(skillName);
          if (!acc) {
            acc = {
              name: skillName,
              badge: "invoked",
              filePath: location,
              disableModelInvocation: false,
              staticChars: 0,
              dynamicChars: 0,
              readCount: 0,
              invocationCount: 0,
            };
            skillAccByName.set(skillName, acc);
          }
          acc.dynamicChars += skillBlockLen;
          acc.invocationCount += 1;
          if (trailing && trailing.length > 0) {
            userPromptChars += trailing.length;
            countedUserTurn = true;
          }
        } else if (text.length > 0) {
          userPromptChars += text.length;
          countedUserTurn = true;
        }
      }
      if (countedUserTurn) userPromptCount += 1;
      continue;
    }

    if (role === "assistant") {
      const content = Array.isArray(msg.content) ? msg.content : [];
      let hadText = false;
      for (const rawBlock of content) {
        if (!rawBlock || typeof rawBlock !== "object") continue;
        const block = rawBlock as {
          type?: string;
          text?: string;
          thinking?: string;
          id?: string;
          name?: string;
          arguments?: Record<string, unknown>;
        };
        if (block.type === "text" && typeof block.text === "string") {
          assistantTextChars += block.text.length;
          if (block.text.length > 0) hadText = true;
        } else if (block.type === "thinking" && typeof block.thinking === "string") {
          assistantThinkingChars += block.thinking.length;
          if (block.thinking.length > 0) assistantThinkingCount += 1;
        } else if (block.type === "toolCall" && typeof block.name === "string") {
          const callChars = block.name.length + safeJsonLength(block.arguments ?? {});
          const rawPath =
            block.name === "read" && typeof block.arguments?.path === "string"
              ? block.arguments.path
              : undefined;
          const matchedSkill = rawPath ? matchSkillPath(rawPath) : undefined;
          if (matchedSkill) {
            if (block.id) skillReadCallIds.set(block.id, matchedSkill);
            const acc = skillAccByName.get(matchedSkill)!;
            acc.dynamicChars += callChars;
            acc.readCount += 1;
          } else {
            addToolDynamic(block.name, callChars, "call");
          }
        }
      }
      if (hadText) assistantMsgCount += 1;
      continue;
    }

    if (role === "toolResult") {
      const toolCallId = typeof msg.toolCallId === "string" ? msg.toolCallId : undefined;
      const toolName = typeof msg.toolName === "string" ? msg.toolName : "unknown_tool";
      const { textChars, imageChars } = estimateContentChars(msg.content);
      const resultChars = textChars + imageChars;
      const matchedSkill = toolCallId ? skillReadCallIds.get(toolCallId) : undefined;
      if (matchedSkill && skillAccByName.has(matchedSkill)) {
        skillAccByName.get(matchedSkill)!.dynamicChars += resultChars;
      } else {
        addToolDynamic(toolName, resultChars, "result");
      }
      continue;
    }

    if (role === "custom") {
      const customType = typeof msg.customType === "string" && msg.customType ? msg.customType : "custom";
      const { textChars, imageChars } = estimateContentChars(msg.content);
      const entry = customMessageByType.get(customType) ?? { chars: 0, count: 0 };
      entry.chars += textChars + imageChars;
      entry.count += 1;
      customMessageByType.set(customType, entry);
      continue;
    }

    if (role === "bashExecution") {
      if (msg.excludeFromContext) continue;
      const cmdStr = typeof msg.command === "string" ? msg.command : "";
      const outStr = typeof msg.output === "string" ? msg.output : "";
      bashExecChars += cmdStr.length + outStr.length;
      bashExecCount += 1;
      continue;
    }

    if (role === "compactionSummary" || role === "branchSummary") {
      const summary = typeof msg.summary === "string" ? msg.summary : "";
      summaryChars += summary.length;
      summaryCount += 1;
    }
  }

  // Emit skill leaves now that both static & dynamic skill chars are finalized.
  for (const acc of skillAccByName.values()) {
    const parts: string[] = [];
    if (acc.disableModelInvocation) parts.push("manual /skill: only (not in <skills>)");
    else if (acc.staticChars > 0) parts.push("in <skills> catalog");
    if (acc.readCount > 0) parts.push(`${acc.readCount} skill file read${acc.readCount === 1 ? "" : "s"}`);
    if (acc.invocationCount > 0) {
      parts.push(`${acc.invocationCount} /skill: invocation${acc.invocationCount === 1 ? "" : "s"}`);
    }
    if (acc.filePath) parts.push(shortenPath(acc.filePath, cwd, homeDir));
    leaves.push({
      id: `skill:${acc.name}`,
      categoryId: "skills",
      label: acc.name,
      badge: acc.badge,
      detail: parts.join(" · "),
      staticChars: acc.staticChars,
      dynamicChars: acc.dynamicChars,
    });
  }

  // Collect all known tool names (configured + declared + called in transcript).
  const allKnownToolNames = new Set<string>([
    ...allTools.map((t) => t.name),
    ...declaredToolMap.keys(),
    ...toolDynamicStats.keys(),
  ]);

  for (const toolName of allKnownToolNames) {
    const info = toolByName.get(toolName);
    const declared = declaredToolMap.get(toolName);
    const isDeclared = declared !== undefined;
    const owner = classifyToolOwner(toolName, info, cwd, homeDir);

    let schemaChars = 0;
    if (isDeclared) {
      schemaChars += safeJsonLength({
        name: declared.name,
        description: declared.description ?? "",
        parameters: declared.parameters ?? {},
      });
      if (hasDefaultToolPrompt) {
        const snippet = snippets[toolName];
        if (snippet) schemaChars += `- ${toolName}: ${snippet}\n`.length;
        for (const rule of toolGuidelines[toolName] ?? info?.promptGuidelines ?? []) {
          schemaChars += `- ${rule}\n`.length;
        }
      }
    }

    const dyn = toolDynamicStats.get(toolName);
    const dynChars = dyn?.chars ?? 0;

    if (owner.isBuiltin) {
      // Built-in static declaration goes to builtin_tools; session calls/results go to tool_activity.
      const exposure = info?.exposure ?? "direct";
      const stateLabel = isDeclared
        ? "active"
        : hiddenToolSet.has(toolName)
          ? "hidden declaration"
          : exposure !== "direct" && exposure !== "model-only"
            ? exposure
            : "inactive";
      if (isDeclared || info) {
        leaves.push({
          id: `builtin_tool:${toolName}`,
          categoryId: "builtin_tools",
          label: toolName,
          badge: stateLabel,
          detail: isDeclared
            ? "Declared in model tools + system prompt rules"
            : `Not declared in request tools (${stateLabel})`,
          staticChars: schemaChars,
          dynamicChars: 0,
        });
      }
      if (dynChars > 0) {
        leaves.push({
          id: `tool_activity:${toolName}`,
          categoryId: "tool_activity",
          label: toolName,
          badge: `${dyn!.calls} call${dyn!.calls === 1 ? "" : "s"}`,
          detail: `${dyn!.calls} call${dyn!.calls === 1 ? "" : "s"} · ${dyn!.results} result${dyn!.results === 1 ? "" : "s"} in active context`,
          staticChars: 0,
          dynamicChars: dynChars,
        });
      }
    } else {
      // Plugin / Extension / MCP tool: group under its owner in `plugins`!
      ensurePluginGroup(owner.key, owner.label, owner.badge, owner.shortPath);
      const exposure = info?.exposure ?? "direct";
      const status = isDeclared
        ? "active"
        : hiddenToolSet.has(toolName)
          ? "hidden"
          : exposure !== "direct" && exposure !== "model-only"
            ? exposure
            : "inactive";
      const detailParts = [status];
      if (dyn && (dyn.calls > 0 || dyn.results > 0)) {
        detailParts.push(`${dyn.calls} call${dyn.calls === 1 ? "" : "s"}, ${dyn.results} result${dyn.results === 1 ? "" : "s"}`);
      }
      if (owner.shortPath) detailParts.push(owner.shortPath);
      leaves.push({
        id: `plugin_tool:${owner.key}:${toolName}`,
        categoryId: "plugins",
        groupKey: owner.key,
        groupLabel: owner.label,
        groupBadge: owner.badge,
        label: toolName,
        badge: status,
        detail: detailParts.join(" · "),
        staticChars: schemaChars,
        dynamicChars: dynChars,
      });
    }
  }

  // Custom extension prompt guidelines (not tied to a single tool).
  const customGuidelines = options.promptGuidelines ?? [];
  if (!promptReplacedOpaque && !options.customPrompt && customGuidelines.length > 0) {
    const chars = customGuidelines.reduce((sum, g) => sum + `- ${g.trim()}\n`.length, 0);
    const groupKey = "ext:prompt-guidelines";
    ensurePluginGroup(groupKey, "Custom prompt guidelines", "rules");
    leaves.push({
      id: "plugin:prompt_guidelines",
      categoryId: "plugins",
      groupKey,
      groupLabel: "Custom prompt guidelines",
      groupBadge: "rules",
      label: `promptGuidelines (${customGuidelines.length})`,
      badge: "rules",
      detail: `${customGuidelines.length} custom rule bullet${customGuidelines.length === 1 ? "" : "s"} in <rules>`,
      staticChars: chars,
      dynamicChars: 0,
    });
  }

  // Custom XML sections in system prompt (from systemPromptOptions.sections or replayed sections).
  if (!promptReplacedOpaque) {
    const customSections = new Map<string, string>();
    for (const [tag, body] of Object.entries(options.sections ?? {})) {
      if (body) customSections.set(tag, `<${tag}>\n${body}\n</${tag}>`);
    }
    for (const [tag, body] of replayedSections.entries()) {
      if (!CORE_SECTION_NAMES.has(tag) && body) {
        customSections.set(tag, body);
      }
    }
    for (const [tag, rendered] of customSections.entries()) {
      const candidateExt = `ext:${tag}`;
      const groupKey = pluginGroups.has(candidateExt) ? candidateExt : `section:${tag}`;
      if (!pluginGroups.has(groupKey)) {
        ensurePluginGroup(groupKey, `<${tag}> prompt section`, "section");
      }
      leaves.push({
        id: `plugin_section:${tag}`,
        categoryId: "plugins",
        groupKey,
        groupLabel: pluginGroups.get(groupKey)!.label,
        groupBadge: pluginGroups.get(groupKey)!.badge,
        label: `<${tag}> section`,
        badge: "section",
        detail: `Custom XML system prompt section <${tag}>`,
        staticChars: rendered.length,
        dynamicChars: 0,
      });
    }
  }

  // Extension custom messages in conversation (pi.sendMessage).
  for (const [customType, stats] of customMessageByType.entries()) {
    const candidateExt = `ext:${customType}`;
    const groupKey = pluginGroups.has(candidateExt) ? candidateExt : `custom:${customType}`;
    if (!pluginGroups.has(groupKey)) {
      ensurePluginGroup(groupKey, `ext:${customType}`, "custom-msg");
    }
    leaves.push({
      id: `plugin_custom_msg:${customType}`,
      categoryId: "plugins",
      groupKey,
      groupLabel: pluginGroups.get(groupKey)!.label,
      groupBadge: pluginGroups.get(groupKey)!.badge,
      label: `${customType} messages (${stats.count})`,
      badge: "message",
      detail: `${stats.count} custom message${stats.count === 1 ? "" : "s"} injected into session context`,
      staticChars: 0,
      dynamicChars: stats.chars,
    });
  }

  // Forced system prompt delta from before_agent_start (when appended on top of base prompt).
  if (effectiveForcedPrompt !== undefined) {
    if (promptReplacedOpaque) {
      const groupKey = "ext:forced-prompt";
      ensurePluginGroup(groupKey, "Forced system prompt", "override");
      leaves.push({
        id: "plugin:forced_prompt_full",
        categoryId: "plugins",
        groupKey,
        groupLabel: "Forced system prompt",
        groupBadge: "override",
        label: "before_agent_start systemPrompt",
        badge: "override",
        detail: "Complete system prompt replacement returned by an extension",
        staticChars: effectiveForcedPrompt.length,
        dynamicChars: 0,
      });
    } else if (input.systemPrompt && effectiveForcedPrompt.length > input.systemPrompt.length) {
      const delta = effectiveForcedPrompt.length - input.systemPrompt.length;
      const groupKey = "ext:prompt-override";
      ensurePluginGroup(groupKey, "Prompt override (before_agent_start)", "override");
      leaves.push({
        id: "plugin:forced_prompt_delta",
        categoryId: "plugins",
        groupKey,
        groupLabel: "Prompt override (before_agent_start)",
        groupBadge: "override",
        label: "Appended turn instructions",
        badge: "override",
        detail: "Extra text appended to systemPrompt during before_agent_start",
        staticChars: delta,
        dynamicChars: 0,
      });
    }
  } else if (replayedSystemContent.length > 0 && replayedSections.size > 0) {
    const extraChars = replayedSystemContent.join("\n\n").length;
    if (extraChars > 0) {
      const groupKey = "ext:system-content";
      ensurePluginGroup(groupKey, "System message additions", "system");
      leaves.push({
        id: "plugin:system_content",
        categoryId: "plugins",
        groupKey,
        groupLabel: "System message additions",
        groupBadge: "system",
        label: "Additional system message content",
        badge: "system",
        detail: "Extra content blocks attached to transcript system messages",
        staticChars: extraChars,
        dynamicChars: 0,
      });
    }
  }

  // Include 0-token registered extensions/MCP servers (e.g. command-only extensions) so users
  // can confirm they consume 0% of the LLM context window.
  const groupsWithLeaves = new Set(leaves.filter((l) => l.groupKey).map((l) => l.groupKey!));
  for (const group of pluginGroups.values()) {
    if (groupsWithLeaves.has(group.key)) continue;
    const notes: string[] = [];
    if (group.commands.length > 0) notes.push(`commands: ${group.commands.join(", ")}`);
    if (group.contributedSkills.length > 0) {
      notes.push(`skills counted in Skills: ${group.contributedSkills.join(", ")}`);
    }
    if (group.shortPath) notes.push(group.shortPath);
    if (notes.length === 0) notes.push("No active tools or prompt injections");
    leaves.push({
      id: `plugin_zero:${group.key}`,
      categoryId: "plugins",
      groupKey: group.key,
      groupLabel: group.label,
      groupBadge: group.badge,
      label: group.label,
      badge: "0 tok",
      detail: notes.join(" · "),
      staticChars: 0,
      dynamicChars: 0,
    });
  }

  // -------------------------------------------------------------------------
  // 3. Context Files (<project_context>: AGENTS.md, CLAUDE.md, etc.)
  // -------------------------------------------------------------------------
  const contextFiles = options.contextFiles ?? [];
  if (!promptReplacedOpaque && contextFiles.length > 0) {
    const framingLen = "<project_context>\nProject-specific instructions and guidelines:\n\n</project_context>".length;
    for (let i = 0; i < contextFiles.length; i++) {
      const file = contextFiles[i]!;
      const short = shortenPath(file.path, cwd, homeDir);
      const wrappedLen =
        `<project_instructions path="${file.path}">\n${file.content}\n</project_instructions>`.length +
        (i === 0 ? framingLen : 2);
      const isGlobal = short.startsWith("~/.pi/") || short.startsWith("~/.agents/");
      leaves.push({
        id: `context_file:${file.path}`,
        categoryId: "context_files",
        label: short,
        badge: isGlobal ? "global" : "project",
        detail: `${file.content.length.toLocaleString("en-US")} chars · ${file.path}`,
        staticChars: wrappedLen,
        dynamicChars: 0,
      });
    }
  }

  // -------------------------------------------------------------------------
  // 4. Core System Prompt (preamble, <docs>, base <rules>, <addendum>, <cwd>)
  // -------------------------------------------------------------------------
  if (!promptReplacedOpaque) {
    if (options.customPrompt) {
      leaves.push({
        id: "core:custom_prompt",
        categoryId: "system_core",
        label: "Custom system prompt",
        badge: "custom",
        detail: "Configured via --system-prompt, SYSTEM.md, or template",
        staticChars: options.customPrompt.length,
        dynamicChars: 0,
      });
    } else {
      const preamble =
        replayedSections.get("preamble") ??
        "You are a coding assistant running inside pi, a coding agent harness. Help users inspect files, run commands, and modify code.";
      leaves.push({
        id: "core:preamble",
        categoryId: "system_core",
        label: "Preamble & tool/rule framing",
        badge: "core",
        detail: "Base assistant persona, <tools> wrapper & default <rules> bullets",
        staticChars: preamble.length + 220,
        dynamicChars: 0,
      });

      const docsSection = replayedSections.get("docs");
      const docsChars = docsSection ? docsSection.length : 920;
      leaves.push({
        id: "core:docs",
        categoryId: "system_core",
        label: "Pi harness <docs> index",
        badge: "core",
        detail: "Documentation & examples path index in default system prompt",
        staticChars: docsChars,
        dynamicChars: 0,
      });
    }

    if (options.appendSystemPrompt) {
      leaves.push({
        id: "core:addendum",
        categoryId: "system_core",
        label: "Appended system prompt (<addendum>)",
        badge: "config",
        detail: "Text from --append-system-prompt or APPEND_SYSTEM.md",
        staticChars: `<addendum>\n${options.appendSystemPrompt}\n</addendum>`.length,
        dynamicChars: 0,
      });
    }

    const cwdSection = `<cwd>\n${cwd.replace(/\\/g, "/")}\n</cwd>`;
    leaves.push({
      id: "core:cwd",
      categoryId: "system_core",
      label: "Working directory (<cwd>)",
      badge: "core",
      detail: cwd,
      staticChars: cwdSection.length,
      dynamicChars: 0,
    });
  }

  // -------------------------------------------------------------------------
  // 5. Conversation (User, Assistant, Thinking, !bash, Compaction summaries)
  // -------------------------------------------------------------------------
  if (userPromptChars > 0 || userPromptCount > 0) {
    leaves.push({
      id: "conv:user_text",
      categoryId: "conversation",
      label: `User prompts (${userPromptCount})`,
      badge: "user",
      detail: `${userPromptCount} user message${userPromptCount === 1 ? "" : "s"} (excluding /skill: bodies)`,
      staticChars: 0,
      dynamicChars: userPromptChars,
    });
  }
  if (userImageChars > 0) {
    leaves.push({
      id: "conv:user_images",
      categoryId: "conversation",
      label: `Attached images (${userImageCount})`,
      badge: "image",
      detail: `${userImageCount} image attachment${userImageCount === 1 ? "" : "s"} in user messages`,
      staticChars: 0,
      dynamicChars: userImageChars,
    });
  }
  if (assistantTextChars > 0 || assistantMsgCount > 0) {
    leaves.push({
      id: "conv:assistant_text",
      categoryId: "conversation",
      label: `Assistant responses (${assistantMsgCount})`,
      badge: "assistant",
      detail: `${assistantMsgCount} assistant text response${assistantMsgCount === 1 ? "" : "s"}`,
      staticChars: 0,
      dynamicChars: assistantTextChars,
    });
  }
  if (assistantThinkingChars > 0) {
    leaves.push({
      id: "conv:assistant_thinking",
      categoryId: "conversation",
      label: `Assistant thinking (${assistantThinkingCount})`,
      badge: "thinking",
      detail: `${assistantThinkingCount} reasoning block${assistantThinkingCount === 1 ? "" : "s"} retained in context`,
      staticChars: 0,
      dynamicChars: assistantThinkingChars,
    });
  }
  if (bashExecChars > 0) {
    leaves.push({
      id: "conv:user_bash",
      categoryId: "conversation",
      label: `!bash commands (${bashExecCount})`,
      badge: "shell",
      detail: `${bashExecCount} interactive ! command output${bashExecCount === 1 ? "" : "s"} in context`,
      staticChars: 0,
      dynamicChars: bashExecChars,
    });
  }
  if (summaryChars > 0) {
    leaves.push({
      id: "conv:summaries",
      categoryId: "conversation",
      label: `Compaction / branch summaries (${summaryCount})`,
      badge: "summary",
      detail: `${summaryCount} summary checkpoint${summaryCount === 1 ? "" : "s"} in active branch`,
      staticChars: 0,
      dynamicChars: summaryChars,
    });
  }

  // -------------------------------------------------------------------------
  // Token calibration & largest-remainder distribution
  // -------------------------------------------------------------------------
  const totalChars = leaves.reduce((sum, l) => sum + l.staticChars + l.dynamicChars, 0);
  const rawEstimatedTokens = Math.ceil(totalChars / CHARS_PER_TOKEN);
  const contextWindow = input.contextUsage?.contextWindow ?? input.contextWindow ?? 0;
  const reportedTokens = input.contextUsage?.tokens;
  const postCompactionPending = reportedTokens === null;
  const isCalibrated = typeof reportedTokens === "number" && reportedTokens > 0;
  const targetTotalTokens = isCalibrated ? reportedTokens : rawEstimatedTokens;

  // Allocate static and dynamic slots jointly so static + dynamic === total everywhere.
  const weights: number[] = [];
  for (const leaf of leaves) {
    weights.push(leaf.staticChars, leaf.dynamicChars);
  }
  const allocated = allocateTokens(weights, targetTotalTokens);

  const pctOfPrompt = (tok: number) => (targetTotalTokens > 0 ? (tok / targetTotalTokens) * 100 : 0);
  const pctOfWindow = (tok: number) => (contextWindow > 0 ? (tok / contextWindow) * 100 : null);

  interface HydratedLeaf {
    raw: RawLeaf;
    item: UsageItem;
  }
  const hydrated: HydratedLeaf[] = leaves.map((raw, idx) => {
    const staticTokens = allocated[idx * 2] ?? 0;
    const dynamicTokens = allocated[idx * 2 + 1] ?? 0;
    const tokens = staticTokens + dynamicTokens;
    const totalLeafChars = raw.staticChars + raw.dynamicChars;
    return {
      raw,
      item: {
        id: raw.id,
        categoryId: raw.categoryId,
        label: raw.label,
        badge: raw.badge,
        detail: raw.detail,
        staticChars: raw.staticChars,
        dynamicChars: raw.dynamicChars,
        totalChars: totalLeafChars,
        staticTokens,
        dynamicTokens,
        tokens,
        promptPercent: pctOfPrompt(tokens),
        windowPercent: pctOfWindow(tokens),
      },
    };
  });

  const sortItems = (items: UsageItem[]): UsageItem[] =>
    items.sort(
      (a, b) => b.tokens - a.tokens || b.totalChars - a.totalChars || a.label.localeCompare(b.label),
    );

  // Build categories (grouping `plugins` leaves by extension/package/MCP owner).
  const categoryOrder: CategoryId[] = [
    "skills",
    "plugins",
    "context_files",
    "builtin_tools",
    "system_core",
    "tool_activity",
    "conversation",
  ];

  const categories: CategorySummary[] = [];
  for (const catId of categoryOrder) {
    const catLeaves = hydrated.filter((h) => h.raw.categoryId === catId);
    let items: UsageItem[];

    if (catId === "plugins") {
      const byGroup = new Map<string, HydratedLeaf[]>();
      for (const h of catLeaves) {
        const gKey = h.raw.groupKey ?? h.raw.id;
        const list = byGroup.get(gKey) ?? [];
        list.push(h);
        byGroup.set(gKey, list);
      }
      items = [];
      for (const [gKey, members] of byGroup.entries()) {
        const meta = pluginGroups.get(gKey);
        const children = sortItems(members.map((m) => m.item));
        const staticChars = children.reduce((s, c) => s + c.staticChars, 0);
        const dynamicChars = children.reduce((s, c) => s + c.dynamicChars, 0);
        const staticTokens = children.reduce((s, c) => s + c.staticTokens, 0);
        const dynamicTokens = children.reduce((s, c) => s + c.dynamicTokens, 0);
        const tokens = staticTokens + dynamicTokens;

        // If the group only has a single synthetic zero-token leaf, don't nest a duplicate child.
        const isZeroPlaceholder =
          children.length === 1 && children[0]!.id.startsWith("plugin_zero:");
        const detailSummary: string[] = [];
        if (!isZeroPlaceholder) {
          detailSummary.push(`${children.length} item${children.length === 1 ? "" : "s"}`);
        }
        if (meta?.commands.length) {
          detailSummary.push(`commands: ${meta.commands.join(", ")}`);
        }
        if (meta?.contributedSkills.length) {
          detailSummary.push(`skills (in Skills): ${meta.contributedSkills.join(", ")}`);
        }
        if (meta?.shortPath) detailSummary.push(meta.shortPath);

        items.push({
          id: `plugin_group:${gKey}`,
          categoryId: "plugins",
          label: meta?.label ?? members[0]!.raw.groupLabel ?? gKey,
          badge: meta?.badge ?? members[0]!.raw.groupBadge,
          detail: isZeroPlaceholder ? children[0]!.detail : detailSummary.join(" · "),
          staticChars,
          dynamicChars,
          totalChars: staticChars + dynamicChars,
          staticTokens,
          dynamicTokens,
          tokens,
          promptPercent: pctOfPrompt(tokens),
          windowPercent: pctOfWindow(tokens),
          children: isZeroPlaceholder ? undefined : children,
        });
      }
      sortItems(items);
    } else {
      items = sortItems(catLeaves.map((h) => h.item));
    }

    const staticTokens = items.reduce((s, i) => s + i.staticTokens, 0);
    const dynamicTokens = items.reduce((s, i) => s + i.dynamicTokens, 0);
    const tokens = staticTokens + dynamicTokens;
    const meta = CATEGORY_META[catId];
    categories.push({
      id: catId,
      label: meta.label,
      description: meta.description,
      staticTokens,
      dynamicTokens,
      tokens,
      promptPercent: pctOfPrompt(tokens),
      windowPercent: pctOfWindow(tokens),
      items,
    });
  }

  categories.sort((a, b) => b.tokens - a.tokens || categoryOrder.indexOf(a.id) - categoryOrder.indexOf(b.id));

  // Top items view: every grouped plugin/MCP unit + every non-plugin item ranked flat.
  const topItems = sortItems(
    categories.flatMap((cat) =>
      cat.items.map((item) => ({
        ...item,
        badge: item.badge ? `${cat.label} · ${item.badge}` : cat.label,
      })),
    ),
  );

  const staticTokens = categories.reduce((s, c) => s + c.staticTokens, 0);
  const dynamicTokens = categories.reduce((s, c) => s + c.dynamicTokens, 0);
  const totalTokens = staticTokens + dynamicTokens;

  return {
    modelName: input.modelName ?? "no-model",
    contextWindow,
    totalTokens,
    staticTokens,
    dynamicTokens,
    windowPercent: pctOfWindow(totalTokens),
    calibration: isCalibrated ? "provider" : "estimated",
    postCompactionPending,
    rawEstimatedTokens,
    categories,
    topItems,
  };
}

// ============================================================================
// Interactive TUI Overlay Component
// ============================================================================

interface DrillLevel {
  title: string;
  items: UsageItem[];
  selectedIndex: number;
  scrollOffset: number;
}

function renderBar(ratio: number, width: number, theme: Theme, color: "accent" | "warning" | "error" | "success"): string {
  const clamped = Math.max(0, Math.min(1, ratio));
  const filled = Math.round(clamped * width);
  const empty = Math.max(0, width - filled);
  return theme.fg(color, "█".repeat(filled)) + theme.fg("dim", "░".repeat(empty));
}

export class ContextUsageOverlay implements Component {
  private mode: "categories" | "top" = "categories";
  private stack: DrillLevel[];
  private cachedWidth?: number;
  private cachedLines?: readonly string[];

  private readonly tui: TUI;
  private readonly theme: Theme;
  private readonly keybindings: KeybindingsManager;
  private readonly report: ContextReport;
  private readonly done: () => void;

  constructor(
    tui: TUI,
    theme: Theme,
    keybindings: KeybindingsManager,
    report: ContextReport,
    done: () => void,
    initialFilter?: string,
  ) {
    this.tui = tui;
    this.theme = theme;
    this.keybindings = keybindings;
    this.report = report;
    this.done = done;

    const rootItems: UsageItem[] = report.categories.map((cat) => ({
      id: `cat:${cat.id}`,
      categoryId: cat.id,
      label: `${cat.label} (${cat.items.length})`,
      detail: cat.description,
      staticChars: 0,
      dynamicChars: 0,
      totalChars: cat.tokens,
      staticTokens: cat.staticTokens,
      dynamicTokens: cat.dynamicTokens,
      tokens: cat.tokens,
      promptPercent: cat.promptPercent,
      windowPercent: cat.windowPercent,
      children: cat.items,
    }));

    this.stack = [
      {
        title: "Context Breakdown",
        items: rootItems,
        selectedIndex: 0,
        scrollOffset: 0,
      },
    ];

    if (initialFilter) this.applyInitialFilter(initialFilter);
  }

  private applyInitialFilter(raw: string): void {
    const arg = raw.trim().toLowerCase();
    if (!arg) return;
    if (arg === "top" || arg === "all" || arg === "flat") {
      this.mode = "top";
      return;
    }
    const aliasMap: Record<string, CategoryId> = {
      skill: "skills",
      skills: "skills",
      plugin: "plugins",
      plugins: "plugins",
      ext: "plugins",
      extensions: "plugins",
      mcp: "plugins",
      file: "context_files",
      files: "context_files",
      agents: "context_files",
      tool: "builtin_tools",
      tools: "builtin_tools",
      core: "system_core",
      system: "system_core",
      activity: "tool_activity",
      chat: "conversation",
      conversation: "conversation",
    };
    const targetCat = aliasMap[arg];
    if (!targetCat) return;
    const root = this.stack[0]!;
    const idx = root.items.findIndex((item) => item.categoryId === targetCat);
    if (idx >= 0) {
      root.selectedIndex = idx;
      const target = root.items[idx]!;
      if (target.children && target.children.length > 0) {
        this.stack.push({
          title: `Context › ${this.report.categories.find((c) => c.id === targetCat)?.label ?? targetCat}`,
          items: target.children,
          selectedIndex: 0,
          scrollOffset: 0,
        });
      }
    }
  }

  private currentLevel(): DrillLevel {
    if (this.mode === "top" && this.stack.length === 1) {
      this.topLevelState ??= {
        title: "Context › Top Consumers",
        items: this.report.topItems,
        selectedIndex: 0,
        scrollOffset: 0,
      };
      return this.topLevelState;
    }
    return this.stack[this.stack.length - 1]!;
  }

  private topLevelState?: DrillLevel;

  invalidate(): void {
    this.cachedWidth = undefined;
    this.cachedLines = undefined;
  }

  handleInput(data: string): void {
    const kb = this.keybindings;
    const level = this.currentLevel();
    const count = level.items.length;

    if (matchesKey(data, "q") || matchesKey(data, "ctrl+c")) {
      this.done();
      return;
    }

    if (kb.matches(data, "tui.select.cancel")) {
      if (this.stack.length > 1) {
        this.stack.pop();
        this.invalidate();
        this.tui.requestRender();
      } else {
        this.done();
      }
      return;
    }

    if (matchesKey(data, "left") || matchesKey(data, "h") || matchesKey(data, "backspace")) {
      if (this.stack.length > 1) {
        this.stack.pop();
        this.invalidate();
        this.tui.requestRender();
      }
      return;
    }

    if (kb.matches(data, "tui.input.tab")) {
      this.stack.length = 1;
      this.mode = this.mode === "categories" ? "top" : "categories";
      this.invalidate();
      this.tui.requestRender();
      return;
    }

    if (count > 0) {
      if (kb.matches(data, "tui.select.up") || matchesKey(data, "k")) {
        level.selectedIndex = (level.selectedIndex - 1 + count) % count;
      } else if (kb.matches(data, "tui.select.down") || matchesKey(data, "j")) {
        level.selectedIndex = (level.selectedIndex + 1) % count;
      } else if (kb.matches(data, "tui.select.pageUp")) {
        level.selectedIndex = Math.max(0, level.selectedIndex - 8);
      } else if (kb.matches(data, "tui.select.pageDown")) {
        level.selectedIndex = Math.min(count - 1, level.selectedIndex + 8);
      } else if (matchesKey(data, "home")) {
        level.selectedIndex = 0;
      } else if (matchesKey(data, "end")) {
        level.selectedIndex = count - 1;
      } else if (
        kb.matches(data, "tui.select.confirm") ||
        matchesKey(data, "right") ||
        matchesKey(data, "l")
      ) {
        const selected = level.items[level.selectedIndex];
        if (selected?.children && selected.children.length > 0) {
          const cleanLabel = selected.label.replace(/\s*\(\d+\)$/, "");
          this.stack.push({
            title: `${level.title.replace(/^Context Breakdown$/, "Context")} › ${cleanLabel}`,
            items: selected.children,
            selectedIndex: 0,
            scrollOffset: 0,
          });
        } else {
          return;
        }
      } else {
        return;
      }

      this.invalidate();
      this.tui.requestRender();
    }
  }

  render(width: number): readonly string[] {
    if (this.cachedLines && this.cachedWidth === width) return this.cachedLines;

    const boxW = Math.max(40, width);
    const innerW = boxW - 2;
    const th = this.theme;
    const r = this.report;
    const level = this.currentLevel();

    const fitRow = (content: string): string => {
      const clipped = visibleWidth(content) > innerW ? truncateToWidth(content, innerW, "…") : content;
      const pad = Math.max(0, innerW - visibleWidth(clipped));
      return th.fg("border", "│") + clipped + " ".repeat(pad) + th.fg("border", "│");
    };
    const sepRow = (): string => th.fg("border", `├${"─".repeat(innerW)}┤`);

    const lines: string[] = [];
    lines.push(th.fg("border", `╭${"─".repeat(innerW)}╮`));

    // Title + view badge
    const modeTag =
      this.stack.length > 1
        ? "[Drill-down]"
        : this.mode === "categories"
          ? "[Categories]"
          : "[Top Items]";
    const leftTitle = ` ${th.bold(th.fg("accent", level.title))} ${th.fg("dim", `• ${r.modelName}`)}`;
    const rightBadge = `${th.fg("muted", modeTag)} `;
    const titleGap = Math.max(1, innerW - visibleWidth(leftTitle) - visibleWidth(rightBadge));
    if (visibleWidth(leftTitle) + 1 + visibleWidth(rightBadge) <= innerW) {
      lines.push(fitRow(leftTitle + " ".repeat(titleGap) + rightBadge));
    } else {
      lines.push(fitRow(leftTitle));
    }

    // Usage summary line
    const calibNote = r.postCompactionPending
      ? "estimated (awaiting post-compaction turn)"
      : r.calibration === "provider"
        ? "calibrated to provider"
        : "estimated (~chars/4)";
    const prefix = r.calibration === "estimated" ? "~" : "";
    const winColor =
      (r.windowPercent ?? 0) > 90 ? "error" : (r.windowPercent ?? 0) > 70 ? "warning" : "success";
    const usageSummary =
      r.contextWindow > 0
        ? ` ${th.bold(`${prefix}${formatTokens(r.totalTokens)}`)} / ${formatTokens(r.contextWindow)} tokens (${th.fg(winColor, `${formatPercent(r.windowPercent)} window`)}) ${th.fg("dim", `• ${calibNote}`)}`
        : ` ${th.bold(`${prefix}${formatTokens(r.totalTokens)}`)} tokens ${th.fg("dim", `• ${calibNote}`)}`;
    lines.push(fitRow(usageSummary));

    // Context window bar + Baseline vs Session split
    const basePct = r.totalTokens > 0 ? (r.staticTokens / r.totalTokens) * 100 : 0;
    const dynPct = r.totalTokens > 0 ? (r.dynamicTokens / r.totalTokens) * 100 : 0;
    const splitText = `Baseline ${formatTokens(r.staticTokens)} (${formatPercent(basePct)}) · Session ${formatTokens(r.dynamicTokens)} (${formatPercent(dynPct)})`;
    if (r.contextWindow > 0 && innerW >= 68) {
      const barWidth = Math.max(10, Math.min(28, innerW - visibleWidth(splitText) - 12));
      const bar = renderBar((r.windowPercent ?? 0) / 100, barWidth, th, winColor);
      lines.push(fitRow(` Window [${bar}]  ${th.fg("muted", splitText)}`));
    } else {
      lines.push(fitRow(` ${th.fg("muted", splitText)}`));
    }

    lines.push(sepRow());

    // Column widths
    const showShareBar = innerW >= 76;
    const tokW = 8;
    const pPromptW = 9;
    const pWinW = 9;
    const shareW = showShareBar ? 10 : 0;
    const fixedCols = 4 + tokW + 1 + pPromptW + 1 + pWinW + (showShareBar ? 2 + shareW : 0) + 1;
    const labelColW = Math.max(14, innerW - fixedCols);

    const padStartVis = (s: string, w: number): string =>
      " ".repeat(Math.max(0, w - visibleWidth(s))) + s;
    const padEndVis = (s: string, w: number): string => {
      const clipped = visibleWidth(s) > w ? truncateToWidth(s, w, "…") : s;
      return clipped + " ".repeat(Math.max(0, w - visibleWidth(clipped)));
    };

    const headerLine =
      "   " +
      th.fg("muted", padEndVis("Component", labelColW)) +
      " " +
      th.fg("muted", padStartVis("Tokens", tokW)) +
      " " +
      th.fg("muted", padStartVis("% Prompt", pPromptW)) +
      " " +
      th.fg("muted", padStartVis("% Window", pWinW)) +
      (showShareBar ? "  " + th.fg("muted", padEndVis("Share", shareW)) : "");
    lines.push(fitRow(headerLine));

    // Scrollable list viewport sized to terminal rows so footer & border never clip.
    const termRows = this.tui.terminal?.rows ?? 30;
    const maxOverlayRows = Math.max(14, Math.floor(termRows * 0.84));
    const chromeRows = 11; // borders + header + table header + detail footer
    const maxVisibleItems = Math.max(4, maxOverlayRows - chromeRows);

    const items = level.items;
    if (level.selectedIndex >= items.length) {
      level.selectedIndex = Math.max(0, items.length - 1);
    }
    if (level.selectedIndex < level.scrollOffset) {
      level.scrollOffset = level.selectedIndex;
    } else if (level.selectedIndex >= level.scrollOffset + maxVisibleItems) {
      level.scrollOffset = level.selectedIndex - maxVisibleItems + 1;
    }
    level.scrollOffset = Math.max(0, Math.min(level.scrollOffset, Math.max(0, items.length - maxVisibleItems)));

    if (items.length === 0) {
      lines.push(fitRow(`   ${th.fg("dim", "(no items in this category)")}`));
    } else {
      const end = Math.min(items.length, level.scrollOffset + maxVisibleItems);
      for (let i = level.scrollOffset; i < end; i++) {
        const item = items[i]!;
        const selected = i === level.selectedIndex;
        const pointer = selected ? th.fg("accent", " ▶ ") : "   ";
        const drillArrow = item.children && item.children.length > 0 ? " ▸" : "";
        const badgeStr = item.badge ? ` [${item.badge}]` : "";

        // Fit primary label + badge + drill indicator into labelColW cleanly.
        const rawLabel = `${item.label}${badgeStr}${drillArrow}`;
        const clippedLabel =
          visibleWidth(rawLabel) > labelColW ? truncateToWidth(rawLabel, labelColW, "…") : rawLabel;
        const labelPad = " ".repeat(Math.max(0, labelColW - visibleWidth(clippedLabel)));
        const styledLabel = selected
          ? th.bold(th.fg("accent", clippedLabel)) + labelPad
          : item.tokens === 0
            ? th.fg("dim", clippedLabel) + labelPad
            : clippedLabel + labelPad;

        const tokStr = padStartVis(formatTokens(item.tokens), tokW);
        const promptPctStr = padStartVis(formatPercent(item.promptPercent), pPromptW);
        const winPctStr = padStartVis(formatPercent(item.windowPercent), pWinW);
        const numStyle = (s: string) =>
          selected ? th.fg("accent", s) : item.tokens === 0 ? th.fg("dim", s) : s;

        let rowText =
          pointer +
          styledLabel +
          " " +
          numStyle(tokStr) +
          " " +
          numStyle(promptPctStr) +
          " " +
          numStyle(winPctStr);

        if (showShareBar) {
          const bar = renderBar(item.promptPercent / 100, shareW - 2, th, selected ? "accent" : "success");
          rowText += `  ${bar}`;
        }
        lines.push(fitRow(rowText));
      }
    }

    lines.push(sepRow());

    // Detail footer for selected item
    const selectedItem = items[level.selectedIndex];
    if (selectedItem) {
      lines.push(fitRow(` ${th.fg("muted", selectedItem.detail || selectedItem.label)}`));
      const breakdown = ` Baseline: ${formatTokens(selectedItem.staticTokens)} tok · Session: ${formatTokens(selectedItem.dynamicTokens)} tok`;
      const scrollInfo =
        items.length > maxVisibleItems
          ? `${level.selectedIndex + 1}/${items.length}`
          : "";
      const gap = Math.max(1, innerW - visibleWidth(breakdown) - visibleWidth(scrollInfo) - 1);
      lines.push(
        fitRow(
          th.fg("dim", breakdown) +
            (scrollInfo ? " ".repeat(gap) + th.fg("dim", `${scrollInfo} `) : ""),
        ),
      );
    } else {
      lines.push(fitRow(""));
    }

    // Keybinding hints
    const hints =
      this.stack.length > 1
        ? " ↑↓ move · Enter/→ drill in · Esc/← back · Tab top items · q close"
        : " ↑↓ move · Enter/→ drill in · Tab toggle Categories/Top · Esc close";
    lines.push(fitRow(th.fg("dim", hints)));
    lines.push(th.fg("border", `╰${"─".repeat(innerW)}╯`));

    this.cachedWidth = width;
    this.cachedLines = lines;
    return lines;
  }
}

export function formatPlainTextSummary(report: ContextReport): string {
  const prefix = report.calibration === "estimated" ? "~" : "";
  const header =
    report.contextWindow > 0
      ? `Context: ${prefix}${formatTokens(report.totalTokens)} / ${formatTokens(report.contextWindow)} (${formatPercent(report.windowPercent)} window, ${report.calibration})`
      : `Context: ${prefix}${formatTokens(report.totalTokens)} tokens (${report.calibration})`;
  const lines = [header];
  for (const cat of report.categories) {
    if (cat.tokens === 0 && cat.id !== "skills" && cat.id !== "plugins") continue;
    lines.push(
      `  ${cat.label}: ${formatTokens(cat.tokens)} (${formatPercent(cat.promptPercent)} prompt · ${formatPercent(cat.windowPercent)} win)`,
    );
  }
  return lines.join("\n");
}

const FILTER_COMPLETIONS: AutocompleteItem[] = [
  { value: "skills", label: "skills", description: "Skills catalog & loaded SKILL.md files" },
  { value: "plugins", label: "plugins", description: "Extensions, packages & MCP servers" },
  { value: "mcp", label: "mcp", description: "MCP servers & extension plugins" },
  { value: "files", label: "files", description: "AGENTS.md & loaded context files" },
  { value: "tools", label: "tools", description: "Built-in tool declarations & guidelines" },
  { value: "activity", label: "activity", description: "Built-in tool calls & results in session" },
  { value: "conversation", label: "conversation", description: "User/assistant messages & summaries" },
  { value: "top", label: "top", description: "Flat ranking of top token consumers" },
];

export default function contextUsageExtension(pi: ExtensionAPI): void {
  let lastForcedSystemPrompt: string | undefined;

  const clearTurnState = () => {
    lastForcedSystemPrompt = undefined;
  };
  pi.on("session_start", clearTurnState);
  pi.on("session_tree", clearTurnState);

  pi.on("before_agent_start", (event) => {
    lastForcedSystemPrompt = event.systemPromptOptions.forceSystemPrompt;
  });

  pi.registerCommand("context", {
    description: "Show prompt & context window usage by skills, extensions/MCP, tools, and files",
    getArgumentCompletions(prefix: string): AutocompleteItem[] | null {
      const q = prefix.trim().toLowerCase();
      const matches = FILTER_COMPLETIONS.filter((item) => item.value.startsWith(q));
      return matches.length > 0 ? matches : null;
    },
    handler: async (args: string, ctx: ExtensionCommandContext) => {
      const projection = ctx.sessionManager.buildSessionProjection();
      const model = ctx.model;
      const modelName = model ? `${model.provider}/${model.id}` : "no-model";

      const report = analyzeContextUsage({
        cwd: ctx.cwd,
        modelName,
        contextWindow: model?.contextWindow,
        contextUsage: ctx.getContextUsage(),
        systemPromptOptions: ctx.getSystemPromptOptions(),
        systemPrompt: ctx.getSystemPrompt(),
        forcedSystemPrompt: lastForcedSystemPrompt,
        allTools: pi.getAllTools(),
        activeTools: pi.getActiveTools(),
        commands: pi.getCommands(),
        mcpServers: pi.getMcpServers(),
        projectedMessages: projection.messages as unknown as ReadonlyArray<Record<string, unknown>>,
      });

      if (ctx.mode !== "tui") {
        if (ctx.hasUI) {
          ctx.ui.notify(formatPlainTextSummary(report), "info");
        }
        return;
      }

      let overlayTui: TUI | undefined;
      await ctx.ui.custom<void>(
        (tui, theme, keybindings, done) => {
          overlayTui = tui;
          return new ContextUsageOverlay(tui, theme, keybindings, report, () => done(undefined), args);
        },
        {
          overlay: true,
          overlayOptions: () => {
            const cols = overlayTui?.terminal?.columns ?? 100;
            return {
              width: Math.min(108, Math.max(52, Math.floor(cols * 0.88))),
              maxHeight: "86%",
              margin: 1,
              anchor: "center",
            };
          },
        },
      );
    },
  });
}
