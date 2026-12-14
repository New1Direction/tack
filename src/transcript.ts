import { createHash } from "node:crypto";
import { runNoteId } from "./run-note.ts";
import { reasoningChars } from "./thinking.ts";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { canonical } from "./paths.ts";
import { checkPath, wrapCommand, type SandboxSpec } from "./sandbox.ts";
import { appendTranscript, readTranscript, replaceTranscript, withTranscriptLock } from "./transcript-file.ts";
import { extname, resolve } from "node:path";
import type { ContentPart, ImageMediaType, ImagePart, Message, ProviderOutput, ToolCall, ToolResult } from "./types.ts";

export const IMAGE_PART_SYNTAX = `<image path="PATH_TO_IMAGE" />`;

const PIN_START = "=== PINNED TASK ===";
export const PIN_END = "=== END PINNED TASK ===";
export const HEADER_RE = /^=== (ASSISTANT|USER|TOOL_CALL|TOOL_RESULT|METER)(?: \[([^\]\n]*)\])? ===$/;
const IMAGE_TAG_RE = /<image\s+path="([^"]+)"\s*\/>/g;
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

const MIME: Record<string, ImageMediaType> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
};

type Kind = "ASSISTANT" | "USER" | "TOOL_CALL" | "TOOL_RESULT" | "METER" | "PREAMBLE";

/**
 * Lines inside a block that start with `===` (after any backslashes) get one extra
 * leading backslash, so content can never be mistaken for a block header.
 */
export function escapeBody(text: string): string {
  return text
    .split("\n")
    .map((l) => (/^\\*===/.test(l) ? "\\" + l : l))
    .join("\n");
}

export function unescapeBody(text: string): string {
  return text
    .split("\n")
    .map((l) => (/^\\+===/.test(l) ? l.slice(1) : l))
    .join("\n");
}

function headerLine(kind: Exclude<Kind, "PREAMBLE">, meta?: Record<string, string | boolean>): string {
  if (!meta) return `=== ${kind} ===`;
  const pairs = Object.entries(meta).map(([k, v]) => `${k}=${String(v).replace(/[\s\]]/g, "_")}`);
  return `=== ${kind} [${pairs.join(" ")}] ===`;
}

export function parseMeta(raw: string | undefined): Record<string, string> {
  const meta: Record<string, string> = {};
  if (!raw) return meta;
  for (const pair of raw.trim().split(/\s+/)) {
    const eq = pair.indexOf("=");
    if (eq > 0) meta[pair.slice(0, eq)] = pair.slice(eq + 1);
  }
  return meta;
}

/**
 * A log sequence belongs to one run. Derive its scope from the opening note so
 * existing resumed transcripts work without rewriting prior messages or IDs.
 * The current run keeps short IDs. Earlier ones use e.g. r3@<run-id>.
 */
export function resultRefs(text: string, headers: RegExpExecArray[], currentRun?: string): Map<number, string> {
  const refs = new Map<number, string>();
  const seen = new Set<string>();
  let source: string | undefined;
  for (const [i, h] of headers.entries()) {
    if (h[1] === "METER") source = runNoteId(text.slice(h.index, headers[i + 1]?.index)) ?? source;
    if (h[1] !== "TOOL_RESULT") continue;
    const { seq } = parseMeta(h[2]);
    if (!seq || !/^[1-9]\d*$/.test(seq)) continue;
    const ref = source && source !== currentRun ? seq + "@" + source : seq;
    if (seen.has(ref)) throw new Error("Ambiguous tool block r" + ref);
    seen.add(ref);
    refs.set(i, ref);
  }
  return refs;
}

export interface LoadResult {
  messages: Message[];
  /** Problems the runtime fixed while loading (re-pinned task, unpaired tool calls...). */
  repairs: string[];
}

function extendPrefix(prefix: string, { role, content, toolCalls, toolResults }: Message): string {
  return createHash("sha256").update(prefix).update(JSON.stringify([role, content, toolCalls, toolResults])).digest("hex");
}

/**
 * The agent's editable context. Plain text with block headers:
 *
 *   === PINNED TASK ===             (always restored to the original task)
 *   === ASSISTANT ===
 *   === TOOL_CALL [id=.. name=..] ===   (one line of JSON arguments)
 *   === TOOL_RESULT [id=.. name=.. error=..] ===
 *   === METER ===
 *   === USER ===                    (free notes; the agent may add these)
 */
