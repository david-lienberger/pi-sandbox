// path-guard: blocks pi's file tools from touching paths outside the project.
//
// This is a convenience layer that stops the model from wandering into other
// directories by accident. It is NOT the security boundary: bash and any
// process the agent starts can still reach everything the container can see.
// The container's mount set and read-only mounts are the real boundary.

import fs from "node:fs";
import path from "node:path";

// Keys in tool inputs that carry paths. Scanned generically so the guard keeps
// working if pi renames or adds file tools.
const PATH_KEYS = new Set(["path", "paths", "file_path", "filePath", "file", "files", "dir", "directory", "cwd"]);

// Tools whose inputs are not file paths. bash is deliberately not guarded here:
// shell commands cannot be checked reliably by inspecting their text.
const SKIP_TOOLS = new Set(["bash"]);

// Extra locations the file tools may use besides the project.
const fromEnv = (name: string) => (process.env[name] ?? "").split(":").filter(Boolean);
const EXTRA_READ_WRITE = ["/tmp", ...fromEnv("PIS_EXTRA_RW")];
// pi's own docs, shared and sandbox-only skills, plus the plans directory in plan/implement mode (read-only
// so the model can re-read earlier plans; only plan_complete, which writes
// via fs directly and is not a file tool, may write there).
const EXTRA_READ_ONLY = [
  "/usr/local/lib/node_modules/@earendil-works",
  path.join(process.env.HOME ?? "/home/node", ".pi/agent/skills"),
  path.join(process.env.HOME ?? "/home/node", ".pi/agent/sandbox-skills"),
  ...(process.env.PIS_PLAN_DIR ? [process.env.PIS_PLAN_DIR] : []),
  ...fromEnv("PIS_EXTRA_RO"),
];

const READ_ONLY_TOOLS = new Set(["read", "ls", "grep", "find"]);

function realpathOrNearest(p: string): string {
  // For files that do not exist yet (write), resolve the nearest existing
  // ancestor so symlinked parents cannot be used to escape.
  let current = p;
  const rest: string[] = [];
  while (true) {
    try {
      return path.join(fs.realpathSync(current), ...rest.reverse());
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return p;
      rest.push(path.basename(current));
      current = parent;
    }
  }
}

function isInside(child: string, parent: string): boolean {
  return child === parent || child.startsWith(parent.endsWith(path.sep) ? parent : parent + path.sep);
}

function collectPaths(input: unknown, out: string[] = []): string[] {
  if (!input || typeof input !== "object") return out;
  for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
    if (PATH_KEYS.has(key)) {
      if (typeof value === "string") out.push(value);
      else if (Array.isArray(value)) for (const v of value) if (typeof v === "string") out.push(v);
    } else if (value && typeof value === "object") {
      collectPaths(value, out);
    }
  }
  return out;
}

export default function (pi: any) {
  pi.on("tool_call", async (event: any, ctx: any) => {
    const tool: string = event.toolName;
    if (SKIP_TOOLS.has(tool)) return;

    const cwd: string = ctx?.cwd ?? process.cwd();
    const root = realpathOrNearest(cwd);
    const allowed = [root, ...EXTRA_READ_WRITE.map(realpathOrNearest)];
    if (READ_ONLY_TOOLS.has(tool)) allowed.push(...EXTRA_READ_ONLY);

    for (const raw of collectPaths(event.input)) {
      const expanded = raw.startsWith("~") ? path.join(process.env.HOME ?? "/", raw.slice(1)) : raw;
      const resolved = realpathOrNearest(path.resolve(root, expanded));
      if (!allowed.some((dir) => isInside(resolved, dir))) {
        return {
          block: true,
          reason: `path-guard: "${raw}" is outside the project directory (${root}) and the directories added with --add/--add-rw.`,
        };
      }
    }
  });
}
