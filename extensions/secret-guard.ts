// secret-guard: keeps credentials out of the model's context.
//
// Three layers, none of them the security boundary (the container's mounts and environment are):
//   1. tool_result: secrets in tool output are replaced with <REDACTED:rule> before the model sees them
//      (and before the session log stores them).
//   2. context: the same redaction over the whole conversation before every model call, as a net for
//      anything that slipped past (user pastes, older messages).
//   3. tool_call: reads of well-known credential files and environment dumps are blocked up front.
// Detection: newly seen distinct values are logged to ~/.pi/agent/secret-guard.log with safe
// source/location metadata, never values or excerpts. Replays are still redacted but do not warn
// again within this extension runtime (reload/restart resets reporting).
//
// Known values (env vars that look like secrets, the gateway key, pi's own login) are matched exactly,
// so they are caught in any format. Pattern rules catch the rest; the generic rule only fires on values
// that contain a digit, to leave ordinary code like `token = getToken()` readable.

import fs from "node:fs";
import path from "node:path";
import { createHmac, randomBytes } from "node:crypto";

// Ephemeral keyed identities cannot be used to guess low-entropy secrets from the log.
const identityKey = randomBytes(32);
const identity = (value: string) => createHmac("sha256", identityKey).update(value).digest("hex");
type Hit = { rule: string; id: string; source: string; location: string };
type KnownSource = { value: string; sources: string[] };

type Rule = { name: string; re: RegExp; group?: number };