export class Transcript {
  readonly path: string;
  private readonly task: string;
  private readonly workspace: string;
  private readonly providerOutputs = new Map<string, ProviderOutput>();
  private readonly imageCache = new Map<string, {
    dev: number; ino: number; size: number; mtimeMs: number; ctimeMs: number;
    mediaType: ImageMediaType; sandboxMode: string; base64: string;
  }>();
  private requestPrefix = "";
  /** Number of uncached image reads performed during this Transcript's lifetime. */
  imageReads = 0;

  /** `restore` is a checkpoint's text: the transcript is put back to exactly that instead of being created. */
  constructor(path: string, task: string, workspace: string, private readonly sandbox?: SandboxSpec, restore?: string) {
    this.path = path;
    this.task = task.trim();
    this.workspace = workspace;
    if (restore === undefined) writeFileSync(this.path, this.pinnedBlock(), { flag: "wx", mode: 0o600 });
    else withTranscriptLock(this.path, () => replaceTranscript(this.path, restore));
  }

  /** The key under which a reply's provider output (reasoning) is replayed, as appendAssistant would store it. */
  outputKey(text: string, calls: ToolCall[]): string {
    const content: ContentPart[] = text.trim() ? [{ type: "text", text: text.trim() }] : [];
    return extendPrefix(this.requestPrefix, { role: "assistant", content, toolCalls: calls });
  }

  /** Puts back reasoning saved before a crash, so the provider sees the same replayed reasoning. */
  restoreOutput(key: string, output: ProviderOutput): void {
    this.providerOutputs.set(key, output);
  }

  private pinnedBlock(): string {
    return `${PIN_START}\n${escapeBody(this.task)}\n${PIN_END}\n\n`;
  }

  bytes(): number {
    try {
      return statSync(this.path).size;
    } catch {
      return 0;
    }
  }

  /** Characters of reasoning Tack would replay from earlier turns. */
  storedReasoningChars(): number {
    let n = 0;
    for (const output of this.providerOutputs.values()) n += reasoningChars(output);
    return n;
  }

  /**
   * Stop replaying reasoning from every turn so far. Called only when a new user message starts a turn,
   * so the current tool loop keeps its reasoning. It never comes back, so the cached prefix stays stable.
   */
  dropStoredReasoning(): number {
    const n = this.storedReasoningChars();
    this.providerOutputs.clear();
    return n;
  }

  /**
   * Starts a resumed or branched run from a parent's transcript body (everything after its pinned task).
   * Only valid before anything else is appended.
   */
  seed(body: string): void {
    if (this.bytes() !== Buffer.byteLength(this.pinnedBlock())) throw new Error("seed must come before any other block");
    const trimmed = body.replace(/\s+$/, "");
    if (trimmed) this.append(`${trimmed}\n\n`);
  }

  appendUser(text: string): void {
    this.append(`${headerLine("USER")}\n${escapeBody(text)}\n\n`);
  }

  appendAssistant(text: string, calls: ToolCall[], providerOutput?: ProviderOutput): void {
    if (providerOutput && calls.length) this.providerOutputs.set(this.outputKey(text, calls), providerOutput);
    let chunk = "";
    if (text.trim()) chunk += `${headerLine("ASSISTANT")}\n${escapeBody(text.trim())}\n\n`;
    for (const c of calls) {
      chunk += `${headerLine("TOOL_CALL", { id: c.id, name: c.name })}\n${JSON.stringify(c.arguments)}\n\n`;
    }
    this.append(chunk);
  }

  appendResults(results: ToolResult[], meterLine: string, notes: string[] = []): void {
    let chunk = "";
    for (const r of results) {
      const body = r.content.length > 0 ? r.content : "(no output)";
      chunk += `${headerLine("TOOL_RESULT", { id: r.tool_call_id, name: r.name, error: r.is_error, ...(r.log_seq === undefined ? {} : { seq: String(r.log_seq) }) })}\n${escapeBody(body)}\n\n`;
    }
    const meter = [meterLine, ...notes.map((n) => `note: ${n}`)].join("\n");
    chunk += `${headerLine("METER")}\n${escapeBody(meter)}\n\n`;
    this.append(chunk);
  }

