import type { ExtensionHost } from "./extensions.ts";
import { filterEnv } from "./env-filter.ts";
import { CATALOG, OPENAI_COMPATIBLE_KEY_ENV } from "./providers/catalog.ts";
import { loadCustomProviders } from "./providers/custom.ts";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { ExecutionLog } from "./log.ts";
import { canonical } from "./paths.ts";
import { cutCommand, cutQueuePath } from "./cut.ts";
import { killGroup, runProcess } from "./proc.ts";
import { cacheEnv, checkPath, proxyEnv, scratchDir, wrapBash, wrapCommand, type SandboxSpec } from "./sandbox.ts";
import type { ToolCall, ToolDefinition, ToolResult } from "./types.ts";
import { sha256 } from "./durable.ts";
import { CRASH_ENV } from "./crash.ts";
import { FileTools, planEdit, readTarget } from "./file-tools.ts";

export { FileTools, planEdit, readTarget };

/** A file's state as a hash: sha256 of its text, or "absent" / "directory". */
export const targetHash = (t: ReturnType<typeof readTarget>): string =>
  typeof t === "string" ? sha256(t) : "absent" in t ? "absent" : "directory";

/** Provider credentials Tack itself reads; none of them reaches the model's commands. */
const SECRET_ENV = [...new Set([
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "OPENAI_API_KEY",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "ABLIT_KEY",
  OPENAI_COMPATIBLE_KEY_ENV,
  ...Object.values(CATALOG).map((p) => p.keyEnv),
])];

/** A tool's outcome before it is logged. */
export interface RawResult { output: string; isError: boolean; extra: Record<string, unknown>; durationMs: number }

/** The bash start barrier (see runProcess): `release` records that the command may start. */
export interface StartGate { release: (pid: number) => void }

export interface ToolRuntimeOptions {
  onOutput?: (chunk: string) => void;
  workspace: string;
  cutEnabled?: boolean;
  log: ExecutionLog;
  sandbox: SandboxSpec;
  bashTimeoutMs: number;
  /** Max chars of one tool result kept in the transcript. The log keeps more. */
  maxResultChars: number;
  /** Max bytes per output stream kept in the log. */
  maxCaptureBytes: number;
  /**
   * Decides a request to run one command outside the sandbox. Without one, nobody is
   * there to say yes, so every request is denied.
   */
  approveEscape?: (request: EscapeRequest) => Promise<EscapeDecision>;
  /**
   * False removes bash, search and bash_outside_sandbox, leaving read and edit (plus a
   * cut tool when cutting is on). Used to make the model read evidence it could
   * otherwise filter with a shell. Default true.
   */
  shell?: boolean;
  /** Tools from extensions, each call run by the host in the extension's own sandbox. */
  extensions?: ExtensionHost;
  /** More variables to keep out of the model's commands: the secrets named by extensions and MCP servers. */
  hiddenEnv?: string[];
  /** Credential-looking variables to pass to the model's commands anyway (`--keep-env`). Never provider keys. */
  keepEnv?: string[];
  /** Restrict tool definitions and execution to read-only inspection (read, search, cut). */
  readOnly?: boolean;
  /** Offer the read-only, budget-sliced `subrun` delegation tool. */
  subruns?: boolean;
  /** Handler executing a child read-only subrun. */
  onSubrun?: (req: { task: string; maxTurns?: number; maxCostUsd?: number }) => Promise<{ output: string; isError: boolean; extra: Record<string, unknown> }>;
}

/** kind "mcp" is a call to an MCP server whose policy is ask; the default is one command outside the sandbox. */
export interface EscapeRequest { command: string; reason: string; cwd: string; kind?: "escape" | "mcp" }
/** Who decided: the person at the terminal, the --approve-unsandboxed start flag, or nobody (unattended). */
export interface EscapeDecision { approved: boolean; by: "user" | "flag" | "unattended" }

const cli = import.meta.dir.startsWith("/$bunfs/") ? [process.execPath] : [process.execPath, join(import.meta.dir, "index.ts")];
/** How to run Tack itself, from source or from the compiled binary. */
export const TACK_CLI: readonly string[] = cli;
const shellQuote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";

