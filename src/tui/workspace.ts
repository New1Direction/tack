import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { canonical, configDir, credentialPaths, privateDirs, within } from "../paths.ts";
import { singleLine } from "./theme.ts";

export interface Preferences { theme?: string; notify?: boolean; titles?: Record<string,string> }
const file = (root: string) => join(configDir(), "ui", createHash("sha256").update(root).digest("hex") + ".json");
export function preferences(root: string): Preferences {
  try { return JSON.parse(readFileSync(file(root), "utf8")) ?? {}; } catch { return {}; }
}
export function savePreferences(root: string, prefs: Preferences) {
  mkdirSync(join(configDir(), "ui"), { recursive: true, mode: 0o700 });
  writeFileSync(file(root), JSON.stringify(prefs), {mode: 0o600});
}

/** Read only local HEAD; never run repository-configured hooks or commands to paint the header. */
export function branch(root: string) {
  try {
    const head = join(root, ".git", "HEAD");
    if (canonical(head) !== head || !lstatSync(head).isFile() || lstatSync(head).size > 1024) return "";
    const text = readFileSync(head, "utf8").trim();
    return /^ref: refs\/heads\//.test(text) ? singleLine(text.slice(16)) : /^[a-f0-9]{40,64}$/.test(text) ? text.slice(0,8) : "";
  } catch { return ""; }
}

/** Suggestions insert names, never file contents. Skip symlinks and private or generated trees. */
export function filenames(root: string) {
  const found: string[] = [], dirs = [""];
  let hidden: string[];
  try { hidden = [...privateDirs(), ...credentialPaths()]; } catch { return []; }
  const start = performance.now();
  while (dirs.length && found.length < 5000 && performance.now() - start < 80) {
    const dir = dirs.shift()!;
    try {
      const path = join(root, dir);
      if (canonical(path) !== path || hidden.some(p => within(p, path))) continue;
      for (const entry of readdirSync(path, {withFileTypes: true})) {
        if (entry.name.startsWith(".") || /^(node_modules|dist|target|build|vendor)$/.test(entry.name) || singleLine(entry.name) !== entry.name) continue;
        const name = join(dir, entry.name);
        if (entry.isDirectory()) dirs.push(name);
        else if (entry.isFile() && !hidden.some(p => within(p, join(root, name)))) found.push(name);
        if (found.length >= 5000) break;
      }
    } catch { /* unreadable */ }
  }
  return found;
}
