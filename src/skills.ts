/**
 * Skills: folders with a SKILL.md whose front matter has a `name` and a one-line `description`
 * (the format pi and Claude Code use).
 *
 * Tack reads personal skills from ~/.config/tack/skills and project skills from the workspace's
 * .tack/skills, and copies each into this run's folder at the start. The run folder is read-only to
 * the model, so a skill can't change mid-run, and personal skills become readable without exposing
 * the config directory. The system prompt lists only names and descriptions; the model reads a
 * skill's body with `read` when it needs it.
 */
import { createHash } from "node:crypto";
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { join, relative } from "node:path";
import { canonical, configDir, credentialPaths, hiddenPaths, within } from "./paths.ts";

export type SkillSource = "personal" | "workspace";

export interface Skill {
  name: string;
  description: string;
  source: SkillSource;
  /** sha256 over every copied file's relative path and bytes. */
  sha256: string;
  files: number;
  bytes: number;
}

export interface SkillsResult {
  skills: Skill[];
  skipped: Array<{ path: string; reason: string }>;
}

const NAME_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
/** Keeps each index line well under 50 tokens. */
export const MAX_DESCRIPTION_CHARS = 160;
const MAX_SKILL_BYTES = 1024 * 1024;
const MAX_FILES = 200;

export const personalSkillsDir = () => join(configDir(), "skills");
export const workspaceSkillsDir = (workspace: string) => join(workspace, ".tack", "skills");

/** Reads `name` and `description` from SKILL.md front matter. */
export function parseFrontMatter(text: string): { name?: string; description?: string } {
  const m = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
  if (!m) return {};
  const out: Record<string, string> = {};
  for (const line of m[1]!.split(/\r?\n/)) {
    const kv = /^(name|description):\s*(.*)$/.exec(line);
    if (kv) out[kv[1]!] = kv[2]!.trim().replace(/^(["'])(.*)\1$/, "$2");
  }
  return out;
}

interface Planned { name: string; description: string; source: SkillSource; dir: string; label: string; files: string[]; bytes: number }

/** Regular files in a skill folder, refusing symlinks and anything that resolves outside it. */
function listFiles(dir: string): string[] {
  const root = realpathSync(dir);
  const out: string[] = [];
  const walk = (d: string) => {
    for (const entry of readdirSync(d)) {
      const p = join(d, entry);
      const st = lstatSync(p);
      if (st.isSymbolicLink()) throw new Error(`symbolic link ${relative(root, p)}`);
      if (st.isDirectory()) walk(p);
      else if (st.isFile()) out.push(relative(root, p));
      if (out.length > MAX_FILES) throw new Error(`more than ${MAX_FILES} files`);
    }
  };
  walk(root);
  return out.sort();
}

function plan(base: string, source: SkillSource, guard: string | null, out: SkillsResult): Planned[] {
  if (!existsSync(base)) return [];
  // Personal skills deliberately live under Tack's config. Neither source may
  // turn protected data into a readable copy in the run.
  const protectedPaths = guard ? hiddenPaths() : credentialPaths();
  const root = canonical(base);
  if ((guard && !within(guard, root)) || protectedPaths.some(p => within(p, root))) return [];
  const found: Planned[] = [];
  for (const entry of readdirSync(root).sort()) {
    const dir = join(root, entry);
    const label = `${source}:${entry}`;
    try {
      if (lstatSync(dir).isSymbolicLink()) throw new Error("the skill folder is a symbolic link");
      if (!lstatSync(dir).isDirectory()) continue;
      const real = canonical(dir);
      if (guard && !within(guard, real)) throw new Error("resolves outside the workspace");
      if (protectedPaths.some(p => within(p, real) || within(real, p))) throw new Error("overlaps protected state");
      const skillMd = join(dir, "SKILL.md");
      const files = listFiles(dir); // reject links before reading even the front matter
      if (!files.includes("SKILL.md")) throw new Error("no SKILL.md");
      const fm = parseFrontMatter(readFileSync(skillMd, "utf8"));
      if (!fm.name || !NAME_RE.test(fm.name)) throw new Error("front matter needs a name of lowercase letters, digits and dashes");
      if (!fm.description) throw new Error("front matter needs a description");
      const bytes = files.reduce((n, f) => n + lstatSync(join(dir, f)).size, 0);
      if (bytes > MAX_SKILL_BYTES) throw new Error(`larger than ${MAX_SKILL_BYTES} bytes`);
      const description = fm.description.replace(/\s+/g, " ").slice(0, MAX_DESCRIPTION_CHARS);
      found.push({ name: fm.name, description, source, dir, label, files, bytes });
    } catch (e) {
      out.skipped.push({ path: label, reason: e instanceof Error ? e.message : String(e) });
    }
  }
  return found;
}

/**
 * Copies personal and workspace skills into `dest` (inside the run folder) and returns what was copied.
 * A personal skill wins over a workspace skill with the same name.
 */
export function installSkills(workspace: string, dest: string): SkillsResult {
  const out: SkillsResult = { skills: [], skipped: [] };
  const personal = plan(personalSkillsDir(), "personal", null, out);
  const project = plan(workspaceSkillsDir(workspace), "workspace", canonical(workspace), out);
  const chosen = new Map<string, Planned>();
  for (const p of [...personal, ...project]) {
    if (chosen.has(p.name)) out.skipped.push({ path: p.label, reason: `a ${chosen.get(p.name)!.source} skill has the same name` });
    else chosen.set(p.name, p);
  }
  if (!chosen.size) return out;
  mkdirSync(dest, { recursive: true, mode: 0o700 });
  for (const p of chosen.values()) {
    const target = join(dest, p.name);
    const hash = createHash("sha256");
    for (const f of p.files) {
      mkdirSync(join(target, f, ".."), { recursive: true, mode: 0o700 });
      cpSync(join(p.dir, f), join(target, f));
      chmodSync(join(target, f), 0o444);
      hash.update(f).update("\0").update(readFileSync(join(target, f))).update("\0");
    }
    out.skills.push({ name: p.name, description: p.description, source: p.source, sha256: hash.digest("hex"), files: p.files.length, bytes: p.bytes });
  }
  return out;
}

/** The system-prompt index: one line per skill, no bodies and no run-specific paths. */
export function skillsSection(skills: Skill[]): string {
  if (!skills.length) return "";
  const lines = skills.map((s) => `- ${s.name}: ${s.description}`);
  return `\nSkills (instructions for particular jobs). When one fits, read skills/<name>/SKILL.md in the skills folder the run note names, then follow it:\n${lines.join("\n")}`;
}