const ESCAPE_TOOL: ToolDefinition = {
  name: "bash_outside_sandbox",
  description:
    "Run ONE command outside the OS sandbox, with full file system and network access. Use it only for something necessary that the sandbox blocks, such as writing outside the workspace or reaching the network. " +
    "Each call asks the person to approve this exact command and reason; in an unattended run the answer is no unless the run was started with --approve-unsandboxed. " +
    "A denial returns an error and the sandbox stays on. Approval covers this one command only; nothing can turn the sandbox off. Otherwise it behaves like bash.",
  input_schema: {
    type: "object",
    properties: {
      command: { type: "string", description: "Shell command, shown to the person exactly as given." },
      reason: { type: "string", description: "Why this must run outside the sandbox, in one or two sentences for the person deciding." },
      cwd: { type: "string", description: "Working directory. Default: workspace root." },
      timeout_ms: { type: "integer", description: "Timeout in ms. Default as for bash, max 1800000." },
    },
    required: ["command", "reason"],
  },
};

const CUT_TOOL: ToolDefinition = {
  name: "cut",
  description:
    "Shorten blocks of your own context. {\"list\": true} lists completed tool blocks with their size, log sequence and estimated tokens after each block. " +
    "{\"blocks\": [\"r12\", \"c12\"]} replaces those blocks: rN is a tool result, cN the long arguments of a call. A cut block becomes a one-line pointer; its full output stays in the execution log, which you can read back with the read tool.",
  input_schema: {
    type: "object",
    properties: {
      list: { type: "boolean", description: "List the blocks instead of cutting." },
      blocks: { type: "array", items: { type: "string" }, description: "Block IDs to cut, e.g. [\"r12\", \"c12\"]." },
    },
  },
};

const SUBRUN_TOOL: ToolDefinition = {
  name: "subrun",
  description:
    "Run a read-only, budget-sliced child Tack run (read, search, cut only; no edits, shell, MCP, extensions, or network) " +
    "to investigate noisy logs or many files without inflating the parent prompt cache. Returns only the child's final summary.",
  input_schema: {
    type: "object",
    properties: {
      task: { type: "string", description: "Self-contained investigation question for the child run." },
      max_turns: { type: "integer", description: "Max turns for the child run (default 8, max 20)." },
      max_cost_usd: { type: "number", description: "USD budget cap for the child run (default 0.25)." },
    },
    required: ["task"],
  },
};

function networkNote(sandbox: SandboxSpec): string {
  if (sandbox.network) return "Network is enabled.";
  if (!sandbox.proxy) return "Network is disabled.";
  return `Network reaches only these hosts, through the proxy set in HTTPS_PROXY and HTTP_PROXY: ${sandbox.proxy.hosts.join(", ")}. Tools that ignore those variables have no network; anything else is refused with 403.`;
}

