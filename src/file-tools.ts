import { createReadStream, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, join, resolve } from "node:path";
import { runProcess } from "./proc.ts";

const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif"]);
const MAX_READ_BYTES = 25 * 1024 * 1024;
const MAX_LINE_CHARS = 2000;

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
      const matcher = new Bun.Glob(pattern);
      const skipNodeModules = !pattern.includes("node_modules");
      const skipHarness = !pattern.includes(".harness");
      const skipGit = !pattern.includes(".git");
      const allowDot = /(?:^|\/)\.[^./]/.test(pattern);
      const hits: string[] = [];
      let more = 0;
      const walk = (absDir: string, relDir: string) => {
        let entries;
        try {
          entries = readdirSync(absDir, { withFileTypes: true });
        } catch {
          return;
        }
        for (const e of entries) {
          if (e.name === "node_modules" && skipNodeModules) continue;
          if (e.name === ".harness" && skipHarness) continue;
          if (e.name === ".git" && skipGit) continue;
          if (e.name.startsWith(".") && !allowDot) continue;
          const rel = relDir ? `${relDir}/${e.name}` : e.name;
          if (e.isDirectory()) walk(join(absDir, e.name), rel);
          else if (e.isFile() && matcher.match(rel)) {
            if (hits.length < max) hits.push(rel);
            else more++;
          }
        }
      };
      walk(root, "");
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

interface WorkerRequest {
  id: number;
  name: string;
  arguments: Record<string, unknown>;
  pageLimit?: number;
}

/** Persistent sandboxed file-tool worker speaking NDJSON over stdin/stdout. */
export async function runFileWorker(argv: string[]): Promise<void> {
  const defaultLimit = Number(argv[0]) || 20_000;
  const defaultTools = new FileTools(process.cwd(), defaultLimit);
  const dec = new TextDecoder();
  let buf = "";
  let scanFrom = 0;
  let inFlight = 0;
  let stdinClosed = false;
  let editChain: Promise<void> = Promise.resolve();
  let resolveDone: (() => void) | undefined;
  const done = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });
  const maybeFinish = () => {
    if (stdinClosed && inFlight === 0) resolveDone?.();
  };

  const handle = (line: string) => {
    let req: WorkerRequest;
    try {
      req = JSON.parse(line) as WorkerRequest;
    } catch {
      return;
    }
    const id = req.id;
    const tools = req.pageLimit === undefined || req.pageLimit === defaultLimit
      ? defaultTools
      : new FileTools(process.cwd(), req.pageLimit);
    const exec = async () => {
      try {
        const output = await tools.fileCall(req.name, req.arguments);
        process.stdout.write(JSON.stringify({ id, ok: true, output }) + "\n");
      } catch (err) {
        process.stdout.write(JSON.stringify({ id, ok: false, error: err instanceof Error ? err.message : String(err) }) + "\n");
      }
    };
    inFlight++;
    const run = req.name === "edit"
      ? (editChain = editChain.then(exec, exec))
      : exec();
    void run.finally(() => {
      inFlight--;
      maybeFinish();
    });
  };

  for await (const chunk of Bun.stdin.stream()) {
    buf += dec.decode(chunk, { stream: true });
    let nl: number;
    while ((nl = buf.indexOf("\n", scanFrom)) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      scanFrom = 0;
      if (line) handle(line);
    }
    scanFrom = buf.length;
  }
  buf += dec.decode();
  const tail = buf.trim();
  if (tail) handle(tail);
  stdinClosed = true;
  maybeFinish();
  await done;
}
