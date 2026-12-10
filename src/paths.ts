import { existsSync, lstatSync, readlinkSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";

export function configDir(): string {
  return resolve(process.env.MH_CONFIG_DIR || join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "minimal-harness"));
}

// Resolve missing leaves and dangling symlinks as well as existing files.
export function canonical(path: string, depth = 0): string {
  path = resolve(path);
  if (existsSync(path)) return realpathSync(path);
  if (depth > 80) throw new Error("Too many path components or symbolic links");
  const st = lstatSync(path, { throwIfNoEntry: false });
  if (st?.isSymbolicLink()) return canonical(resolve(dirname(path), readlinkSync(path)), depth + 1);
  return join(canonical(dirname(path), depth + 1), basename(path));
}

export function within(parent: string, path: string): boolean {
  const rel = relative(parent, path);
  return rel === "" || (rel !== ".." && !rel.startsWith(".." + sep) && !rel.startsWith(sep));
}

export function homePaths(): string[] {
  return [...new Set([homedir(), process.env.HOME || homedir()].map(p => canonical(p)))];
}

export function privateDirs(): string[] {
  return [...new Set([configDir(), ...homePaths().map(home => join(home, ".config/minimal-harness"))].map(p => canonical(p)))];
}
