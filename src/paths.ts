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
  if (depth > 80) throw new Error("Too many path components or symbolic links");
  try {
    if (existsSync(path)) return realpathSync(path);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code !== "EPERM" && code !== "EACCES" && code !== "ENOENT") throw e;
  }
  let st;
  try {
    st = lstatSync(path, { throwIfNoEntry: false });
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code !== "EPERM" && code !== "EACCES") throw e;
  }
  if (st?.isSymbolicLink()) return canonical(resolve(dirname(path), readlinkSync(path)), depth + 1);
  const parent = dirname(path);
  if (parent === path) return path;
  return join(canonical(parent, depth + 1), basename(path));
}

export function within(parent: string, path: string): boolean {
  const rel = relative(parent, path);
  return rel === "" || (rel !== ".." && !rel.startsWith(".." + sep) && !rel.startsWith(sep));
}

export function homePaths(): string[] {
  return [...new Set([homedir(), process.env.HOME || homedir()].map(p => canonical(p)))];
}

/**
 * Where credentials usually live in a home folder. Hidden from the model's commands, file tools,
 * extensions and MCP servers, like Tack's own config. Give an extension or server what it needs as a
 * named secret instead.
 */
const CREDENTIAL_PATHS = [
  ".ssh", ".gnupg", ".aws", ".azure", ".kube", ".docker", ".oci", ".netrc", ".git-credentials", ".npmrc", ".pypirc",
  ".yarnrc.yml", ".gem/credentials", ".cargo/credentials", ".cargo/credentials.toml", ".terraform.d/credentials.tfrc.json",
  ".config/gh", ".config/gcloud", ".config/git/credentials", ".config/hub", ".config/op", ".config/doctl",
  ".config/heroku", ".config/netlify", ".config/vercel", ".config/fly", ".fly", ".wrangler", ".config/.wrangler",
  ".claude", ".claude.json", ".codex", ".gemini", ".config/claude", ".config/codex",
  ".password-store", ".local/share/keyrings", ".mozilla", ".config/google-chrome", ".config/chromium",
  ".config/BraveSoftware", ".bash_history", ".zsh_history", ".python_history", ".node_repl_history", ".psql_history",
  "Library/Keychains", "Library/Cookies", "Library/Application Support/Google/Chrome",
  "Library/Application Support/Firefox", "Library/Application Support/BraveSoftware", "Library/Application Support/Arc",
  "Library/Application Support/com.apple.TCC", "Library/Messages", "Library/Mail",
];

export function credentialPaths(): string[] {
  const paths = homePaths().flatMap(home => CREDENTIAL_PATHS.map(rel => join(home, rel)));
  for (const dir of [process.env.CLAUDE_CONFIG_DIR, process.env.CODEX_HOME]) if (dir) paths.push(dir);
  return [...new Set(paths.map(p => canonical(p)))];
}

/** Everything the model must not read: Tack's private config and credential locations. */
export function hiddenPaths(): string[] {
  return [...new Set([...privateDirs(), ...credentialPaths()])];
}

export function privateDirs(): string[] {
  const names = ["tack", "minimal-harness"];
  const roots = [configHome(), ...homePaths().map(home => join(home, ".config"))];
  return [...new Set([configDir(), ...roots.flatMap(root => names.map(name => join(root, name)))].map(p => canonical(p)))];
}
