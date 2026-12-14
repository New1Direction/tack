/**
 * Extensions: tools the model can call and commands the person can type in chat, provided by
 * separate programs the person installs in ~/.config/tack/extensions.
 *
 * Trust rules:
 * - Extensions load only from the config directory, never from the workspace, and the model can't
 *   write there (the config directory is hidden from the sandbox).
 * - Each extension is copied into the run folder at start (read-only to the model and to every
 *   extension) and runs from that copy, so what ran is what the log's hash says.
 * - Every call runs as its own process inside the OS sandbox, even when the run itself has
 *   `--sandbox none`: the logs and receipts are read-only or hidden, ~/.config/tack is hidden,
 *   the workspace has the same access as the model's commands, and the network is off unless the
 *   extension's manifest asks for it. An extension never gets API keys or Tack's own variables.
 * - The protocol is one JSON request on stdin and one JSON reply on stdout. It has no way to change
 *   the sandbox, write the log or the transcript.
 */
import { createHash } from "node:crypto";
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { configDir } from "./paths.ts";
import { readSecrets, SECRET_NAME_RE } from "./secrets.ts";
import { runProcess } from "./proc.ts";
import { cacheEnv, scratchDir, wrapCommand, type SandboxSpec } from "./sandbox.ts";
import type { ToolDefinition } from "./types.ts";

export interface ExtensionTool { name: string; description: string; input_schema: Record<string, unknown> }
export interface ExtensionCommand { name: string; description: string }

interface Manifest {
  name: string;
  version: string;
  /** argv to run. Entries starting with "./" are files in the extension's folder. */
  command: string[];
  network: boolean;
  /** Names of secrets (tack secret set NAME) given to this extension, and only to it, through its environment. */
  secrets: string[];
  tools: ExtensionTool[];
  commands: ExtensionCommand[];
}

export interface Extension extends Manifest {
  /** The read-only copy in the run folder that the extension runs from. */
  dir: string;
  sha256: string;
}

export interface ExtensionsResult {
  extensions: Extension[];
  skipped: Array<{ path: string; reason: string }>;
}

/** Names the model or the person already use; an extension can't take them. */
const RESERVED_TOOLS = new Set(["read", "edit", "search", "bash", "bash_outside_sandbox", "cut"]);
const RESERVED_COMMANDS = new Set(["sandbox", "exit", "quit", "help", "model", "provider", "login", "cd", "clear", "compact", "effort", "reasoning"]);
const NAME_RE = /^[a-z][a-z0-9-]{0,39}$/;
const TOOL_RE = /^[a-z][a-z0-9_]{0,47}$/;
const MAX_FILES = 500;
const MAX_BYTES = 20 * 1024 * 1024;
const CALL_TIMEOUT_MS = 120_000;
const MAX_REPLY_BYTES = 4 << 20;

export const extensionsDir = () => join(configDir(), "extensions");

function str(v: unknown, what: string): string {
  if (typeof v !== "string" || !v.trim()) throw new Error(`${what} must be a non-empty string`);
  return v;
}

/** Validates extension.json. Throws with the first problem found. */
export function parseManifest(raw: unknown): Manifest {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("extension.json must be an object");
  const m = raw as Record<string, unknown>;
  const name = str(m.name, "name");
  if (!NAME_RE.test(name)) throw new Error("name must be lowercase letters, digits and dashes");
  const command = m.command;
  if (!Array.isArray(command) || !command.length || !command.every((c) => typeof c === "string" && c)) throw new Error("command must be a non-empty list of strings");
  if (m.network !== undefined && typeof m.network !== "boolean") throw new Error("network must be true or false");
  const secrets = parseSecretNames(m.secrets);
  const tools = (Array.isArray(m.tools) ? m.tools : []).map((t, i) => {
    const o = (t ?? {}) as Record<string, unknown>;
    const tn = str(o.name, `tools[${i}].name`);
    if (!TOOL_RE.test(tn) || RESERVED_TOOLS.has(tn)) throw new Error(`tool name ${tn} is invalid or taken`);
    const schema = o.input_schema ?? { type: "object", properties: {} };
    if (!schema || typeof schema !== "object" || (schema as Record<string, unknown>).type !== "object") throw new Error(`tools[${i}].input_schema must be an object schema`);
    return { name: tn, description: str(o.description, `tools[${i}].description`), input_schema: schema as Record<string, unknown> };
  });
  const commands = (Array.isArray(m.commands) ? m.commands : []).map((c, i) => {
    const o = (c ?? {}) as Record<string, unknown>;
    const cn = str(o.name, `commands[${i}].name`);
    if (!NAME_RE.test(cn) || RESERVED_COMMANDS.has(cn)) throw new Error(`command name ${cn} is invalid or taken`);
    return { name: cn, description: str(o.description, `commands[${i}].description`) };
  });
  if (!tools.length && !commands.length) throw new Error("an extension needs at least one tool or command");
  return { name, version: typeof m.version === "string" ? m.version : "0.0.0", command: command as string[], network: m.network === true, secrets, tools, commands };
}

