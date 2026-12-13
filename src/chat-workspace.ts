import { lstatSync, mkdirSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { canonical, homePaths } from "./paths.ts";
import { assertWorkspace } from "./sandbox.ts";

const scratch = (home: string) => join(home, ".tack", "scratch");

export function scratchHome(path: string): string | undefined {
  return homePaths().find(home => home !== "/" && path === scratch(home));
}

/** The automatic workspace must never follow a link into another project. */
function checkScratch(path: string, create: boolean): void {
  assertWorkspace(path);
  for (const dir of [dirname(path), path]) {
    const entry = lstatSync(dir, { throwIfNoEntry: false });
    if (entry && !entry.isDirectory()) {
      throw new Error(`Tack needs a directory without symlinks at ${dir}. Use -w to choose a project.`);
    }
    if (!entry && create) {
      try { mkdirSync(dir, { mode: 0o700 }); }
      catch (e) {
        // Two terminals may start their first chat at once.
        if ((e as NodeJS.ErrnoException).code !== "EEXIST" || !lstatSync(dir).isDirectory()) throw e;
      }
    }
  }
}

/** Chat, run browsing and recovery agree on where home sessions live, even before the first run. */
export function defaultChatWorkspace(cwd = process.cwd()): string {
  const dir = canonical(cwd);
  if (dir === "/" || !homePaths().includes(dir)) return dir;
  const target = scratch(dir);
  checkScratch(target, false);
  return target;
}

export function prepareChatWorkspace(path: string): void {
  if (scratchHome(path)) checkScratch(path, true);
}

export function workspaceLabel(path: string, showHint = false): string {
  if (showHint && scratchHome(path)) return "~/.tack/scratch  ·  /cd <project>";
  const home = homePaths().find(h => path === h || path.startsWith(h + "/"));
  return home ? "~" + path.slice(home.length) : path;
}

/** Resolve the person's /cd locally. Never pass input through a shell or change the host process's cwd. */
export function chatDirectory(current: string, input: string): string {
  const path = input.replace(/^(['"])(.*)\1$/, "$2");
  if (!path || /[\x00-\x1f\x7f]/.test(path)) throw new Error("Use /cd <project folder>.");
  const fromHome = scratchHome(current);
  const home = fromHome ?? canonical(process.env.HOME || homePaths()[0]!);
  const requested = path === "~" || path.startsWith("~/")
    ? join(home, path.slice(1)) : resolve(fromHome ?? current, path);
  const target = defaultChatWorkspace(requested);
  if (scratchHome(target)) {
    checkScratch(target, false);
    return target;
  }
  assertWorkspace(target);
  if (!statSync(target, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error("Folder not found. Use /cd with an existing project directory.");
  }
  return target;
}
