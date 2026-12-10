import { existsSync, lstatSync, readlinkSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";

const configHome = () => process.env.XDG_CONFIG_HOME || join(process.env.HOME || homedir(), ".config");

/** Tack's private state: credentials, keys and log receipts. Never readable from inside the sandbox. */
export function configDir(): string {
  return resolve(process.env.TACK_CONFIG_DIR || join(configHome(), "tack"));
}

/** Where Tack kept its state before the rename. Still protected, and emptied by migrateConfig. */
export const legacyConfigDir = () => resolve(join(configHome(), "minimal-harness"));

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
  const names = ["tack", "minimal-harness"];
  const roots = [configHome(), ...homePaths().map(home => join(home, ".config"))];
  return [...new Set([configDir(), ...roots.flatMap(root => names.map(name => join(root, name)))].map(p => canonical(p)))];
}
