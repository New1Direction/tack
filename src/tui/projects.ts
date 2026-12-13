import { lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { scratchHome, workspaceLabel } from "../chat-workspace.ts";
import { canonical, configDir, hiddenPaths, homePaths, within } from "../paths.ts";
import { assertWorkspace } from "../sandbox.ts";
import { singleLine } from "./theme.ts";

const historyPath = () => join(configDir(), "ui", "projects.json");
const safeName = (s: string) => singleLine(s) === s && !/[\x00-\x1f\x7f]/.test(s);

function history(): string[] {
  try {
    const file = historyPath();
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.size > 65536) return [];
    const paths: unknown = JSON.parse(readFileSync(file, "utf8"));
    return Array.isArray(paths) ? paths.filter(p => typeof p === "string" && resolve(p) === p && safeName(p)).slice(0, 8) : [];
  } catch { return []; }
}

/** Local UI state only. Never record a prompt, a draft or a folder merely browsed. */
export function rememberProject(root: string) {
  if (process.env.TACK_RECENTS === "off") return;
  const file = historyPath(), temp = file + "." + crypto.randomUUID();
  try {
    if (scratchHome(root) || !safeName(root) || canonical(root) !== root) return;
    assertWorkspace(root);
    const previous = history();
    if (previous[0] === root) return;
    const paths = [root, ...previous.filter(p => p !== root)].slice(0, 8);
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    if (canonical(dirname(file)) !== join(canonical(configDir()), "ui")) return;
    writeFileSync(temp, JSON.stringify(paths), { mode: 0o600, flag: "wx" });
    renameSync(temp, file);
  } catch { try { unlinkSync(temp); } catch { /* optional preference */ } }
}

export interface ProjectRow { folder: string; label: string; detail: string; browse?: boolean }

/** One level, on demand only. Choosing a row still goes through the ordinary /cd checks. */
export function projectRows(current: string, folder?: string): ProjectRow[] {
  const home = scratchHome(current) ?? canonical(process.env.HOME || homePaths()[0]!);
  const protectedPaths = hiddenPaths();
  const allowed = (path: string) => safeName(path) && !protectedPaths.some(p => within(p, path));
  const rows: ProjectRow[] = [];
  if (!folder) {
    rows.push({ folder: home, label: "Browse folders", detail: "~", browse: true });
    if (!scratchHome(current)) {
      rows.push({ folder: current, label: "Browse here", detail: workspaceLabel(current), browse: true });
    }
    if (process.env.TACK_RECENTS !== "off") for (const path of history()) {
      try {
        if (path === current || !allowed(path) || canonical(path) !== path || !lstatSync(path).isDirectory()) continue;
        assertWorkspace(path);
        rows.push({ folder: path, label: workspaceLabel(path), detail: "Recent" });
      } catch { /* stale or inaccessible */ }
    }
    if (!scratchHome(current)) rows.push({ folder: "~", label: "Scratch", detail: "~/.tack/scratch" });
    return rows;
  }
  if (!allowed(folder) || canonical(folder) !== folder) throw new Error("Cannot browse that folder.");
  if (folder !== home) {
    assertWorkspace(folder);
    rows.push({ folder, label: "Open this folder", detail: "Fresh chat" });
  }
  const parent = dirname(folder);
  rows.push({ folder: folder === home || (!within(home, folder) && parent === "/") ? "" : parent,
    label: "..", detail: "Back", browse: true });
  const entries = readdirSync(folder, { withFileTypes: true }).filter(e => e.isDirectory() && !e.name.startsWith("."));
  for (const entry of entries.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) {
    const child = join(folder, entry.name);
    if (allowed(child)) rows.push({ folder: child, label: entry.name + "/", detail: "", browse: true });
  }
  return rows;
}
