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
import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { NetProxy, parseHostRule, type NetEvent } from "./net-proxy.ts";
import { configDir } from "./paths.ts";
import { readSecrets, SECRET_NAME_RE } from "./secrets.ts";
import { killGroup, runProcess } from "./proc.ts";
import { cacheEnv, proxyEnv, scratchDir, wrapCommand, type SandboxProxy, type SandboxSpec } from "./sandbox.ts";
import type { ToolDefinition } from "./types.ts";

/** Starts a per-process proxy for `allowed_hosts` (extensions or local MCP servers) and tears it down cleanly. */
export async function startScopedProxy(
  hosts: readonly string[],
  kind: SandboxSpec["kind"],
  onEvent: (e: NetEvent) => void,
): Promise<{ proxy: NetProxy; spec: SandboxProxy }> {
  const rules = hosts.map(parseHostRule);
  const proxy = new NetProxy(rules, onEvent);
  const endpoint = await proxy.start(kind === "bwrap");
  const bridge = [process.execPath, ...(import.meta.dir.startsWith("/$bunfs/") ? [] : [join(import.meta.dir, "index.ts")]), "net-bridge"];
  const spec: SandboxProxy = { ...endpoint, hosts: [...hosts], ...(endpoint.socket ? { bridge } : {}) };
  return { proxy, spec };
}

export interface ExtensionTool { name: string; description: string; input_schema: Record<string, unknown> }
export interface ExtensionCommand { name: string; description: string }