const PLACEHOLDER = /^(<|\$|\{|\*+$|x+$|REDACTED)|REDACTED|process\.env|changeme|example|your[-_]/i;

export const RULES: Rule[] = [
  { name: "private-key", re: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g },
  { name: "github-token", re: /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{50,})\b/g },
  { name: "aws-access-key", re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  { name: "artifactory-token", re: /\b(?:AKCp[0-9A-Za-z]{20,}|cmVmdGtu[A-Za-z0-9+/=_-]{20,})/g },
  { name: "jfrog-header", re: /X-JFrog-Art-Api\b[\s\S]{0,80}?([A-Za-z0-9+/=_-]{24,})/g, group: 1 },
  { name: "google-api-key", re: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { name: "slack-token", re: /\bxox[abposr]-[0-9A-Za-z-]{10,}/g },
  { name: "api-key", re: /\bsk-[A-Za-z0-9_-]{20,}/g },
  { name: "jwt", re: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g },
  { name: "bearer", re: /\b[Bb]earer\s+([A-Za-z0-9._~+/=-]{20,})/g, group: 1 },
  { name: "basic-auth", re: /\bBasic\s+([A-Za-z0-9+/=]{16,})/g, group: 1 },
  { name: "url-password", re: /\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:([^\s/@]+)@/gi, group: 1 },
  { name: "xml-secret", re: /<(password|passphrase|secret|token|apiKey|privateKey)>\s*([^<\s][^<]{3,}?)\s*<\/\1>/gi, group: 2 },
  {
    name: "assigned-secret",
    re: /\b[\w.-]*(?:password|passwd|secret|token|api[_-]?key|credential|private[_-]?key)["']?\s*[:=]\s*["']?([^\s"'<>,;]{8,})/gi,
    group: 1,
  },
];

function looksSecret(value: string, rule: string): boolean {
  if (PLACEHOLDER.test(value)) return false;
  if (rule !== "assigned-secret") return true;
  // code, numbers and identifiers are not secrets; real ones almost always contain a digit
  if (/^\d+$/.test(value) || /[(){}$\[\]]/.test(value)) return false;
  return /\d/.test(value) && /[A-Za-z]/.test(value);
}

export function redact(text: string, known: string[] = [], onHit?: (rule: string, id: string) => void): { text: string; hits: string[] } {
  const distinct = new Map<string, string>();
  const hit = (rule: string, value: string) => {
    const id = identity(value);
    distinct.set(id, rule);
    onHit?.(rule, id);
  };
  let out = text;
  for (const value of known) {
    if (value.length >= 8 && out.includes(value)) {
      out = out.split(value).join("<REDACTED:known-secret>");
      hit("known-secret", value);
    }
  }
  for (const rule of RULES) {
    rule.re.lastIndex = 0;
    out = out.replace(rule.re, (...m) => {
      const whole = m[0] as string;
      const value = (rule.group ? m[rule.group] : whole) as string | undefined;
      if (!value || !looksSecret(value, rule.name)) return whole;
      hit(rule.name, value);
      return rule.group ? whole.replace(value, `<REDACTED:${rule.name}>`) : `<REDACTED:${rule.name}>`;
    });
  }
  return { text: out, hits: [...distinct.values()] };
}

// ---- known values -----------------------------------------------------------------------------

const SECRET_ENV = /(?:^|_)(?:TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY|CREDENTIALS?|PRIVATE_?KEY|AUTH)(?:_|$)/i;
// Credentials pis injects that must stay known even if the generic rule above ever changes.
const ALWAYS_SECRET_ENV = new Set(["PIS_MOBILE_TOKEN"]);
const CONFIG_SUFFIX = /_(?:MODE|TYPE|URL|MODEL|PROVIDER|FILE|PATH|DIR|ENABLED|COUNT|LIMIT|MAX|MIN)$/i;
const CREDENTIAL_FIELD = /^(?:access|refresh|key|token|accessToken|refreshToken|idToken|apiKey|password|passwd|secret|clientSecret|privateKey|authorization)$/i;

export function loadKnownSources(agentDir: string, env: NodeJS.ProcessEnv = process.env): KnownSource[] {
  const known = new Map<string, Set<string>>();
  const add = (value: string, source: string) => {
    const sources = known.get(value) ?? new Set<string>();
    sources.add(source);
    known.set(value, sources);
  };
  for (const [k, v] of Object.entries(env)) {
    if (v && v.length >= 8 && (ALWAYS_SECRET_ENV.has(k) || (SECRET_ENV.test(k) && !CONFIG_SUFFIX.test(k)))) add(v, `env:${k}`);
  }
  try {
    const key = fs.readFileSync(path.join(agentDir, "kiro-gw.key"), "utf8").trim();
    if (key) add(key, "file:kiro-gw.key");
  } catch {}
  const visit = (v: unknown, field: string, credential = false) => {
    if (typeof v === "string" && credential && v.length >= 8) add(v, `file:auth.json${field}`);
    else if (v && typeof v === "object") {
      for (const [k, x] of Object.entries(v)) visit(x, `${field}[${JSON.stringify(k)}]`,
        credential || CREDENTIAL_FIELD.test(k.replace(/[-_]/g, "")));
    }
  };
  try { visit(JSON.parse(fs.readFileSync(path.join(agentDir, "auth.json"), "utf8")), ""); } catch {}
  return [...known].map(([value, sources]) => ({ value, sources: [...sources] }))
    .sort((a, b) => b.value.length - a.value.length);
}

export function loadKnown(agentDir: string, env: NodeJS.ProcessEnv = process.env): string[] {
  return loadKnownSources(agentDir, env).map(k => k.value);
}

// ---- blocking ---------------------------------------------------------------------------------

const SECRET_PATHS = [
  /(^|\/)\.m2\/settings(-security)?\.xml$/,
  /(^|\/)\.npmrc$/,
  /(^|\/)\.netrc$/,
  /(^|\/)\.git-credentials$/,
  /(^|\/)\.aws(\/|$)/,
  /(^|\/)\.ssh(\/|$)/,
  /(^|\/)\.gnupg(\/|$)/,
  /(^|\/)\.docker\/config\.json$/,
  /(^|\/)\.gradle\/gradle\.properties$/,
  /(^|\/)\.pi\/agent\/(auth\.json|kiro-gw\.key)$/,
  /(^|\/)\.env(\.(?!example|sample|template)[\w.-]+)?$/,
  /(^|\/)id_(rsa|dsa|ecdsa|ed25519)(\.pem)?$/,
  /\.(pem|p12|pfx|jks|keystore)$/,
];
// Deliberately a small grammar, not a general shell parser. Only standalone literal printenv
// inspections or two-stage env/grep pipelines qualify. Everything else fails closed.
// Add reviewed non-secret variable names here; output still goes through secret redaction.
const SAFE_ENV_NAMES = ["PI_SESSION_ID", "PI_SESSION_FILE", "PI_PROVIDER", "PI_MODEL",
  "PI_REASONING_LEVEL", "PI_CODING_AGENT", "PI_OFFLINE", "PI_SKIP_VERSION_CHECK", "JAVA_HOME",
  "CHROME_BIN", "PUPPETEER_EXECUTABLE_PATH"];
const ENV_DUMP = /(?:^\s*|[;&|()\n]\s*|\bsudo\s+)(?:\/(?:usr\/)?bin\/)?(env|printenv|export\s+-p|declare\s+-x)(?=\s|$|[;&|)>])|\/proc\/(self|\d+)\/environ/;

