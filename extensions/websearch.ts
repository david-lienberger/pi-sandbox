// websearch: DuckDuckGo Lite web search with deterministic egress checks and HITL approval.
//
// Defense-in-depth before any network call:
//   1. Deterministic policy gate: length/newline caps, secret-guard patterns & known secrets,
//      local paths, private IPs, internal domains, and code/blob heuristics.
//   2. Fail-closed headless check: blocks if ctx.hasUI is false.
//   3. HITL approval: pre-filled ctx.ui.input() lets the user approve, edit, or cancel.
//      Edited queries are re-validated against the deterministic gate.
//   4. Egress: curl over HTTPS via the sandbox Squid proxy (lite.duckduckgo.com in proxy/allowlist.txt).

import { execFile } from "node:child_process";
import os from "node:os";
import path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { loadKnown, redact } from "./secret-guard.ts";

const MAX_QUERY_CHARS = 160;
const DEFAULT_MAX_RESULTS = 5;
const MAX_RESULTS_CAP = 10;
const CURL_TIMEOUT_SECS = 10;
const DDG_LITE_URL = "https://lite.duckduckgo.com/lite/";

type BlockedPattern = { name: string; re: RegExp };

export const BLOCKED_PATTERNS: BlockedPattern[] = [
  {
    name: "local-path",
    re: /(?:^|[\s"'(=])(?:\/Users\/|\/home\/|\/workspace\/|\/etc\/|\/var\/|\/tmp\/|[A-Za-z]:\\)/,
  },
  {
    name: "private-ip",
    re: /\b(?:127\.0\.0\.1|10\.\d{1,3}\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3})\b/,
  },
  {
    name: "internal-domain",
    re: /\b[\w.-]+\.(?:internal|local|corp|lan|intranet)\b/i,
  },
  ...(process.env.PIS_WEBSEARCH_BLOCK_DOMAINS
    ? [{ name: "custom-internal-domain", re: new RegExp(`\\b(?:${process.env.PIS_WEBSEARCH_BLOCK_DOMAINS})\\b`, "i") }]
    : []),
  ...(process.env.PIS_WEBSEARCH_BLOCK_SCOPES
    ? [{ name: "internal-package-scope", re: new RegExp(`(?:^|\\s)(?:${process.env.PIS_WEBSEARCH_BLOCK_SCOPES})`, "i") }]
    : []),
  {
    name: "code-or-stacktrace",
    re: /[{}]|;\s*$|\bat\s+[\w.$<>]+\s*\([^)]*:\d+:\d+\)/,
  },
  {
    name: "encoded-blob",
    re: /[A-Za-z0-9+/=]{32,}/,
  },
];

export type ValidationResult =
  | { ok: true; query: string }
  | { ok: false; reason: string };

export function validateQuery(rawQuery: string, knownSecrets: string[] = []): ValidationResult {
  const trimmed = rawQuery.trim();
  if (!trimmed) {
    return { ok: false, reason: "Query is empty." };
  }
  if (/[\r\n]/.test(trimmed)) {
    return { ok: false, reason: "Multiline queries are not allowed." };
  }
  if (trimmed.length > MAX_QUERY_CHARS) {
    return { ok: false, reason: `Query exceeds ${MAX_QUERY_CHARS} characters (${trimmed.length}).` };
  }

  const secretCheck = redact(trimmed, knownSecrets);
  if (secretCheck.hits.length > 0) {
    return {
      ok: false,
      reason: `Query matched secret-guard rules (${secretCheck.hits.join(", ")}).`,
    };
  }

  for (const rule of BLOCKED_PATTERNS) {
    if (rule.re.test(trimmed)) {
      return { ok: false, reason: `Query matched blocked pattern (${rule.name}).` };
    }
  }

  return { ok: true, query: trimmed };
}

export type SearchResult = {
  title: string;
  url: string;
  snippet: string;
};

function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&#x27;/gi, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/&#(\d+);/g, (_, dec) => String.fromCharCode(Number(dec)))
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
}

function stripTags(html: string): string {
  return decodeHtmlEntities(html.replace(/<[^>]+>/g, " "))
    .replace(/\s+/g, " ")
    .trim();
}

function unwrapDdgUrl(href: string): string {
  const decoded = decodeHtmlEntities(href.trim());
  const normalized = decoded.startsWith("//") ? `https:${decoded}` : decoded;
  try {
    const parsed = new URL(normalized);
    if (parsed.hostname.endsWith("duckduckgo.com") && parsed.pathname === "/l/") {
      const uddg = parsed.searchParams.get("uddg");
      if (uddg) return uddg;
    }
  } catch {
    // Keep original href if URL parsing fails
  }
  return decoded;
}

