/**
 * Named secrets for extensions and MCP servers. Each is one file in ~/.config/tack/secrets (mode 600),
 * which every sandbox hides. A secret goes only to the extension or server that names it, through its
 * environment, and its value is scrubbed from the log.
 */
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { configDir } from "./paths.ts";
import { addSecretValues } from "./redact.ts";

export const SECRET_NAME_RE = /^[A-Z][A-Z0-9_]{0,63}$/;
export const secretsDir = (): string => join(configDir(), "secrets");

function checkName(name: string): void {
  if (!SECRET_NAME_RE.test(name)) throw new Error(`secret names are capitals, digits and _ (like GITHUB_TOKEN): ${name}`);
}

export function setSecret(name: string, value: string): void {
  checkName(name);
  const v = value.replace(/\r?\n$/, "");
  if (!v) throw new Error("the secret is empty");
  mkdirSync(secretsDir(), { recursive: true, mode: 0o700 });
  chmodSync(secretsDir(), 0o700);
  const file = join(secretsDir(), name);
  writeFileSync(file, v, { mode: 0o600 });
  chmodSync(file, 0o600);
}

export function listSecrets(): string[] {
  return existsSync(secretsDir()) ? readdirSync(secretsDir()).filter((n) => SECRET_NAME_RE.test(n)).sort() : [];
}

export function removeSecret(name: string): boolean {
  checkName(name);
  const file = join(secretsDir(), name);
  if (!existsSync(file)) return false;
  rmSync(file);
  return true;
}

/**
 * Reads the named secrets for one extension or server and registers their values for log scrubbing.
 * Throws naming the first one that isn't set.
 */
export function readSecrets(names: readonly string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of names) {
    checkName(name);
    const file = join(secretsDir(), name);
    if (!existsSync(file)) throw new Error(`secret ${name} is not set (tack secret set ${name})`);
    out[name] = readFileSync(file, "utf8");
  }
  addSecretValues(Object.values(out));
  return out;
}

/** `tack secret set NAME` (value on stdin), `tack secret list`, `tack secret rm NAME`. */
export async function secretCli(args: string[]): Promise<number> {
  const [op, name] = args;
  if (op === "set" && name && args.length === 2) {
    setSecret(name, await Bun.stdin.text());
    process.stdout.write(`saved ${name} in ${secretsDir()}\n`);
    return 0;
  }
  if (op === "list" && args.length === 1) {
    process.stdout.write(listSecrets().map((n) => n + "\n").join("") || "no secrets\n");
    return 0;
  }
  if (op === "rm" && name && args.length === 2) {
    process.stdout.write(removeSecret(name) ? `removed ${name}\n` : `${name} was not set\n`);
    return 0;
  }
  process.stderr.write("usage: tack secret set NAME (value on stdin) | tack secret list | tack secret rm NAME\n");
  return 2;
}