export function buildToolDefinitions(opts: ToolRuntimeOptions): ToolDefinition[] {
  const { sandbox } = opts;
  const writeScope = sandbox.mode === "none" ? "OS sandbox disabled." : "Writes are limited to workspace files and run scratch.";
  const bashSandbox = sandbox.mode === "none" ? writeScope : `${writeScope} Git metadata, tool installations and the log are read-only. Private Tack state and credential files are hidden. ${networkNote(sandbox)}`;

  const tools: ToolDefinition[] = [
    {
      name: "read",
      description:
        "Read a text file. Returns numbered lines (`N| text`) and a header with the total line count; page with offset and limit. Lines longer than 2000 characters are cut. A directory path returns its entries. Binary files are refused; to look at an image, write <image path=\"...\" /> in your reply.",
      input_schema: {
        type: "object",
        properties: {
          path: { type: "string", description: "File or directory path, absolute or relative to the workspace." },
          offset: { type: "integer", description: "First line to return, 1-based. Default 1." },
          column: { type: "integer", description: "For execution.log.jsonl, read one full entry with offset=seq and limit=1. Start at column 1 or the previous page's next_column." },
          limit: { type: "integer", description: "Max lines to return. Default 400, max 2000." },
        },
        required: ["path"],
      },
    },
    {
      name: "edit",
      description:
        `Create, overwrite or patch a file. With missing or empty old_text, new_text becomes the whole file (parent directories are created). With old_text, that exact text is replaced by new_text; it must occur exactly once unless replace_all is true. ${writeScope} ` +
        "Full tool arguments and results are available in the execution log.",
      input_schema: {
        type: "object",
        properties: {
          path: { type: "string", description: "Target file path, absolute or relative to the workspace." },
          old_text: { type: "string", description: "Exact text to replace. Omit or pass an empty string to write the whole file." },
          new_text: { type: "string", description: "Replacement text, or the full file contents when old_text is omitted." },
          replace_all: { type: "boolean", description: "Replace every occurrence of old_text. Default false." },
        },
        required: ["path", "new_text"],
      },
    },
    {
      name: "search",
      description:
        "Search files. mode=grep (default): regex search of file contents, returns `path:line:text` (ripgrep syntax when available, else grep -E). mode=glob: list files matching a glob such as `src/**/*.ts`. Paths are relative to the search root. Skips .git, .harness, node_modules and gitignored files.",
      input_schema: {
        type: "object",
        properties: {
          pattern: { type: "string", description: "Regex (grep mode) or glob (glob mode)." },
          mode: { type: "string", enum: ["grep", "glob"], description: "Default grep." },
          path: { type: "string", description: "Directory to search. Default: workspace root." },
          glob: { type: "string", description: "grep mode only: limit to files matching this glob, e.g. '*.ts'." },
          case_insensitive: { type: "boolean", description: "grep mode only. Default false." },
          max_results: { type: "integer", description: "Max lines returned. Default 200, max 2000." },
        },
        required: ["pattern"],
      },
    },
    {
      name: "bash",
      description:
        `Run a command with \`bash --noprofile --norc -c\`. Returns exit code, stdout and stderr. Stdin is closed. The command runs in its own process group; after timeout_ms the whole group is killed and the result says TIMEOUT, so its effects are unknown until checked. Background processes started with & keep running between calls; all are killed when the run ends. Long output is cut in the middle in the transcript; the log entry named in the result has up to ${Math.round(opts.maxCaptureBytes / 1024 / 1024)} MB per stream. Provider API keys are removed from the environment. ${bashSandbox}`,
      input_schema: {
        type: "object",
        properties: {
          command: { type: "string", description: "Shell command." },
          cwd: { type: "string", description: "Working directory. Default: workspace root." },
          timeout_ms: { type: "integer", description: `Timeout in ms. Default ${opts.bashTimeoutMs}, max 1800000.` },
        },
        required: ["command"],
      },
    },
  ];
  if (opts.readOnly) {
    const readOnlyTools = tools.filter(t => t.name === "read" || t.name === "search");
    return opts.cutEnabled === false ? readOnlyTools : [...readOnlyTools, CUT_TOOL];
  }
  if (opts.shell === false) {
    const fileTools = tools.filter(t => t.name === "read" || t.name === "edit");
    const withCut = opts.cutEnabled === false ? fileTools : [...fileTools, CUT_TOOL];
    return opts.subruns ? [...withCut, SUBRUN_TOOL] : withCut;
  }
  const withEscape = opts.sandbox.mode === "none" ? tools : [...tools, ESCAPE_TOOL];
  return opts.subruns ? [...withEscape, SUBRUN_TOOL] : withEscape;
}

const FILE_TOOL_TIMEOUT_MS = 65_000;
const MAX_WORKER_LINE_BYTES = 32 << 20;
const MAX_WORKER_STDERR = 4096;