  /** Runtime notes between turns (e.g. repairs), as a METER block. */
  appendNotes(notes: string[]): void {
    if (notes.length) this.append(`${headerLine("METER")}\n${escapeBody(notes.map((n) => `note: ${n}`).join("\n"))}\n\n`);
  }

  private append(chunk: string): void {
    if (chunk) appendTranscript(this.path, chunk, this.pinnedBlock());
  }

  /** Re-pins the task, parses the agent's version of the transcript and returns API-safe messages. */
  load(): LoadResult {
    const repairs: string[] = [];
    const body = withTranscriptLock(this.path, () => {
      const raw = existsSync(this.path) ? readTranscript(this.path) : "";
      const lines = raw.split("\n");

      const endIdx = lines.indexOf(PIN_END);
      let bodyLines: string[];
      if (endIdx === -1) {
        bodyLines = lines[0] === PIN_START ? lines.slice(1) : lines;
        if (raw.trim().length > 0) repairs.push("pinned task block was removed; restored");
      } else {
        bodyLines = lines.slice(endIdx + 1);
        const pinned = this.pinnedBlock();
        const expectedHead = pinned.slice(0, pinned.indexOf(PIN_END) + PIN_END.length);
        if (lines.slice(0, endIdx + 1).join("\n") !== expectedHead) repairs.push("pinned task was edited; restored");
      }
      const body = bodyLines.join("\n").replace(/^\s+/, "");
      const normalized = this.pinnedBlock() + body;
      if (normalized !== raw) replaceTranscript(this.path, normalized);
      return body;
    });

    // Split body into blocks.
    type Block = { kind: Kind; meta: Record<string, string>; text: string };
    const blocks: Block[] = [];
    let cur: { kind: Kind; meta: Record<string, string>; lines: string[] } = { kind: "PREAMBLE", meta: {}, lines: [] };
    const flush = () => {
      const text = unescapeBody(cur.lines.join("\n")).trim();
      if (text || cur.kind === "TOOL_CALL" || cur.kind === "TOOL_RESULT") blocks.push({ kind: cur.kind, meta: cur.meta, text });
    };
    for (const line of body.split("\n")) {
      const m = HEADER_RE.exec(line);
      if (m) {
        flush();
        cur = { kind: m[1] as Kind, meta: parseMeta(m[2]), lines: [] };
      } else {
        cur.lines.push(line);
      }
    }
    flush();

    const messages: Message[] = [{ role: "user", content: this.hydrate(this.task) }];
    let pending: ContentPart[] = [];

    const userMsg = (): Message => {
      const last = messages[messages.length - 1];
      const m = last && last.role === "user" ? last : { role: "user" as const, content: [] as ContentPart[] };
      if (m !== last) messages.push(m);
      if (pending.length) {
        m.content.push(...pending);
        pending = [];
      }
      return m;
    };
    const assistantMsg = (): Message => {
      const last = messages[messages.length - 1];
      if (last && last.role === "assistant") return last;
      const m: Message = { role: "assistant", content: [] };
      messages.push(m);
      return m;
    };

    for (const b of blocks) {
      switch (b.kind) {
        case "ASSISTANT": {
          assistantMsg().content.push({ type: "text", text: b.text });
          // Images cannot sit in assistant turns; show them in the next user turn.
          pending.push(...this.imagesOnly(b.text));
          break;
        }
        case "TOOL_CALL": {
          const id = b.meta.id ?? "";
          const name = b.meta.name ?? "";
          pending.push(...this.imagesOnly(b.text));
          const stripped = b.text.replace(IMAGE_TAG_RE, "").trim();
          const nl = stripped.indexOf("\n");
          const first = nl === -1 ? stripped : stripped.slice(0, nl);
          const rest = nl === -1 ? "" : stripped.slice(nl + 1).trim();
          let args: Record<string, unknown> | null = null;
          try {
            const parsed = JSON.parse(first || "{}");
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) args = parsed;
          } catch {
            args = null;
          }
          if (!id || !name || args === null) {
            assistantMsg().content.push({ type: "text", text: `[unparseable tool call ${name || "?"}]: ${b.text}` });
            repairs.push(`tool call ${id || "?"} could not be parsed; kept as text`);
            break;
          }
          const a = assistantMsg();
          a.toolCalls = [...(a.toolCalls ?? []), { id, name, arguments: args }];
          if (rest) pending.push({ type: "text", text: rest });
          break;
        }
        case "TOOL_RESULT": {
          const u = userMsg();
          u.toolResults = [
            ...(u.toolResults ?? []),
            { tool_call_id: b.meta.id ?? "", name: b.meta.name ?? "", content: b.text || "(no output)", is_error: b.meta.error === "true" },
          ];
          u.content.push(...this.imagesOnly(b.text));
          break;
        }
        case "METER":
          userMsg().content.push(...this.hydrate(`[meter]\n${b.text}`));
          break;
        case "USER":
        case "PREAMBLE":
          userMsg().content.push(...this.hydrate(b.text));
          break;
      }
    }
    if (pending.length) userMsg();