interface Manifest {
  name: string;
  version: string;
  /** argv to run. Entries starting with "./" are files in the extension's folder. */
  command: string[];
  network: boolean;
  /** Allow-listed outbound hosts enforced through NetProxy (mutually exclusive with network: true). */
  allowed_hosts?: string[];
  /** Keep one sandboxed process alive across calls, speaking JSON lines over stdin/stdout. */
  persistent?: boolean;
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
const RESERVED_TOOLS = new Set(["read", "edit", "search", "bash", "bash_outside_sandbox", "cut", "subrun"]);
const RESERVED_COMMANDS = new Set(["sandbox", "exit", "quit", "help", "model", "provider", "login", "cd", "clear", "compact", "effort", "reasoning"]);
const NAME_RE = /^[a-z][a-z0-9-]{0,39}$/;
const TOOL_RE = /^[a-z][a-z0-9_]{0,47}$/;
const MAX_FILES = 500;
const MAX_BYTES = 20 * 1024 * 1024;
const CALL_TIMEOUT_MS = 120_000;
const MAX_REPLY_BYTES = 4 << 20;
const MAX_STDERR_BYTES = 4096;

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
  if (m.persistent !== undefined && typeof m.persistent !== "boolean") throw new Error("persistent must be true or false");
  let allowedHosts: string[] = [];
  if (m.allowed_hosts !== undefined) {
    if (!Array.isArray(m.allowed_hosts) || !m.allowed_hosts.every((h) => typeof h === "string")) {
      throw new Error("allowed_hosts must be a list of host rules");
    }
    allowedHosts = m.allowed_hosts.map((h) => { parseHostRule(h); return h; });
  }
  if (m.network === true && allowedHosts.length > 0) {
    throw new Error("use network: true or allowed_hosts, not both");
  }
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
  return {
    name,
    version: typeof m.version === "string" ? m.version : "0.0.0",
    command: command as string[],
    network: m.network === true,
    ...(allowedHosts.length ? { allowed_hosts: allowedHosts } : {}),
    persistent: m.persistent === true,
    secrets,
    tools,
    commands,
  };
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
export function isolatedSpec(run: SandboxSpec, network: boolean, proxy?: SandboxProxy): SandboxSpec {
  return { ...run, mode: run.mode === "none" ? "workspace" : run.mode, network: proxy ? false : network, proxy };
}

/** A clean environment: no API keys, no Tack variables, nothing from the person's shell but PATH, HOME and locale; plus its own secrets. */
export function isolatedEnv(spec: SandboxSpec, extra: Record<string, string>): NodeJS.ProcessEnv {
  return {
    ...cacheEnv(spec),
    ...(spec.proxy ? proxyEnv(spec.proxy) : {}),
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

/** One long-lived sandboxed extension process speaking JSON lines over stdin/stdout. */
class PersistentWorker {
  private proc?: ChildProcess;
  private chain: Promise<void> = Promise.resolve();
  private nextId = 1;
  private buf = "";
  private stderr = "";
  private active?: { id: number; finish: (reply: ExtensionReply) => void };

  constructor(private readonly ext: Extension, private readonly spec: SandboxSpec) {}

  private meta(extra: { exit_code?: number | null; timed_out?: boolean } = {}): Record<string, unknown> {
    return {
      extension: this.ext.name, version: this.ext.version, sandbox: this.spec.mode,
      network: this.spec.network, exit_code: extra.exit_code ?? null, timed_out: extra.timed_out ?? false, persistent: true,
    };
  }

  private killCurrent(reason: string, extra: { exit_code?: number | null; timed_out?: boolean } = {}): void {
    const pid = this.proc?.pid;
    this.proc = undefined;
    this.buf = "";
    const pending = this.active;
    this.active = undefined;
    try { pending?.finish({ text: reason, isError: true, meta: this.meta(extra) }); } catch { /* already settled */ }
    if (pid) killGroup(pid);
  }

  private ensureProc(): Promise<void> {
    if (this.proc) return Promise.resolve();
    const argv = this.ext.command.map((a) => (a.startsWith("./") ? join(this.ext.dir, a.slice(2)) : a));
    const env = isolatedEnv(this.spec, { ...readSecrets(this.ext.secrets), TACK_EXTENSION_DIR: this.ext.dir });
    this.buf = "";
    this.stderr = "";
    return new Promise((resolve, reject) => {
      const wrapped = wrapCommand(this.spec, argv);
      const proc = spawn(wrapped[0]!, wrapped.slice(1), {
        cwd: this.spec.workspace, env, stdio: ["pipe", "pipe", "pipe"], detached: true,
      });
      let settled = false;
      this.proc = proc;
      proc.stdout!.setEncoding("utf8").on("data", (chunk: string) => this.onData(chunk));
      proc.stderr!.setEncoding("utf8").on("data", (chunk: string) => { this.stderr = (this.stderr + chunk).slice(-MAX_STDERR_BYTES); });
      proc.stdin!.on("error", () => { /* reported via exit/waiter */ });
      proc.on("error", (e) => {
        if (!settled) {
          settled = true;
          this.proc = undefined;
          reject(new Error(`extension ${this.ext.name} could not start: ${e.message}`));
        } else {
          this.killCurrent(`extension ${this.ext.name} failed: ${e.message}`);
        }
      });
      proc.on("exit", (code, signal) => {
        const detail = this.stderr.trim().slice(-2000);
        const msg = `extension ${this.ext.name} exited (${signal ?? code})${detail ? `:\n${detail}` : ""}`;
        if (!settled) {
          settled = true;
          this.proc = undefined;
          reject(new Error(msg));
        } else if (this.proc === proc) {
          this.killCurrent(msg, { exit_code: code });
        }
      });
      queueMicrotask(() => {
        if (!settled && this.proc === proc) {
          settled = true;
          resolve();
        }
      });
    });
  }

  private onData(chunk: string): void {
    this.buf += chunk;
    if (Buffer.byteLength(this.buf) > MAX_REPLY_BYTES) {
      this.killCurrent(`extension ${this.ext.name} reply exceeded ${MAX_REPLY_BYTES} bytes`);
      return;
    }
    let nl: number;
    while ((nl = this.buf.indexOf("\n")) >= 0) {
      const line = this.buf.slice(0, nl).trim();
      this.buf = this.buf.slice(nl + 1);
      if (!line || !this.active) continue;
      let parsed: Record<string, unknown> | null = null;
      try {
        const raw = JSON.parse(line);
        if (raw && typeof raw === "object" && !Array.isArray(raw)) parsed = raw as Record<string, unknown>;
      } catch {
        const detail = (this.stderr.trim() || line).slice(-2000);
        this.killCurrent(`extension ${this.ext.name} gave invalid JSON reply${detail ? `:\n${detail}` : ""}`);
        return;
      }
      if (!parsed) {
        this.killCurrent(`extension ${this.ext.name} gave non-object reply`);
        return;
      }
      if (parsed.id !== undefined && parsed.id !== this.active.id) continue;
      if (typeof parsed.text !== "string") {
        const detail = (this.stderr.trim() || line).slice(-2000);
        this.killCurrent(`extension ${this.ext.name} gave no valid reply${detail ? `:\n${detail}` : ""}`);
        return;
      }
      const pending = this.active;
      this.active = undefined;
      pending.finish({ text: parsed.text, isError: parsed.is_error === true, meta: this.meta() });
    }
  }

  private async sendOnce(request: Record<string, unknown>): Promise<ExtensionReply> {
    try {
      await this.ensureProc();
    } catch (e) {
      return { text: e instanceof Error ? e.message : String(e), isError: true, meta: this.meta() };
    }
    const id = this.nextId++;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (this.active?.id !== id) return;
        this.killCurrent(`extension ${this.ext.name} timed out after ${CALL_TIMEOUT_MS / 1000}s`, { timed_out: true });
      }, CALL_TIMEOUT_MS);
      this.active = {
        id,
        finish: (reply) => {
          clearTimeout(timer);
          resolve(reply);
        },
      };
      try {
        this.proc!.stdin!.write(JSON.stringify({ id, ...request }) + "\n");
      } catch (e) {
        this.killCurrent(`extension ${this.ext.name} stdin write failed: ${e instanceof Error ? e.message : String(e)}`);
      }
    });
  }

  call(request: Record<string, unknown>): Promise<ExtensionReply> {
    const run = this.chain.then(() => this.sendOnce(request));
    this.chain = run.then(() => {}, () => {});
    return run;
  }

  stop(): void {
    const proc = this.proc;
    try { proc?.stdin?.end(); } catch { /* ignore */ }
    this.killCurrent(`extension ${this.ext.name} stopped`);
  }
}