class FileWorker {
  private proc?: ChildProcess;
  private nextId = 1;
  private readonly pending = new Map<number, { resolve: (out: string) => void; reject: (err: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  private buf = "";
  private scanFrom = 0;
  private stderr = "";
  private readonly onExit = () => this.stop();

  constructor(
    private readonly getSpec: () => SandboxSpec,
    private readonly cwd: string,
    private readonly env: NodeJS.ProcessEnv,
    private readonly pageLimit: number,
  ) {}

  get pid(): number | undefined {
    return this.proc && this.proc.exitCode === null && !this.proc.killed ? this.proc.pid : undefined;
  }

  private ensureStarted(): ChildProcess {
    if (this.proc && this.proc.exitCode === null && !this.proc.killed) return this.proc;
    const argv = wrapCommand(this.getSpec(), [...cli, "__file-worker", String(this.pageLimit)]);
    const proc = spawn(argv[0]!, argv.slice(1), {
      cwd: this.cwd,
      env: this.env,
      stdio: ["pipe", "pipe", "pipe"],
      detached: true,
    });
    proc.unref();
    (proc.stdin as { unref?: () => void } | null)?.unref?.();
    (proc.stdout as { unref?: () => void } | null)?.unref?.();
    (proc.stderr as { unref?: () => void } | null)?.unref?.();
    process.once("exit", this.onExit);
    proc.stdin!.on("error", () => {});
    proc.stderr!.setEncoding("utf8").on("data", (d: string) => {
      if (this.proc !== proc) return;
      this.stderr = (this.stderr + d).slice(-MAX_WORKER_STDERR);
    });
    proc.stdout!.setEncoding("utf8").on("data", (chunk: string) => {
      if (this.proc !== proc) return;
      this.onData(chunk);
    });
    proc.on("error", (e) => {
      if (this.proc !== proc) return;
      this.failAll(e);
    });
    proc.on("exit", (code, sig) => {
      if (this.proc !== proc) return;
      this.failAll(new Error(this.stderr.trim() || `File tool failed (${sig ?? code})`));
    });
    this.buf = "";
    this.scanFrom = 0;
    this.stderr = "";
    this.proc = proc;
    return proc;
  }

  private onData(chunk: string): void {
    this.buf += chunk;
    let nl: number;
    while ((nl = this.buf.indexOf("\n", this.scanFrom)) >= 0) {
      const line = this.buf.slice(0, nl);
      this.buf = this.buf.slice(nl + 1);
      this.scanFrom = 0;
      if (!line) continue;
      let msg: { id?: number; ok?: boolean; output?: string; error?: string };
      try {
        msg = JSON.parse(line) as { id?: number; ok?: boolean; output?: string; error?: string };
      } catch {
        this.failAll(new Error("Invalid response from file tool worker"));
        return;
      }
      if (typeof msg.id !== "number") continue;
      const entry = this.pending.get(msg.id);
      if (!entry) continue;
      this.pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.ok) entry.resolve(msg.output ?? "");
      else entry.reject(new Error(msg.error || "File tool failed"));
    }
    this.scanFrom = this.buf.length;
    if (Buffer.byteLength(this.buf) > MAX_WORKER_LINE_BYTES) {
      this.failAll(new Error("File tool output exceeded 32 MiB limit"));
      return;
    }
    if (this.pending.size === 0 && this.proc) {
      this.proc.stdout?.pause();
      (this.proc.stdout as { unref?: () => void } | null)?.unref?.();
    }
  }

  call(name: string, args: Record<string, unknown>, pageLimit: number): Promise<string> {
    const proc = this.ensureStarted();
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.failAll(new Error("File tool timed out"));
      }, FILE_TOOL_TIMEOUT_MS);
      this.pending.set(id, { resolve, reject, timer });
      try {
        (proc.stdout as { ref?: () => void } | null)?.ref?.();
        proc.stdout?.resume();
        if (!proc.stdin || proc.stdin.destroyed) throw new Error("File tool worker stdin closed");
        proc.stdin.write(JSON.stringify({ id, name, arguments: args, pageLimit }) + "\n");
      } catch (e) {
        this.failAll(e instanceof Error ? e : new Error(String(e)));
      }
    });
  }

  private failAll(err: Error): void {
    const proc = this.proc;
    this.proc = undefined;
    process.off("exit", this.onExit);
    this.buf = "";
    this.scanFrom = 0;
    this.stderr = "";
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(err);
    }
    this.pending.clear();
    if (proc) {
      try { proc.stdin?.end(); } catch { /* ignore */ }
      if (proc.pid) killGroup(proc.pid);
    }
  }

  stop(): void {
    this.failAll(new Error("File tool worker stopped"));
  }
}

export class ToolRuntime extends FileTools {
  readonly definitions: ToolDefinition[];
  private readonly groups = new Set<number>();
  private readonly env: NodeJS.ProcessEnv;
  /** Names of the variables kept out of the model's commands, for the log. */
  readonly removedEnv: string[];
  /** The sandbox in force now. Only the person can change it, through setSandbox. */
  private sandbox: SandboxSpec;
  private readonly fileWorker: FileWorker;

