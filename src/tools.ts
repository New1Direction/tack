import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { ExecutionLog } from "./log.ts";
import { killGroup, runProcess } from "./proc.ts";
import { wrapBash, writableExtras, type SandboxSpec } from "./sandbox.ts";
import type { ToolCall, ToolDefinition, ToolResult } from "./types.ts";

const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif"]);
const MAX_READ_BYTES = 25 * 1024 * 1024;
const MAX_LINE_CHARS = 2000;
const SECRET_ENV = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "OPENAI_API_KEY",
  "CLAUDE_CODE_OAUTH_TOKEN",
];

export interface ToolRuntimeOptions {
  workspace: string;
  log: ExecutionLog;
  sandbox: SandboxSpec;
  bashTimeoutMs: number;
  /** Max chars of one tool result kept in the transcript. The log keeps more. */
  maxResultChars: number;
  /** Max bytes per output stream kept in the log. */
  maxCaptureBytes: number;
}

function within(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/** realpath of the deepest existing ancestor, plus the rest of the path. */
function realpathDeep(p: string): string {
  let cur = p;
  const rest: string[] = [];
  while (!existsSync(cur)) {
    const parent = dirname(cur);
    if (parent === cur) break;
    rest.unshift(cur.slice(parent.length + (parent.endsWith(sep) ? 0 : 1)));
    cur = parent;
  }
  let base = cur;
  try {
    base = realpathSync(cur);
  } catch {
    /* keep as is */
  }
  return rest.length ? join(base, ...rest) : base;
}

export function buildToolDefinitions(opts: ToolRuntimeOptions): ToolDefinition[] {
  const { sandbox } = opts;
  const writeScope =
    sandbox.mode === "workspace" && sandbox.kind
      ? "Writes are allowed only inside the workspace and temp directories."
      : "Writes are allowed anywhere except the execution log.";
  const net = sandbox.network ? "" : " Network access is disabled.";
  const bashSandbox =
    sandbox.mode === "none" || !sandbox.kind
      ? "No OS sandbox is active."
      : sandbox.mode === "workspace"
        ? `OS sandbox: the filesystem is read-only except the workspace, temp directories and tool caches (~/.cache, ~/.bun, ~/.npm, ~/.cargo, ...); the execution log is read-only.${net}`
        : `OS sandbox: the execution log is read-only; everything else follows normal permissions.${net}`;

  return [
    {
      name: "read",
      description:
        "Read a text file. Returns numbered lines (`N| text`) and a header with the total line count; page with offset and limit. Lines longer than 2000 characters are cut. A directory path returns its entries. Binary files are refused; to look at an image, add <image path=\"...\" /> to the transcript.",
      input_schema: {
        type: "object",
        properties: {
          path: { type: "string", description: "File or directory path, absolute or relative to the workspace." },
          offset: { type: "integer", description: "First line to return, 1-based. Default 1." },
          limit: { type: "integer", description: "Max lines to return. Default 400, max 2000." },
        },
        required: ["path"],
      },
    },
    {
      name: "edit",
      description:
        `Create, overwrite or patch a file. Without old_text, new_text becomes the whole file (parent directories are created). With old_text, that exact text is replaced by new_text; it must occur exactly once unless replace_all is true. ${writeScope} ` +
        "The transcript is a plain-text file of blocks, each starting with a header line such as `=== ASSISTANT ===`, `=== TOOL_CALL [id=.. name=..] ===`, `=== TOOL_RESULT [id=.. name=.. error=..] ===`, `=== METER ===` or `=== USER ===`. Delete or shorten blocks to cut context; add a `=== USER ===` block for notes. A call and its result are sent together or, if either is missing, as plain text. Lines inside a block that start with `===` are stored with one extra leading backslash.",
      input_schema: {
        type: "object",
        properties: {
          path: { type: "string", description: "Target file path, absolute or relative to the workspace." },
          old_text: { type: "string", description: "Exact text to replace. Omit to write the whole file." },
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
        `Run a command with \`bash -lc\`. Returns exit code, stdout and stderr. Stdin is closed. The command runs in its own process group; after timeout_ms the whole group is killed and the result says TIMEOUT, so its effects are unknown until checked. Background processes started with & keep running between calls; all are killed when the run ends. Long output is cut in the middle in the transcript; the log entry named in the result has up to ${Math.round(opts.maxCaptureBytes / 1024 / 1024)} MB per stream. Provider API keys are removed from the environment. ${bashSandbox}`,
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
}

export class ToolRuntime {
  readonly definitions: ToolDefinition[];
  private readonly ws: string;
  private readonly wsReal: string;
  private readonly logDirReal: string;
  private readonly groups = new Set<number>();
  private readonly env: NodeJS.ProcessEnv;

  constructor(private readonly opts: ToolRuntimeOptions) {
    this.ws = resolve(opts.workspace);
    this.wsReal = realpathDeep(this.ws);
    this.logDirReal = realpathDeep(opts.log.dir);
    this.definitions = buildToolDefinitions(opts);
    const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: "0", PAGER: "cat", GIT_PAGER: "cat" };
    for (const k of SECRET_ENV) delete env[k];
    this.env = env;
  }

  async execute(call: ToolCall): Promise<ToolResult> {
    const start = performance.now();
    let output = "";
    let isError = false;
    let extra: Record<string, unknown> = {};

    try {
      switch (call.name) {
        case "read":
          output = this.read(call.arguments);
          break;
        case "edit":
          output = this.edit(call.arguments);
          break;
        case "search":
          output = await this.search(call.arguments);
          break;
        case "bash": {
          const r = await this.bash(call.arguments);
          output = r.text;
          isError = r.isError;
          extra = r.meta;
          break;
        }
        default:
          throw new Error(`Unknown tool "${call.name}". Tools: read, edit, search, bash.`);
      }
    } catch (err) {
      isError = true;
      output = `Error: ${err instanceof Error ? err.message : String(err)}`;
    }

    const seq = this.opts.log.append({
      event: "tool_exec",
      id: call.id,
      name: call.name,
      arguments: call.arguments,
      is_error: isError,
      duration_ms: Math.round(performance.now() - start),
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
    return { tool_call_id: call.id, name: call.name, content, is_error: isError };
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

  private str(args: Record<string, unknown>, key: string, required: boolean): string | undefined {
    const v = args[key];
    if (v === undefined || v === null) {
      if (required) throw new Error(`"${key}" is required`);
      return undefined;
    }
    if (typeof v !== "string") throw new Error(`"${key}" must be a string`);
    return v;
  }

  private int(args: Record<string, unknown>, key: string, def: number, min: number, max: number): number {
    const v = args[key];
    if (v === undefined || v === null) return def;
    const n = Number(v);
    if (!Number.isFinite(n)) throw new Error(`"${key}" must be a number`);
    return Math.max(min, Math.min(max, Math.floor(n)));
  }

  private resolvePath(raw: string): string {
    if (!raw.trim()) throw new Error("path is empty");
    return resolve(this.ws, raw);
  }

  private checkWritable(abs: string): void {
    const real = realpathDeep(abs);
    if (within(this.logDirReal, real)) {
      throw new Error(`Permission denied: ${abs} is in the read-only execution log directory.`);
    }
    const sb = this.opts.sandbox;
    if (sb.mode === "workspace" && sb.kind) {
      const allowed = [this.wsReal, ...writableExtras()].some((p) => within(realpathDeep(p), real));
      if (!allowed) throw new Error(`Permission denied: ${abs} is outside the workspace (${this.ws}).`);
    }
  }

  private read(args: Record<string, unknown>): string {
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
    if (st.size > MAX_READ_BYTES) {
      throw new Error(`${p} is ${st.size} bytes (limit ${MAX_READ_BYTES}). Use bash (sed -n, head, tail) to read parts.`);
    }
    const buf = readFileSync(p);
    if (buf.subarray(0, 8192).includes(0)) {
      if (IMAGE_EXTS.has(extname(p).toLowerCase())) {
        return `${p} is an image (${st.size} bytes). To view it, add <image path="${p}" /> to the transcript.`;
      }
      throw new Error(`${p} looks binary (${st.size} bytes). Use bash (xxd, file, strings) to inspect it.`);
    }
    const text = buf.toString("utf8");
    const lines = text.split("\n");
    if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
    const total = lines.length;
    const offset = this.int(args, "offset", 1, 1, Number.MAX_SAFE_INTEGER);
    const limit = this.int(args, "limit", 400, 1, 2000);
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
    const newText = this.str(args, "new_text", true)!;
    const oldText = this.str(args, "old_text", false);
    this.checkWritable(p);

    if (oldText === undefined) {
      mkdirSync(dirname(p), { recursive: true });
      writeFileSync(p, newText, "utf8");
      const lines = newText.length === 0 ? 0 : newText.split("\n").length;
      return `Wrote ${Buffer.byteLength(newText, "utf8")} bytes (${lines} lines) to ${p}`;
    }
    if (oldText.length === 0) throw new Error("old_text is empty; omit it to write the whole file");
    if (!existsSync(p)) throw new Error(`Cannot patch missing file: ${p}`);
    if (statSync(p).isDirectory()) throw new Error(`${p} is a directory`);

    const current = readFileSync(p, "utf8");
    const count = current.split(oldText).length - 1;
    if (count === 0) throw new Error(`old_text not found in ${p}`);
    const all = args.replace_all === true;
    if (count > 1 && !all) {
      throw new Error(`old_text occurs ${count} times in ${p}; add surrounding text to make it unique, or set replace_all=true`);
    }
    const firstIdx = current.indexOf(oldText);
    const line = current.slice(0, firstIdx).split("\n").length;
    // Slicing, not String.replace, so "$&" and friends in new_text stay literal.
    const updated = all
      ? current.split(oldText).join(newText)
      : current.slice(0, firstIdx) + newText + current.slice(firstIdx + oldText.length);
    writeFileSync(p, updated, "utf8");
    return `Updated ${p}: ${all ? count : 1} replacement(s), first at line ${line}`;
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

  private async bash(args: Record<string, unknown>): Promise<{ text: string; isError: boolean; meta: Record<string, unknown> }> {
    const command = this.str(args, "command", true)!;
    if (!command.trim()) throw new Error("command is empty");
    const cwd = this.resolvePath(this.str(args, "cwd", false) ?? ".");
    if (!existsSync(cwd) || !statSync(cwd).isDirectory()) throw new Error(`cwd is not a directory: ${cwd}`);
    const timeoutMs = this.int(args, "timeout_ms", this.opts.bashTimeoutMs, 1000, 1_800_000);

    const argv = wrapBash(this.opts.sandbox, command);
    const r = await runProcess(argv, {
      cwd,
      env: this.env,
      timeoutMs,
      maxCaptureBytes: this.opts.maxCaptureBytes,
      onSpawn: (pid) => this.groups.add(pid),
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
      meta: { exit_code: r.exitCode, signal: r.signal, timed_out: r.timedOut, cwd, sandbox: this.opts.sandbox.mode },
    };
  }
}