export function parseDuckDuckGoLite(html: string, maxResults = DEFAULT_MAX_RESULTS): SearchResult[] {
  const limit = Math.max(1, Math.min(MAX_RESULTS_CAP, Math.floor(maxResults)));
  const anchorRe = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi;
  const classRe = /\bclass=(?:'([^']*)'|"([^"]*)")/i;
  const hrefRe = /\bhref=(?:'([^']*)'|"([^"]*)")/i;
  const snippetRe = /<td\b[^>]*\bclass=(?:'[^']*result-snippet[^']*'|"[^"]*result-snippet[^"]*")[^>]*>([\s\S]*?)<\/td>/gi;

  const links: { url: string; title: string; index: number }[] = [];
  for (const m of html.matchAll(anchorRe)) {
    const attrs = m[1] ?? "";
    const classMatch = attrs.match(classRe);
    const cls = classMatch?.[1] ?? classMatch?.[2] ?? "";
    if (!/\bresult-link\b/.test(cls)) continue;
    const hrefMatch = attrs.match(hrefRe);
    const href = hrefMatch?.[1] ?? hrefMatch?.[2] ?? "";
    const title = stripTags(m[2] ?? "");
    if (!href || !title) continue;
    links.push({ url: unwrapDdgUrl(href), title, index: m.index ?? 0 });
  }

  const snippets: { text: string; index: number }[] = [];
  for (const m of html.matchAll(snippetRe)) {
    snippets.push({ text: stripTags(m[1] ?? ""), index: m.index ?? 0 });
  }

  const results: SearchResult[] = [];
  let snippetIdx = 0;
  for (let i = 0; i < links.length && results.length < limit; i++) {
    const link = links[i];
    const nextLinkIndex = i + 1 < links.length ? links[i + 1].index : Number.POSITIVE_INFINITY;
    while (snippetIdx < snippets.length && snippets[snippetIdx].index < link.index) {
      snippetIdx++;
    }
    let snippet = "";
    if (snippetIdx < snippets.length && snippets[snippetIdx].index < nextLinkIndex) {
      snippet = snippets[snippetIdx].text;
      snippetIdx++;
    }
    results.push({ title: link.title, url: link.url, snippet });
  }

  return results;
}

export function formatResults(query: string, results: SearchResult[]): string {
  if (results.length === 0) {
    return `No results found for: ${query}`;
  }
  return results
    .map((r, i) => {
      const lines = [`${i + 1}. ${r.title}`, `   ${r.url}`];
      if (r.snippet) lines.push(`   ${r.snippet}`);
      return lines.join("\n");
    })
    .join("\n\n");
}

function runCurlSearch(query: string, signal?: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    const args = [
      "--silent",
      "--show-error",
      "--fail-with-body",
      "--max-time",
      String(CURL_TIMEOUT_SECS),
      "--proto",
      "=https",
      "--proto-redir",
      "=https",
      "--location",
      "--user-agent",
      "Mozilla/5.0 (compatible; pi-sandbox-websearch/1.0)",
      "--data-urlencode",
      `q=${query}`,
      DDG_LITE_URL,
    ];
    execFile("curl", args, { signal, maxBuffer: 2 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        const detail = stderr?.trim() || err.message;
        reject(new Error(`DuckDuckGo request failed: ${detail}`));
        return;
      }
      resolve(stdout);
    });
  });
}

export default function (pi: ExtensionAPI) {
  const agentDir = process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi/agent");
  let cachedKnown: string[] | undefined;
  const getKnown = () => (cachedKnown ??= loadKnown(agentDir));

  pi.registerTool({
    name: "websearch",
    label: "Web Search",
    description:
      "Call websearch (exact tool name) to search the public web via DuckDuckGo. Formulate short, abstract queries (max 160 chars, single line) using only public library, language, or error concepts. Never include proprietary code, file paths, internal hostnames, stack traces, or secrets. Every query is checked and requires user approval.",
    promptSnippet: "Search the public web via DuckDuckGo with user approval",
    promptGuidelines: [
      "Use websearch for public web searches, calling it by its exact registered name with a query argument.",
    ],
    parameters: Type.Object({
      query: Type.String({ description: "Short public search query (max 160 chars, single line)" }),
      maxResults: Type.Optional(Type.Number({ description: "Max results to return (1-10, default 5)" })),
    }),
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const known = getKnown();
      const initialCheck = validateQuery(params.query, known);
      if (!initialCheck.ok) {
        return {
          content: [{ type: "text", text: `Blocked by websearch policy: ${initialCheck.reason}` }],
          details: { blocked: true, reason: initialCheck.reason },
          isError: true,
        };
      }

      if (!ctx.hasUI) {
        return {
          content: [{ type: "text", text: "Blocked: websearch requires interactive user approval (no UI available)." }],
          details: { blocked: true, reason: "no-ui" },
          isError: true,
        };
      }

      const choice = await ctx.ui.select(
        `Approve web search?\n\n  ${initialCheck.query}`,
        ["Approve", "Edit query", "Cancel"],
        { blockedKind: "permission" },
      );

      let candidateQuery: string | undefined;
      if (choice === "Approve") {
        candidateQuery = initialCheck.query;
      } else if (choice === "Edit query") {
        candidateQuery = await ctx.ui.editor("Edit web search query:", initialCheck.query);
      }

      if (candidateQuery === undefined || candidateQuery.trim() === "") {
        return {
          content: [{ type: "text", text: "Web search cancelled by user." }],
          details: { blocked: true, reason: "user-cancelled" },
          isError: true,
        };
      }

      const finalCheck = validateQuery(candidateQuery, known);
      if (!finalCheck.ok) {
        return {
          content: [{ type: "text", text: `Blocked edited query by websearch policy: ${finalCheck.reason}` }],
          details: { blocked: true, reason: finalCheck.reason },
          isError: true,
        };
      }

      const html = await runCurlSearch(finalCheck.query, signal);
      if (/anomaly\.js|bots use DuckDuckGo/i.test(html)) {
        return {
          content: [{ type: "text", text: "DuckDuckGo rate-limited or challenged the request. Try again later." }],
          details: { query: finalCheck.query, rateLimited: true },
          isError: true,
        };
      }

      const results = parseDuckDuckGoLite(html, params.maxResults ?? DEFAULT_MAX_RESULTS);
      return {
        content: [{ type: "text", text: formatResults(finalCheck.query, results) }],
        details: { query: finalCheck.query, resultCount: results.length },
      };
    },
  });
}