  constructor(private readonly opts: ToolRuntimeOptions) {
    super(resolve(opts.workspace), opts.maxResultChars);
    this.sandbox = opts.sandbox;
    this.definitions = [...buildToolDefinitions(opts), ...(opts.readOnly ? [] : (opts.extensions?.definitions ?? []))];
    const customKeys = Object.values(loadCustomProviders()).map((p) => p.keyEnv).filter(Boolean);
    const hidden = new Set([...SECRET_ENV, ...customKeys, ...(opts.hiddenEnv ?? [])]);
    const filtered = filterEnv(process.env, (opts.keepEnv ?? []).filter((k) => !hidden.has(k)));
    const env: NodeJS.ProcessEnv = { ...filtered.env, GIT_TERMINAL_PROMPT: "0", PAGER: "cat", GIT_PAGER: "cat" };
    for (const k of [...hidden, ...CRASH_ENV]) delete env[k];
    this.removedEnv = [...new Set([...filtered.removed, ...[...hidden].filter((k) => process.env[k] !== undefined)])].sort();
    const bin = join(opts.log.dir, "bin");
    mkdirSync(bin, { recursive: true });
    const executable = join(bin, "tack");
    const launcher = "#!/bin/sh\nexec " + cli.map(shellQuote).join(" ") + ' "$@"\n';
    // A recovered run finds its launcher already there; it must be exactly the one Tack wrote.
    if (!existsSync(executable)) writeFileSync(executable, launcher, { mode: 0o755, flag: "wx" });
    else if (readFileSync(executable, "utf8") !== launcher) throw new Error(`unexpected launcher at ${executable}`);
    env.TACK_BIN = executable;
    env.TACK_LOG = opts.log.path;
    env.TACK_CUT = opts.cutEnabled === false ? "off" : "on";
    // Cut requests go to a queue the harness reads between turns; the harness decides when each applies.
    env.TACK_CUT_QUEUE = cutQueuePath(opts.log.dir);
    env.TACK_TRANSCRIPT = join(dirname(opts.log.dir), "transcript.md");
    env.PATH = bin + ":" + (env.PATH ?? "/usr/bin:/bin");
    env.TMPDIR = scratchDir(opts.sandbox);
    mkdirSync(env.TMPDIR, { recursive: true, mode: 0o700 });
    this.env = env;
    this.fileWorker = new FileWorker(() => this.sandbox, this.ws, this.env, opts.maxResultChars);
  }

  get sandboxOn(): boolean {
    return this.sandbox.mode !== "none";
  }

  get fileWorkerPid(): number | undefined {
    return this.fileWorker.pid;
  }

  /**
   * Switches the sandbox for later tool calls; returns false if it was already so.
   * "On" restores the sandbox the run started with. Tool definitions never change, so
   * the prompt cache survives; the caller tells the model.
   */
  /** The model's command environment: caches in scratch inside the sandbox, and the proxy with an allow-list. */
  private commandEnv(sandbox: SandboxSpec): NodeJS.ProcessEnv {
    if (sandbox.mode === "none") return this.env;
    return { ...this.env, ...cacheEnv(sandbox), ...(sandbox.proxy && !sandbox.network ? proxyEnv(sandbox.proxy) : {}) };
  }

  setSandbox(on: boolean): boolean {
    if (on && this.opts.sandbox.mode === "none") throw new Error("this run was started without a sandbox (--sandbox none), so there is none to switch on");
    if (on === this.sandboxOn) return false;
    this.sandbox = on ? this.opts.sandbox : { ...this.opts.sandbox, mode: "none", network: true };
    this.fileWorker.stop();
    return true;
  }

  async execute(call: ToolCall): Promise<ToolResult> {
    return this.record(call, await this.perform(call));
  }

