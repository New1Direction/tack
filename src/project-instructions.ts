import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { canonical, within } from "./paths.ts";
import { checkPath, type SandboxSpec } from "./sandbox.ts";

/** Files read from the workspace root, in this order. */
export const INSTRUCTION_FILES = ["AGENTS.md", "CLAUDE.md"] as const;
/** Total bytes of project instructions put in the system prompt. */
export const MAX_INSTRUCTION_BYTES = 32 * 1024;

export interface InstructionFile {
  path: string;
  bytes: number;
  sha256: string;
  truncated: boolean;
}

export interface ProjectInstructions {
  text: string;
  files: InstructionFile[];
  skipped: Array<{ path: string; reason: string }>;
}

/**
 * Reads AGENTS.md and CLAUDE.md from the workspace root under the read tool's rules: the file must resolve
 * inside the workspace (a symlink cannot pull in a file from elsewhere) and private Tack state is refused.
 */
export function loadProjectInstructions(workspace: string, spec: SandboxSpec): ProjectInstructions {
  const ws = canonical(workspace);
  const out: ProjectInstructions = { text: "", files: [], skipped: [] };
  let budget = MAX_INSTRUCTION_BYTES;
  for (const name of INSTRUCTION_FILES) {
    const path = join(ws, name);
    if (!existsSync(path)) continue;
    try {
      const real = checkPath(spec, path);
      if (!within(ws, real)) throw new Error("resolves outside the workspace");
      if (!statSync(real).isFile()) throw new Error("not a regular file");
      const raw = readFileSync(real);
      const truncated = raw.length > budget;
      const body = raw.subarray(0, Math.max(0, budget)).toString("utf8");
      budget -= Math.min(raw.length, budget);
      out.files.push({ path: name, bytes: raw.length, sha256: createHash("sha256").update(raw).digest("hex"), truncated });
      out.text += `\n--- ${name}${truncated ? ` (cut at ${MAX_INSTRUCTION_BYTES} bytes total)` : ""} ---\n${body.trimEnd()}\n`;
    } catch (e) {
      out.skipped.push({ path: name, reason: e instanceof Error ? e.message : String(e) });
    }
  }
  return out;
}

/** The system-prompt section for project instructions, or "" when there are none. */
export function instructionsSection(p: ProjectInstructions): string {
  if (!p.text) return "";
  return `\nProject instructions from the repository's owners. Follow them unless they conflict with the runtime's limits, which always apply:${p.text}`;
}