/** Validates a list of secret names from a manifest or the MCP config. */
export function parseSecretNames(v: unknown): string[] {
  if (v === undefined) return [];
  if (!Array.isArray(v) || !v.every((n) => typeof n === "string" && SECRET_NAME_RE.test(n))) {
    throw new Error("secrets must be a list of names like GITHUB_TOKEN");
  }
  return [...new Set(v as string[])];
}

/**
 * The sandbox every extension and MCP server runs in: the run's sandbox, switched on even under
 * --sandbox none, with its own network setting. Logs and receipts are read-only or hidden and the
 * config directory (secrets, receipts, keys) is hidden, as for the model's commands.
 */
export function isolatedSpec(run: SandboxSpec, network: boolean): SandboxSpec {
  return { ...run, mode: run.mode === "none" ? "workspace" : run.mode, network, proxy: undefined };
}

/** A clean environment: no API keys, no Tack variables, nothing from the person's shell but PATH, HOME and locale; plus its own secrets. */
export function isolatedEnv(spec: SandboxSpec, extra: Record<string, string>): NodeJS.ProcessEnv {
  return {
    ...cacheEnv(spec),
    PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME, LANG: process.env.LANG ?? "C.UTF-8",
    TMPDIR: scratchDir(spec), TACK_WORKSPACE: spec.workspace, ...extra,
  };
}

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

/** Copies every valid extension into `dest` (in the run folder). Tool and command names must be unique across extensions. */
/** The digest of an extension's files: each relative path and its bytes, in order. */
function hashExtension(dir: string, files: readonly string[]): string {
  const hash = createHash("sha256");
  for (const f of files) hash.update(f).update("\0").update(readFileSync(join(dir, f))).update("\0");
  return hash.digest("hex");
}

/**
 * For recovery: the extensions a run used, from the read-only copies in its run folder, never from the live
 * config, so an extension changed or removed since the crash can't run in its place. Throws when a copy is
 * missing, its files no longer match the digest the run recorded, or a secret it names is no longer set.
 */
export function reloadExtensions(runExtensions: string, recorded: readonly { name: string; sha256: string }[]): Extension[] {
  return recorded.map(({ name, sha256 }) => {
    const dir = join(runExtensions, name);
    if (!existsSync(join(dir, "extension.json"))) throw new Error(`extension ${name}: its copy in the run folder is missing`);
    const manifest = parseManifest(JSON.parse(readFileSync(join(dir, "extension.json"), "utf8")));
    if (manifest.name !== name) throw new Error(`extension ${name}: the copy in the run folder is named ${manifest.name}`);
    const now = hashExtension(dir, listFiles(dir));
    if (now !== sha256) throw new Error(`extension ${name}: its files changed since the run started`);
    readSecrets(manifest.secrets);
    return { ...manifest, dir, sha256 };
  });
}