  /** Runs a tool call. Nothing is logged here; see record. */
  async perform(call: ToolCall, gate?: StartGate): Promise<RawResult> {
    const start = performance.now();
    let output = "";
    let isError = false;
    let extra: Record<string, unknown> = {};

    try {
      if (!this.definitions.some(d => d.name === call.name)) {
        throw new Error(`Unknown tool "${call.name}". Tools: ${this.definitions.map(d => d.name).join(", ")}.`);
      }
      if (this.opts.readOnly && !["read", "search", "cut"].includes(call.name)) {
        throw new Error(`read-only sub-run cannot call ${call.name}`);
      }
      switch (call.name) {
        case "subrun": {
          if (!this.opts.onSubrun) throw new Error("subrun is not enabled in this run");
          const task = this.str(call.arguments, "task", true)!;
          const maxTurns = typeof call.arguments.max_turns === "number" ? call.arguments.max_turns : undefined;
          const maxCostUsd = typeof call.arguments.max_cost_usd === "number" ? call.arguments.max_cost_usd : undefined;
          const r = await this.opts.onSubrun({ task, maxTurns, maxCostUsd });
          output = r.output;
          isError = r.isError;
          extra = r.extra;
          break;
        }
        case "cut": {
          const list = call.arguments.list === true;
          const ids = Array.isArray(call.arguments.blocks) ? call.arguments.blocks.map(String) : [];
          // Block IDs are data, not options for the host-side CLI.
          output = cutCommand(list ? ["--list"] : ["--", ...ids], this.env);
          break;
        }
        case "read":
        case "edit":
        case "search": {
          const path = this.resolvePath(this.str(call.arguments, "path", call.name !== "search") ?? ".");
          checkPath(this.sandbox, path, call.name === "edit");
          if (this.sandbox.mode === "none") {
            output = await this.fileCall(call.name, call.arguments);
          } else {
            output = await this.fileWorker.call(call.name, call.arguments, this.opts.maxResultChars);
          }
          break;
        }
        case "bash":
        case "bash_outside_sandbox": {
          const r = call.name === "bash" ? await this.bash(call.arguments, this.sandbox, gate) : await this.escape(call, gate);
          output = r.text;
          isError = r.isError;
          extra = r.meta;
          break;
        }
        default: {
          if (!this.opts.extensions?.hasTool(call.name)) {
            throw new Error(`Unknown tool "${call.name}". Tools: ${this.definitions.map(d => d.name).join(", ")}.`);
          }
          // Always in the extension's own sandbox, whatever /sandbox says for the model's commands.
          const r = await this.opts.extensions.callTool(call.name, call.arguments);
          output = r.text;
          isError = r.isError;
          extra = r.meta;
        }
      }
    } catch (err) {
      isError = true;
      output = `Error: ${err instanceof Error ? err.message : String(err)}`;
    }

    return { output, isError, extra, durationMs: Math.round(performance.now() - start) };
  }

  /**
   * Logs a tool's outcome and returns the result the model sees. With an operation ID, an outcome already
   * logged for it (before a crash) is not logged again.
   */
  record(call: ToolCall, raw: RawResult, op?: string, recovered?: string): ToolResult {
    const { output, isError, extra } = raw;
    const seq = (op === undefined ? undefined : this.opts.log.opSeq(op, "tool_exec")) ?? this.opts.log.append({
      event: "tool_exec",
      ...(op === undefined ? {} : { op }),
      ...(recovered === undefined ? {} : { recovered }),
      id: call.id,
      name: call.name,
      arguments: call.arguments,
      is_error: isError,
      duration_ms: raw.durationMs,
      output_chars: output.length,
      ...extra,
      output,
    });
    let content = output;
    const max = this.opts.maxResultChars;
    if (content.length > max) {
      const head = content.slice(0, Math.floor(max * 0.6));
      const tail = content.slice(-Math.floor(max * 0.4));
      const cut = content.length - head.length - tail.length;
      content = `${head}\n\n... [${cut} chars cut here. Full output: execution log entry seq=${seq}, e.g. jq -r 'select(.seq==${seq}).output' ${this.opts.log.path}] ...\n\n${tail}`;
    }
    return { log_seq: seq, tool_call_id: call.id, name: call.name, content, is_error: isError };
  }

  /**
   * For an edit about to run: the target's hash now and the hash and output the edit would produce,
   * so a crash between the write and its record can be settled from the file. null when the edit can't write.
   */
  editPlan(call: ToolCall, capture?: (edit: import("./changes.ts").Change) => void): { path: string; before: string; after: string; output: string } | null {
    try {
      const p = this.resolvePath(this.str(call.arguments, "path", true)!);
      const target = checkPath(this.sandbox, p, true);
      const current = readTarget(target);
      const plan = planEdit(p, current, this.str(call.arguments, "new_text", true)!, this.str(call.arguments, "old_text", false), call.arguments.replace_all === true);
      if (typeof current === "string" || "absent" in current) capture?.({path: p, before: typeof current === "string" ? current : null, after: plan.content});
      return { path: p, before: targetHash(current), after: sha256(plan.content), output: plan.output };
    } catch {
      return null; // the edit will fail without writing anything
    }
  }

