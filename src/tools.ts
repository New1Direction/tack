import type { ExtensionHost } from "./extensions.ts";
import { filterEnv } from "./env-filter.ts";
import { CATALOG, OPENAI_COMPATIBLE_KEY_ENV } from "./providers/catalog.ts";
import { createReadStream, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, join, resolve } from "node:path";
import type { ExecutionLog } from "./log.ts";
import { canonical } from "./paths.ts";
import { cutCommand, cutQueuePath } from "./cut.ts";
import { killGroup, runProcess } from "./proc.ts";
import { cacheEnv, checkPath, proxyEnv, scratchDir, wrapBash, wrapCommand, type SandboxSpec } from "./sandbox.ts";
import type { ToolCall, ToolDefinition, ToolResult } from "./types.ts";
import { sha256 } from "./durable.ts";
import { CRASH_ENV } from "./crash.ts";

/** A file's state as a hash: sha256 of its text, or "absent" / "directory". */
export const targetHash = (t: ReturnType<typeof readTarget>): string =>
  typeof t === "string" ? sha256(t) : "absent" in t ? "absent" : "directory";

const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif"]);
const MAX_READ_BYTES = 25 * 1024 * 1024;
const MAX_LINE_CHARS = 2000;
/** Provider credentials Tack itself reads; none of them reaches the model's commands. */
const SECRET_ENV = [...new Set([
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "OPENAI_API_KEY",
  "CLAUDE_CODE_OAUTH_TOKEN",
  OPENAI_COMPATIBLE_KEY_ENV,
  ...Object.values(CATALOG).map((p) => p.keyEnv),
])];

/** A file's text, "absent" if there is none, or "directory". */
export function readTarget(p: string): string | { absent: true } | { directory: true } {
  if (!existsSync(p)) return { absent: true };
  if (statSync(p).isDirectory()) return { directory: true };
  return readFileSync(p, "utf8");
}

// A hint is evidence for a *new* exact edit, never permission to apply a near match.
// Only echo lines matching the supplied text modulo indentation, EOLs and read labels.
function missedEditHint(current: string, oldText: string): string {
  const fallback = "Read a small range and retry with a short unique old_text, without line labels.";
  if (oldText.length > 1600 || current.length > 1_000_000) return fallback;
  const wanted = oldText.replace(/\r?\n$/, "").split("\n");
  if (wanted.every(line => /^\d+\| /.test(line))) {
    return "Remove the N| line labels from both old_text and new_text. Preserve indentation.";
  }
  const first = wanted.findIndex(line => line.trim());
  if (first < 0 || wanted.length > 32) return fallback;
  const lines = current.split("\n");
  const anchor = wanted[first]!.trim();
  let found = -1;
  for (let i = 0; i + wanted.length <= lines.length; i++) {
    if (lines[i + first]!.trim() !== anchor) continue;
    if (!wanted.every((line, j) => lines[i + j]!.trim() === line.trim())) continue;
    if (found >= 0) return fallback;
    found = i;
  }
  if (found < 0) return fallback;
  const end = found + wanted.length;
  const original = lines.slice(found, end).join("\n");
  const exact = oldText.endsWith("\n") && end < lines.length ? original + "\n" : original.replace(/\r$/, "");
  const hint = JSON.stringify(exact);
  if (!exact.trim() || hint.length > 1800 || current.indexOf(exact) !== current.lastIndexOf(exact)) return fallback;
  return `Check line ${found + 1}. If intended, retry with old_text=${hint} and match its whitespace in new_text.`;
}

/** What an edit would write and report, without writing. Throws the error the edit tool would report. */
export function planEdit(p: string, current: ReturnType<typeof readTarget>, newText: string, oldText: string | undefined, all: boolean):
  { content: string; output: string; create: boolean } {
  if (!oldText) {
    const lines = newText.length === 0 ? 0 : newText.split("\n").length;
    const output = current === newText
      ? `Unchanged ${p}: the file already contains this text.`
      : `Wrote ${Buffer.byteLength(newText, "utf8")} bytes (${lines} lines) to ${p}`;
    return { content: newText, output, create: true };
  }
  if (typeof current !== "string" && "absent" in current) throw new Error(`Cannot patch missing file: ${p}`);
  if (typeof current !== "string") throw new Error(`${p} is a directory`);
  const parts = current.split(oldText);
  const count = parts.length - 1;
  if (count === 0) throw new Error(`old_text not found in ${p}. Nothing changed. ${missedEditHint(current, oldText)}`);
  if (count > 1 && !all) {
    let line = 1;
    const span = oldText.split("\n").length - 1;
    const matches = parts.slice(0, Math.min(count, 4)).map((before, i) =>
      line += before.split("\n").length - 1 + (i ? span : 0));
    throw new Error(`old_text occurs ${count} times in ${p} (lines ${matches.join(", ")}${count > 4 ? ", …" : ""}). Nothing changed. Add surrounding text to target one match. Use replace_all=true only if every match should change.`);
  }
  const line = parts[0]!.split("\n").length;
  // Joining preserves literal "$&" and friends in new_text.
  const content = parts.join(newText);
  const output = oldText === newText
    ? `Unchanged ${p}: old_text and new_text are identical. Check the replacement.`
    : `Updated ${p}: ${count} replacement(s), first at line ${line}`;
  return { content, output, create: false };
}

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
  if (opts.shell === false) {
    const fileTools = tools.filter(t => t.name === "read" || t.name === "edit");
    return opts.cutEnabled === false ? fileTools : [...fileTools, CUT_TOOL];
  }
  return opts.sandbox.mode === "none" ? tools : [...tools, ESCAPE_TOOL];
}