    const fixed = sanitize(messages, repairs);
    // Edits invalidate reasoning from the first changed message onward, including changed images.
    let prefix = "";
    for (const message of fixed) {
      prefix = extendPrefix(prefix, message);
      const original = this.providerOutputs.get(prefix);
      if (original) message.providerOutput = original;
    }
    this.requestPrefix = prefix;
    return { messages: fixed, repairs };
  }

  private hydrate(text: string): ContentPart[] {
    const parts: ContentPart[] = [];
    let last = 0;
    for (const m of text.matchAll(IMAGE_TAG_RE)) {
      const idx = m.index ?? 0;
      const before = text.slice(last, idx);
      if (before.trim()) parts.push({ type: "text", text: before });
      parts.push(this.loadImage(m[1]!));
      last = idx + m[0].length;
    }
    const tail = text.slice(last);
    if (tail.trim()) parts.push({ type: "text", text: tail });
    return parts;
  }

  private imagesOnly(text: string): ContentPart[] {
    return [...text.matchAll(IMAGE_TAG_RE)].map((m) => this.loadImage(m[1]!));
  }

  private loadImage(rawPath: string): ImagePart | { type: "text"; text: string } {
    return this.readImage(rawPath);
  }

  /** Reads under the same rules as the read tool: private Tack state is refused, and with the sandbox on the read goes through it. */
  private readImage(rawPath: string): ImagePart | { type: "text"; text: string } {
    const full = resolve(this.workspace, rawPath);
    const mediaType = MIME[extname(full).toLowerCase()];
    if (!mediaType) return { type: "text", text: `[image not shown: ${rawPath} is not png/jpeg/webp/gif]` };
    let checked: string;
    let st: ReturnType<typeof statSync>;
    try {
      checked = this.sandbox ? checkPath(this.sandbox, full) : canonical(full);
      st = statSync(checked);
    } catch {
      return { type: "text", text: `[image not shown: ${rawPath} not found]` };
    }
    const size = st.size;
    if (size > MAX_IMAGE_BYTES) {
      return { type: "text", text: `[image not shown: ${rawPath} is ${size} bytes; limit is ${MAX_IMAGE_BYTES}. Downscale it first.]` };
    }
    const sandboxMode = this.sandbox?.mode ?? "none";
    const cached = this.imageCache.get(checked);
    if (cached && cached.dev === st.dev && cached.ino === st.ino && cached.size === size
        && cached.mtimeMs === st.mtimeMs && cached.ctimeMs === st.ctimeMs
        && cached.mediaType === mediaType && cached.sandboxMode === sandboxMode) {
      return { type: "image", mediaType, base64: cached.base64, path: full };
    }
    let raw: Buffer;
    if (this.sandbox && this.sandbox.mode !== "none") {
      const [cmd, ...args] = wrapCommand(this.sandbox, ["/bin/cat", full]);
      const proc = spawnSync(cmd!, args, { maxBuffer: MAX_IMAGE_BYTES, timeout: 3000 });
      if (proc.status !== 0 || proc.error) return { type: "text", text: `[image not shown: ${rawPath} inaccessible]` };
      raw = proc.stdout;
    } else {
      raw = readFileSync(checked);
    }
    this.imageReads++;
    // Only real images of the named type: the extension alone proves nothing.
    if (sniffImage(raw) !== mediaType) {
      return { type: "text", text: `[image not shown: ${rawPath} is not a ${mediaType} file]` };
    }
    const base64 = raw.toString("base64");
    if (this.imageCache.size >= 64) {
      const oldest = this.imageCache.keys().next().value;
      if (oldest !== undefined) this.imageCache.delete(oldest);
    }
    this.imageCache.set(checked, {
      dev: st.dev, ino: st.ino, size, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs,
      mediaType, sandboxMode, base64,
    });
    return { type: "image", mediaType, base64, path: full };
  }
}