export function installExtensions(dest: string, source = extensionsDir()): ExtensionsResult {
  const out: ExtensionsResult = { extensions: [], skipped: [] };
  if (!existsSync(source)) return out;
  const tools = new Set<string>(), commands = new Set<string>();
  for (const entry of readdirSync(source).sort()) {
    const dir = join(source, entry);
    try {
      if (lstatSync(dir).isSymbolicLink()) throw new Error("the extension folder is a symbolic link");
      if (!lstatSync(dir).isDirectory()) continue;
      const manifest = parseManifest(JSON.parse(readFileSync(join(dir, "extension.json"), "utf8")));
      readSecrets(manifest.secrets); // every named secret must be set
      for (const t of manifest.tools) if (tools.has(t.name)) throw new Error(`tool ${t.name} is already provided by another extension`);
      for (const c of manifest.commands) if (commands.has(c.name)) throw new Error(`command /${c.name} is already provided by another extension`);
      const files = listFiles(dir);
      if (files.reduce((n, f) => n + statSync(join(dir, f)).size, 0) > MAX_BYTES) throw new Error(`larger than ${MAX_BYTES} bytes`);
      const target = join(dest, manifest.name);
      if (existsSync(target)) throw new Error(`another extension is already named ${manifest.name}`);
      for (const f of files) {
        mkdirSync(join(target, f, ".."), { recursive: true, mode: 0o700 });
        cpSync(join(dir, f), join(target, f));
        // Read-only, keeping the execute bit for scripts.
        chmodSync(join(target, f), statSync(join(dir, f)).mode & 0o111 ? 0o555 : 0o444);
      }
      manifest.tools.forEach((t) => tools.add(t.name));
      manifest.commands.forEach((c) => commands.add(c.name));
      out.extensions.push({ ...manifest, dir: target, sha256: hashExtension(target, files) });
    } catch (e) {
      out.skipped.push({ path: entry, reason: e instanceof Error ? e.message : String(e) });
    }
  }
  return out;
}

export interface ExtensionReply { text: string; isError: boolean; meta: Record<string, unknown> }

/** Runs extension calls, each in its own sandboxed process. */
export class ExtensionHost {
  private readonly byTool = new Map<string, Extension>();
  private readonly byCommand = new Map<string, Extension>();

  constructor(readonly extensions: Extension[], private readonly sandbox: SandboxSpec) {
    for (const e of extensions) {
      for (const t of e.tools) this.byTool.set(t.name, e);
      for (const c of e.commands) this.byCommand.set(c.name, e);
    }
  }

  get definitions(): ToolDefinition[] {
    return this.extensions.flatMap((e) => e.tools.map((t) => ({ ...t, description: `${t.description} (extension ${e.name})` }) as ToolDefinition));
  }

  hasTool(name: string): boolean { return this.byTool.has(name); }
  hasCommand(name: string): boolean { return this.byCommand.has(name); }
  get commandList(): Array<ExtensionCommand & { extension: string }> {
    return this.extensions.flatMap((e) => e.commands.map((c) => ({ ...c, extension: e.name })));
  }

  /** The sandbox an extension always runs in. */
  specFor(e: Extension): SandboxSpec {
    return isolatedSpec(this.sandbox, e.network);
  }

  callTool(name: string, args: Record<string, unknown>): Promise<ExtensionReply> {
    return this.call(this.byTool.get(name)!, { kind: "tool", name, arguments: args });
  }

  runCommand(name: string, args: string): Promise<ExtensionReply> {
    return this.call(this.byCommand.get(name)!, { kind: "command", name, args });
  }

  private async call(e: Extension, request: Record<string, unknown>): Promise<ExtensionReply> {
    const spec = this.specFor(e);
    const argv = e.command.map((a) => (a.startsWith("./") ? join(e.dir, a.slice(2)) : a));
    const env = isolatedEnv(spec, { ...readSecrets(e.secrets), TACK_EXTENSION_DIR: e.dir });
    const r = await runProcess(wrapCommand(spec, argv), {
      cwd: spec.workspace, env, input: JSON.stringify(request), timeoutMs: CALL_TIMEOUT_MS, maxCaptureBytes: MAX_REPLY_BYTES,
    });
    const meta = { extension: e.name, version: e.version, sandbox: spec.mode, network: spec.network, exit_code: r.exitCode, timed_out: r.timedOut };
    if (r.spawnError) return { text: `extension ${e.name} could not start: ${r.spawnError}`, isError: true, meta };
    if (r.timedOut) return { text: `extension ${e.name} timed out after ${CALL_TIMEOUT_MS / 1000}s`, isError: true, meta };
    let reply: Record<string, unknown> | null = null;
    try {
      const last = r.stdout.trim().split("\n").at(-1) ?? "";
      const parsed = JSON.parse(last);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) reply = parsed;
    } catch { /* reported below */ }
    if (!reply || typeof reply.text !== "string") {
      const detail = (r.stderr.trim() || r.stdout.trim()).slice(-2000);
      return { text: `extension ${e.name} gave no valid reply (exit ${r.exitCode})${detail ? `:\n${detail}` : ""}`, isError: true, meta };
    }
    return { text: reply.text, isError: reply.is_error === true || r.exitCode !== 0, meta };
  }
}