/** Keep only the requested page in memory, even for logs over 25 MiB. */
async function logPage(path: string, seq: number, column: number, maxChars: number): Promise<string> {
  const size = Math.max(2, Math.min(16_000, maxChars - 80));
  let line = 1, skip = column - 1, page = "";
  for await (const chunk of createReadStream(path, { encoding: "utf8" })) {
    const text = String(chunk);
    if (text.includes("\0")) throw new Error("Execution log must be text");
    let start = 0;
    while (line < seq) {
      const nl = text.indexOf("\n", start);
      if (nl < 0) break;
      line++;
      start = nl + 1;
    }
    if (line < seq) continue;
    const end = text.indexOf("\n", start);
    const data = text.slice(start, end < 0 ? undefined : end);
    page += data.slice(skip, skip + size + 1 - page.length);
    skip = Math.max(0, skip - data.length);
    if (end >= 0 || page.length > size) break;
  }
  if (!page) return `No data at log seq=${seq} column=${column}`;
  let length = Math.min(size, page.length);
  if (/[\uD800-\uDBFF]/.test(page[length - 1]!)) length--;
  const next = page.length > length ? ` next_column=${column + length}` : "";
  return `log seq=${seq} column=${column}${next}\n${page.slice(0, length)}`;
}

export class FileTools {
  constructor(protected readonly ws: string, private readonly pageLimit = 20_000) {}

  fileCall(name: string, args: Record<string, unknown>): string | Promise<string> {
    switch (name) {
      case "read": return this.read(args);
      case "edit": return this.edit(args);
      case "search": return this.search(args);
      default: throw new Error("Unknown file tool: " + name);
    }
  }

  protected str(args: Record<string, unknown>, key: string, required: boolean): string | undefined {
    const v = args[key];
    if (v === undefined || v === null) {
      if (required) throw new Error(`"${key}" is required`);
      return undefined;
    }
    if (typeof v !== "string") throw new Error(`"${key}" must be a string`);
    return v;
  }

  protected int(args: Record<string, unknown>, key: string, def: number, min: number, max: number): number {
    const v = args[key];
    if (v === undefined || v === null) return def;
    const n = Number(v);
    if (!Number.isFinite(n)) throw new Error(`"${key}" must be a number`);
    return Math.max(min, Math.min(max, Math.floor(n)));
  }

  protected resolvePath(raw: string): string {
    if (!raw.trim()) throw new Error("path is empty");
    return resolve(this.ws, raw);
  }

  private read(args: Record<string, unknown>): string | Promise<string> {
    const p = this.resolvePath(this.str(args, "path", true)!);
    if (!existsSync(p)) throw new Error(`Not found: ${p}`);
    const st = statSync(p);
    if (st.isDirectory()) {
      const entries = readdirSync(p, { withFileTypes: true })
        .map((e) => (e.isDirectory() ? `${e.name}/` : e.name))
        .sort();
      const shown = entries.slice(0, 1000);
      return `Directory: ${p} (${entries.length} entries)\n${shown.join("\n")}${entries.length > shown.length ? `\n... ${entries.length - shown.length} more` : ""}`;
    }
    const offset = this.int(args, "offset", 1, 1, Number.MAX_SAFE_INTEGER);
    const limit = this.int(args, "limit", 400, 1, 2000);
    if (st.isFile() && basename(p) === "execution.log.jsonl" && (limit === 1 || args.column !== undefined)) {
      return logPage(p, offset, this.int(args, "column", 1, 1, Number.MAX_SAFE_INTEGER), this.pageLimit);
    }
    if (st.size > MAX_READ_BYTES) {
      throw new Error(`${p} is ${st.size} bytes (limit ${MAX_READ_BYTES}). Use bash (sed -n, head, tail) to read parts.`);
    }
    const buf = readFileSync(p);
    if (buf.subarray(0, 8192).includes(0)) {
      if (IMAGE_EXTS.has(extname(p).toLowerCase())) {
        return `${p} is an image (${st.size} bytes). To view it, write <image path="${p}" /> in your reply.`;
      }
      throw new Error(`${p} looks binary (${st.size} bytes). Use bash (xxd, file, strings) to inspect it.`);
    }
    const text = buf.toString("utf8");
    const lines = text.split("\n");
    if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
    const total = lines.length;
    if (offset > total) return `File: ${p} has ${total} lines; offset ${offset} is past the end.`;
    const slice = lines.slice(offset - 1, offset - 1 + limit);
    const body = slice
      .map((line, i) => {
        const shown = line.length > MAX_LINE_CHARS ? `${line.slice(0, MAX_LINE_CHARS)}… [+${line.length - MAX_LINE_CHARS} chars]` : line;
        return `${offset + i}| ${shown}`;
      })
      .join("\n");
    const end = offset + slice.length - 1;
    return `File: ${p} (lines ${offset}-${end} of ${total})\n${body}`;
  }