  /** Kills every process group started by bash during the run, and stops the file worker. */
  cleanup(): number {
    this.fileWorker.stop();
    let n = 0;
    for (const pid of this.groups) {
      killGroup(pid);
      n++;
    }
    this.groups.clear();
    return n;
  }

  /**
   * One command outside the sandbox, only after a decision. The request and the decision
   * are logged before anything runs; the sandbox spec itself never changes.
   */
  private async escape(call: ToolCall, gate?: StartGate): Promise<{ text: string; isError: boolean; meta: Record<string, unknown> }> {
    if (this.sandbox.mode === "none") throw new Error("the sandbox is off right now; use bash");
    const command = this.str(call.arguments, "command", true)!;
    if (!command.trim()) throw new Error("command is empty");
    const reason = this.str(call.arguments, "reason", false)?.trim();
    if (!reason) throw new Error("reason is required: say why this command must run outside the sandbox");
    const cwd = canonical(this.resolvePath(this.str(call.arguments, "cwd", false) ?? "."));
    const decision: EscapeDecision = this.opts.approveEscape
      ? await this.opts.approveEscape({ command, reason, cwd })
      : { approved: false, by: "unattended" };
    this.opts.log.append({ event: "sandbox_escape", id: call.id, command, reason, cwd,
      decision: decision.approved ? "approved" : "denied", decided_by: decision.by });
    if (!decision.approved) {
      throw new Error(decision.by === "unattended"
        ? "denied: this run is unattended and was not started with --approve-unsandboxed, so no one can approve. The sandbox stays on."
        : "denied by the person. The sandbox stays on; work inside it or explain what you need and why.");
    }
    return this.bash(call.arguments, { ...this.sandbox, mode: "none" }, gate);
  }

  private async bash(args: Record<string, unknown>, sandbox: SandboxSpec, gate?: StartGate): Promise<{ text: string; isError: boolean; meta: Record<string, unknown> }> {
    const command = this.str(args, "command", true)!;
    if (!command.trim()) throw new Error("command is empty");
    const cwd = this.resolvePath(this.str(args, "cwd", false) ?? ".");
    checkPath(sandbox, cwd);
    if (!existsSync(cwd) || !statSync(cwd).isDirectory()) throw new Error(`cwd is not a directory: ${cwd}`);
    const timeoutMs = this.int(args, "timeout_ms", this.opts.bashTimeoutMs, 1000, 1_800_000);

    const argv = wrapBash(sandbox, command);
    const r = await runProcess(argv, {
      cwd,
      env: this.commandEnv(sandbox),
      timeoutMs,
      maxCaptureBytes: this.opts.maxCaptureBytes,
      onOutput: this.opts.onOutput,
      onSpawn: (pid) => this.groups.add(pid),
      gate,
    });
    if (r.spawnError) throw new Error(`could not start bash: ${r.spawnError}`);

    const status = r.timedOut
      ? `TIMEOUT after ${timeoutMs}ms (process group killed; effects unknown)`
      : r.signal
        ? `killed by ${r.signal}`
        : String(r.exitCode);
    const parts = [`exit_code: ${status}`];
    if (r.stdout) parts.push(`--- stdout ---\n${r.stdout.trimEnd()}`);
    if (r.stdoutBytes > r.stdout.length + 16) parts.push(`[stdout: ${r.stdoutBytes} bytes total, first ${this.opts.maxCaptureBytes} kept]`);
    if (r.stderr) parts.push(`--- stderr ---\n${r.stderr.trimEnd()}`);
    if (r.stderrBytes > r.stderr.length + 16) parts.push(`[stderr: ${r.stderrBytes} bytes total, first ${this.opts.maxCaptureBytes} kept]`);
    if (r.detachedOutput && !r.timedOut) parts.push("[a background process still holds stdout/stderr; its later output is not captured]");
    return {
      text: parts.join("\n"),
      // A non-zero exit is a normal result (the code is in the text); only a timeout is a tool error.
      isError: r.timedOut,
      meta: { exit_code: r.exitCode, signal: r.signal, timed_out: r.timedOut, cwd, sandbox: sandbox.mode },
    };
  }
}