function hasBody(m: Message): boolean {
  return (
    m.content.some((p) => p.type === "image" || p.text.trim().length > 0) ||
    (m.toolCalls?.length ?? 0) > 0 ||
    (m.toolResults?.length ?? 0) > 0
  );
}

function mergeAdjacent(messages: Message[]): Message[] {
  const out: Message[] = [];
  for (const m of messages) {
    if (!hasBody(m)) continue;
    const last = out[out.length - 1];
    if (last && last.role === m.role) {
      last.content.push(...m.content);
      if (m.toolCalls?.length) last.toolCalls = [...(last.toolCalls ?? []), ...m.toolCalls];
      if (m.toolResults?.length) last.toolResults = [...(last.toolResults ?? []), ...m.toolResults];
    } else {
      out.push({
        role: m.role,
        content: [...m.content],
        toolCalls: m.toolCalls ? [...m.toolCalls] : undefined,
        toolResults: m.toolResults ? [...m.toolResults] : undefined,
      });
    }
  }
  return out;
}

/**
 * Enforces what every provider API requires, whatever the agent did to the transcript:
 * roles alternate starting with user; each tool call is answered in the very next
 * message and each result answers a call in the message right before it; the last
 * message is from the user. Anything that breaks these rules is kept as plain text.
 */
export function sanitize(input: Message[], repairs: string[] = []): Message[] {
  let messages = mergeAdjacent(input);

  for (let i = 0; i < messages.length; i++) {
    const m = messages[i]!;
    if (m.role === "assistant" && m.toolCalls?.length) {
      const next = messages[i + 1];
      const answered = new Set(next?.role === "user" ? (next.toolResults ?? []).map((r) => r.tool_call_id) : []);
      const seen = new Set<string>();
      const keep: ToolCall[] = [];
      for (const c of m.toolCalls) {
        if (answered.has(c.id) && !seen.has(c.id)) {
          keep.push(c);
          seen.add(c.id);
        } else {
          m.content.push({ type: "text", text: `[tool call without a result: ${c.name} ${JSON.stringify(c.arguments)}]` });
          repairs.push(`tool call ${c.id} has no result; kept as text`);
        }
      }
      m.toolCalls = keep.length ? keep : undefined;
    }
    if (m.role === "user" && m.toolResults?.length) {
      const prev = messages[i - 1];
      const calls = new Set(prev?.role === "assistant" ? (prev.toolCalls ?? []).map((c) => c.id) : []);
      const seen = new Set<string>();
      const keep: ToolResult[] = [];
      const orphans: ContentPart[] = [];
      for (const r of m.toolResults) {
        if (calls.has(r.tool_call_id) && !seen.has(r.tool_call_id)) {
          keep.push(r);
          seen.add(r.tool_call_id);
        } else {
          orphans.push({ type: "text", text: `[tool result without its call: ${r.name}]\n${r.content}` });
          repairs.push(`tool result ${r.tool_call_id || "?"} has no matching call; kept as text`);
        }
      }
      m.toolResults = keep.length ? keep : undefined;
      m.content.unshift(...orphans);
    }
  }

  messages = mergeAdjacent(messages);
  if (messages[0]?.role !== "user") messages.unshift({ role: "user", content: [{ type: "text", text: "(task missing)" }] });
  if (messages[messages.length - 1]?.role !== "user") {
    messages.push({ role: "user", content: [{ type: "text", text: "[runtime] Continue." }] });
  }
  return messages;
}

/** The media type a file's first bytes show, or undefined. */
export function sniffImage(b: Buffer): ImageMediaType | undefined {
  if (b.length >= 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b.length >= 6 && /^GIF8[79]a$/.test(b.subarray(0, 6).toString("latin1"))) return "image/gif";
  if (b.length >= 12 && b.subarray(0, 4).toString("latin1") === "RIFF" && b.subarray(8, 12).toString("latin1") === "WEBP") return "image/webp";
  return undefined;
}