  private edit(args: Record<string, unknown>): string {
    const p = this.resolvePath(this.str(args, "path", true)!);
    const current = readTarget(p);
    const plan = planEdit(p, current, this.str(args, "new_text", true)!, this.str(args, "old_text", false), args.replace_all === true);
    if (current === plan.content) return plan.output;
    if (plan.create) mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, plan.content, "utf8");
    return plan.output;
  }

  private async search(args: Record<string, unknown>): Promise<string> {
    const pattern = this.str(args, "pattern", true)!;
    if (!pattern) throw new Error("pattern is empty");
    const mode = this.str(args, "mode", false) ?? "grep";
    const root = this.resolvePath(this.str(args, "path", false) ?? ".");
    const max = this.int(args, "max_results", 200, 1, 2000);
    if (!existsSync(root) || !statSync(root).isDirectory()) throw new Error(`Not a directory: ${root}`);

    if (mode === "glob") {
      const skip = (f: string) =>
        !pattern.includes("node_modules") && (f.startsWith("node_modules/") || f.includes("/node_modules/"));
      const hits: string[] = [];
      let more = 0;
      for await (const f of new Bun.Glob(pattern).scan({ cwd: root, dot: false, onlyFiles: true })) {
        if (skip(f)) continue;
        if (hits.length < max) hits.push(f);
        else more++;
      }
      hits.sort();
      if (!hits.length) return `No files match ${pattern} in ${root}`;
      return `${hits.length}${more ? `+${more}` : ""} files in ${root}\n${hits.join("\n")}${more ? `\n... ${more} more` : ""}`;
    }
    if (mode !== "grep") throw new Error(`mode must be "grep" or "glob"`);

    const glob = this.str(args, "glob", false);
    const ci = args.case_insensitive === true;
    const hasRg = Bun.which("rg") !== null;
    const argv = hasRg
      ? [
          "rg", "--line-number", "--no-heading", "--color=never", "--max-columns=400", "--max-columns-preview",
          "-g", "!.harness", "-g", "!node_modules",
          ...(ci ? ["-i"] : []), ...(glob ? ["-g", glob] : []), "-e", pattern,
        ]
      : [
          "grep", "-rnIE", "--exclude-dir=.git", "--exclude-dir=.harness", "--exclude-dir=node_modules",
          ...(ci ? ["-i"] : []), ...(glob ? [`--include=${glob}`] : []), "-e", pattern, ".",
        ];
    const r = await runProcess(argv, { cwd: root, timeoutMs: 60_000, maxCaptureBytes: 8 * 1024 * 1024 });
    if (r.spawnError) throw new Error(r.spawnError);
    if (r.timedOut) throw new Error("search timed out after 60s; narrow the path or pattern");
    const lines = r.stdout.split("\n").filter(Boolean).map((l) => (l.startsWith("./") ? l.slice(2) : l));
    if (r.exitCode !== 0 && r.exitCode !== 1 && lines.length === 0) {
      throw new Error(r.stderr.trim() || `${argv[0]} exited with ${r.exitCode}`);
    }
    if (!lines.length) return `No matches for ${pattern} in ${root}`;
    const shown = lines.slice(0, max);
    const note = lines.length > max ? `\n... ${lines.length - max} more matches (raise max_results or narrow the search)` : "";
    return `${lines.length} matches in ${root}\n${shown.join("\n")}${note}`;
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

  constructor(private readonly opts: ToolRuntimeOptions) {
    super(resolve(opts.workspace), opts.maxResultChars);
    this.sandbox = opts.sandbox;
    this.definitions = [...buildToolDefinitions(opts), ...(opts.extensions?.definitions ?? [])];
    const hidden = new Set([...SECRET_ENV, ...(opts.hiddenEnv ?? [])]);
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
  }

  get sandboxOn(): boolean {
    return this.sandbox.mode !== "none";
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
      switch (call.name) {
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
            const proc = await runProcess(wrapCommand(this.sandbox, [...cli, "__file-tool"]), {
              cwd: this.ws, env: this.env, input: JSON.stringify({ ...call, pageLimit: this.opts.maxResultChars }), timeoutMs: 65_000, maxCaptureBytes: 32 << 20,
            });
            if (proc.exitCode !== 0 || proc.timedOut) throw new Error(proc.spawnError ?? (proc.stderr.trim() || "File tool failed"));
            output = proc.stdout;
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

  /** Kills every process group started by bash during the run. */
  cleanup(): number {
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