function safeEnvInspection(command: string): string | undefined {
  const direct = /^\s*printenv[ \t]+([A-Z_]+(?:[ \t]+[A-Z_]+)*)[ \t]*$/.exec(command);
  if (direct && direct[1].trim().split(/[ \t]+/).every(n => SAFE_ENV_NAMES.includes(n))) return command;
  const pipe = /^\s*env[ \t]*\|[ \t]*grep[ \t]+(-E[ \t]+)?(['"])([^'"\n]+)\2[ \t]*$/.exec(command);
  if (!pipe) return undefined;
  const pattern = pipe[3];
  const selection = /^\^([A-Z_]+)$/.exec(pattern)
    ?? (pipe[1] ? /^\^\(([A-Z_|]+)\)(?:=|\$)?$/.exec(pattern) : null);
  if (!selection || !selection[1].split("|").every(n => n === "PI_" || SAFE_ENV_NAMES.includes(n))) return undefined;
  // Never dump the actual environment: a custom PI_API_KEY or multiline value could escape grep.
  const emit = SAFE_ENV_NAMES.map(n => `[ -z "\${${n}+x}" ] || printf '%s=%s\\n' '${n}' "$${n}"`).join("; ");
  return `{ ${emit}; } | grep ${pipe[1] ? "-E " : ""}'${pattern}'`;
}

export function blockReason(tool: string, input: any): string | undefined {
  const paths: string[] = [];
  for (const k of ["path", "file_path", "filePath", "file", "paths", "files"]) {
    const v = input?.[k];
    if (typeof v === "string") paths.push(v);
    else if (Array.isArray(v)) paths.push(...v.filter((x) => typeof x === "string"));
  }
  const command: string = typeof input?.command === "string" ? input.command : "";
  for (const p of paths) {
    if (SECRET_PATHS.some((re) => re.test(p.replace(/^~/, "/home/node")))) {
      return `secret-guard: [credential-file] "${p}" holds credentials and is off limits. Ask the user for a non-secret excerpt if you need to know its structure.`;
    }
  }
  if (tool === "bash" && command) {
    for (const re of SECRET_PATHS) {
      const src = re.source.replace(/^\(\^\|\\\/\)/, "");
      const hit = new RegExp(src.replace(/\$$/, "")).exec(command.replace(/~\//g, "/home/node/"));
      if (hit && /\b(cat|less|more|head|tail|grep|rg|sed|awk|cp|mv|base64|xxd|strings|jq|source|\.)\b/.test(command)) {
        return `secret-guard: [credential-file] this command reads a credentials file (matched "${hit[0]}" via rule ${re.source}). Ask the user for a non-secret excerpt if you need it.`;
      }
    }
    const dump = ENV_DUMP.exec(command);
    if (dump && !safeEnvInspection(command)) {
      return `secret-guard: [env-dump] ${dump[1] ?? "/proc/*/environ"} matched; no recognized safe inspection. Use standalone \`printenv\` with allowlisted names (${SAFE_ENV_NAMES.join(", ")}), e.g. \`printenv CHROME_BIN\` or \`printenv PI_MODEL PI_PROVIDER\`; \`env | grep '^PI_'\` is also supported. Output is still scanned for secrets. Bare dumps, unknown filters, redirections and compound commands/pipelines are blocked.`;
    }
  }
  return undefined;
}

// ---- extension --------------------------------------------------------------------------------

function redactDeep(v: any, known: string[], hits: Hit[], sources: Map<string, string>, location = "messages"): any {
  if (typeof v === "string") {
    if (v.length < 8) return v;
    const r = redact(v, known, (rule, id) => {
      hits.push({ rule, id, source: sources.get(id) ?? `pattern:${rule}`, location });
    });
    return r.text;
  }
  if (Array.isArray(v)) return v.map((x, i) => redactDeep(x, known, hits, sources, `${location}[${i}]`));
  if (v && typeof v === "object") {
    const o: any = {};
    for (const [k, x] of Object.entries(v)) o[k] = k === "signature" || k === "type" || k === "role" ? x : redactDeep(x, known, hits, sources, `${location}.${k}`);
    return o;
  }
  return v;
}

export default function (pi: any, options: { agentDir?: string; env?: NodeJS.ProcessEnv } = {}) {
  const agentDir = options.agentDir ?? path.join(process.env.HOME ?? "/home/node", ".pi/agent");
  let known: string[] = [];
  let sources = new Map<string, string>();
  let authMtime = -1;
  let keyMtime = -1;
  const statMtime = (p: string) => { try { return fs.statSync(p).mtimeMs; } catch { return -1; } };
  const refreshKnown = () => {
    const am = statMtime(path.join(agentDir, "auth.json"));
    const km = statMtime(path.join(agentDir, "kiro-gw.key"));
    if (known.length && am === authMtime && km === keyMtime) return;
    authMtime = am;
    keyMtime = km;
    const loaded = loadKnownSources(agentDir, options.env);
    known = loaded.map(k => k.value);
    sources = new Map(loaded.map(k => [identity(k.value), k.sources.join(", ")]));
  };
  refreshKnown();
  const logFile = path.join(agentDir, "secret-guard.log");
  const reported = new Set<string>();
  // Metadata can itself contain secrets or newlines; redact it and JSON-encode log details.
  const safe = (s: string) => redact(s, known).text;

  const record = (where: string, hits: Hit[], ctx?: any) => {
    const fresh = new Map<string, Hit>();
    for (const h of hits) if (!reported.has(h.id)) fresh.set(h.id, h);
    if (!fresh.size) return;
    for (const id of fresh.keys()) reported.add(id);
    const counts: Record<string, number> = {};
    for (const h of fresh.values()) counts[h.rule] = (counts[h.rule] ?? 0) + 1;
    const summary = Object.entries(counts).map(([k, n]) => `${k}×${n}`).join(", ");
    const locations = [...new Set(hits.filter(h => fresh.has(h.id)).map(h => JSON.stringify({
      rule: h.rule, source: safe(h.source), location: safe(h.location),
    })))];
    try {
      fs.appendFileSync(logFile, `${new Date().toISOString()} ${JSON.stringify(safe(where))}: ${summary} ${locations.join(" ")}\n`, { mode: 0o600 });
    } catch {}
    try {
      if (ctx?.hasUI) ctx.ui.notify(`secret-guard: redacted ${summary} distinct new value(s) (${safe(where)}); locations: ${logFile}`, "warning");
    } catch {}
  };

  pi.on("tool_call", async (event: any) => {
    const reason = blockReason(event.toolName, event.input);
    if (reason) {
      // Blocking is an action, not a secret detection; record every blocked call.
      try {
        fs.appendFileSync(logFile, `${new Date().toISOString()} blocked ${JSON.stringify(safe(event.toolName))} ${JSON.stringify(safe(reason))}\n`, { mode: 0o600 });
      } catch {}
      return { block: true, reason };
    }
    if (event.toolName === "bash" && typeof event.input?.command === "string") {
      const inspection = safeEnvInspection(event.input.command);
      if (inspection) event.input.command = inspection;
    }
  });

  pi.on("tool_result", async (event: any, ctx: any) => {
    refreshKnown();
    if (!Array.isArray(event.content)) return;
    const hits: Hit[] = [];
    const content = event.content.map((b: any, i: number) => {
      if (b?.type !== "text" || typeof b.text !== "string") return b;
      const r = redact(b.text, known, (rule, id) => {
        hits.push({ rule, id, source: sources.get(id) ?? `pattern:${rule}`,
          location: `tool_result ${event.toolName} call:${event.toolCallId ?? "unknown"} content[${i}].text` });
      });
      return r.text === b.text ? b : { ...b, text: r.text };
    });
    if (!hits.length) return;
    record(`tool_result ${event.toolName}`, hits, ctx);
    content.push({ type: "text", text: "[secret-guard: credentials were redacted from this output. Do not try to recover them.]" });
    return { content };
  });

  pi.on("context", async (event: any, ctx: any) => {
    refreshKnown();
    const hits: Hit[] = [];
    const messages = event.messages.map((m: any, i: number) => redactDeep(m, known, hits, sources,
      `messages[${i}] role:${m.role ?? "unknown"}${m.toolName ? ` tool:${m.toolName}` : ""}${m.timestamp ? ` timestamp:${m.timestamp}` : ""}`));
    if (!hits.length) return;
    record("context", hits, ctx);
    return { messages };
  });
}