/** Runs extension calls, each in its own sandboxed process (or a persistent sandboxed worker when configured). */
export class ExtensionHost {
  private readonly byTool = new Map<string, Extension>();
  private readonly byCommand = new Map<string, Extension>();
  private readonly workers = new Map<string, PersistentWorker>();
  private readonly proxies = new Map<string, { proxy: NetProxy; spec: SandboxProxy }>();
  private exitHooked = false;
  private readonly onExit = () => this.stop();

  constructor(
    readonly extensions: Extension[],
    private readonly sandbox: SandboxSpec,
    private readonly onNetwork?: (extension: string, e: NetEvent) => void,
  ) {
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
    return isolatedSpec(this.sandbox, e.network, this.proxies.get(e.name)?.spec);
  }

  private async ensureSpec(e: Extension): Promise<SandboxSpec> {
    if (e.allowed_hosts?.length && !this.proxies.has(e.name)) {
      const started = await startScopedProxy(e.allowed_hosts, this.sandbox.kind, (ev) => this.onNetwork?.(e.name, ev));
      this.proxies.set(e.name, started);
    }
    return this.specFor(e);
  }

  callTool(name: string, args: Record<string, unknown>): Promise<ExtensionReply> {
    return this.call(this.byTool.get(name)!, { kind: "tool", name, arguments: args });
  }

  runCommand(name: string, args: string): Promise<ExtensionReply> {
    return this.call(this.byCommand.get(name)!, { kind: "command", name, args });
  }

  stop(): void {
    if (this.exitHooked) {
      process.off("exit", this.onExit);
      this.exitHooked = false;
    }
    for (const w of this.workers.values()) w.stop();
    this.workers.clear();
    for (const p of this.proxies.values()) p.proxy.stop();
    this.proxies.clear();
  }

  private async call(e: Extension, request: Record<string, unknown>): Promise<ExtensionReply> {
    const spec = await this.ensureSpec(e);
    if (e.persistent) {
      let worker = this.workers.get(e.name);
      if (!worker) {
        worker = new PersistentWorker(e, spec);
        this.workers.set(e.name, worker);
        if (!this.exitHooked) {
          process.once("exit", this.onExit);
          this.exitHooked = true;
        }
      }
      return worker.call(request);
    }
    const argv = e.command.map((a) => (a.startsWith("./") ? join(e.dir, a.slice(2)) : a));
    const env = isolatedEnv(spec, { ...readSecrets(e.secrets), TACK_EXTENSION_DIR: e.dir });
    const r = await runProcess(wrapCommand(spec, argv), {
      cwd: spec.workspace, env, input: JSON.stringify(request), timeoutMs: CALL_TIMEOUT_MS, maxCaptureBytes: MAX_REPLY_BYTES,
    });
    const meta = { extension: e.name, version: e.version, sandbox: spec.mode, network: spec.network, exit_code: r.exitCode, timed_out: r.timedOut, persistent: false };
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
