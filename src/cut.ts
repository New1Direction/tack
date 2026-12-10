import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { HEADER_RE, PIN_END, parseMeta, unescapeBody } from "./transcript.ts";
import { readTranscript, replaceTranscript, withTranscriptLock } from "./transcript-file.ts";

interface Block {
  kind: "TOOL_CALL" | "TOOL_RESULT";
  id: string;
  tool: string;
  seq?: string;
  start: number;
  end: number;
  suffixTokens: number;
}

function blocks(text: string, path: string): Block[] {
  const pin = /^=== END PINNED TASK ===$/m.exec(text);
  if (!text.startsWith("=== PINNED TASK ===\n") || !pin) throw new Error("Invalid pinned task boundary");
  const headers = new RegExp(HEADER_RE.source, "gm");
  headers.lastIndex = pin.index + PIN_END.length;
  const matches = [...text.matchAll(headers)];
  const found: Block[] = [];
  const seqById = new Map<string, string>();
  let next = text.length, suffixBytes = 0;
  for (let i = matches.length - 1; i >= 0; i--) {
    const m = matches[i]!;
    const kind = m[1];
    if (kind === "TOOL_CALL" || kind === "TOOL_RESULT") {
      const meta = parseMeta(m[2]);
      const start = Math.min(next, m.index + m[0].length + 1);
      // Only remove the transcript's own two delimiter newlines.
      const end = Math.max(start, next - (text.slice(start, next).endsWith("\n\n") ? 2 : 0));
      if (meta.id && meta.name) {
        if (kind === "TOOL_RESULT" && /^[1-9]\d*$/.test(meta.seq ?? "")) seqById.set(meta.id, meta.seq!);
        found.push({ kind, id: meta.id, tool: meta.name, start, end, suffixTokens: Math.ceil(suffixBytes / 4) });
      }
    }
    suffixBytes += Buffer.byteLength(text.slice(m.index, next));
    next = m.index;
  }
  // Old transcripts lack seq headers. Only consult their journal if a completed result needs one.
  if (found.some(b => b.kind === "TOOL_RESULT" && !seqById.has(b.id))) {
    const journal = join(dirname(path), "log", "execution.log.jsonl");
    if (existsSync(journal)) for (const line of readFileSync(journal, "utf8").trimEnd().split("\n")) {
      if (!line) continue;
      const e = JSON.parse(line);
      if (e.event === "tool_exec" && Number.isSafeInteger(e.seq)) seqById.set(e.id, String(e.seq));
    }
  }
  for (const b of found) b.seq = seqById.get(b.id);
  return found.reverse().filter(b => b.seq);
}

const blockId = (b: Block) => (b.kind === "TOOL_CALL" ? "c" : "r") + b.seq;
const stub = (length: number, seq: string) => `[cut: ${length} chars; full output at log seq=${seq}]`;
const isStub = (s: string) => /^\[cut: \d+ chars; full output at log seq=\d+\]$/.test(s);

function shorten(b: Block, body: string): string {
  if (b.kind === "TOOL_RESULT") return isStub(body) ? body : stub(unescapeBody(body).length, b.seq!);
  const nl = body.indexOf("\n");
  const args = JSON.parse(nl === -1 ? body : body.slice(0, nl));
  if (!args || typeof args !== "object" || Array.isArray(args)) throw new Error("Invalid tool arguments for " + blockId(b));
  let changed = false;
  for (const [key, value] of Object.entries(args)) {
    if (typeof value !== "string" || isStub(value)) continue;
    const replacement = stub(value.length, b.seq!);
    if (value.length <= replacement.length) continue;
    args[key] = replacement;
    changed = true;
  }
  return changed ? JSON.stringify(args) + (nl === -1 ? "" : body.slice(nl)) : body;
}

export interface BlockSize { id: string; tool: string; chars: number }

/** The n largest tool blocks that can still be cut, biggest first, optionally only those whose log seq passes `include`. */
export function largestBlocks(path: string, n: number, include: (seq: number) => boolean = () => true): BlockSize[] {
  const text = readTranscript(path);
  return blocks(text, path)
    .filter(b => include(Number(b.seq)))
    .map(b => ({ b, body: text.slice(b.start, b.end) }))
    .filter(({ b, body }) => shorten(b, body) !== body)
    .map(({ b, body }) => ({ id: blockId(b), tool: b.tool, chars: body.length }))
    .sort((x, y) => y.chars - x.chars)
    .slice(0, n);
}

const HELP = `tack cut [--transcript FILE] --list | ID...
List completed tool blocks or shorten their bodies. cN selects arguments, rN selects output.
after_tokens_est estimates transcript text after the block at four UTF-8 bytes per token.
Examples
  "$TACK_BIN" cut --list
  "$TACK_BIN" cut c12 r12 r19
  tack cut --transcript .harness/runs/RUN/transcript.md --list
`;

export function cutCommand(argv: string[], env = process.env): string {
  const { values, positionals: ids } = parseArgs({ args: argv, allowPositionals: true, options: {
    list: { type: "boolean" }, transcript: { type: "string" }, help: { type: "boolean", short: "h" },
  } });
  if (values.help) return HELP;
  if (env.TACK_CUT === "off") throw new Error("cut is disabled for this run");
  const file = values.transcript ?? env.TACK_TRANSCRIPT;
  if (!file) throw new Error("Set TACK_TRANSCRIPT or supply --transcript FILE");
  if (values.list ? ids.length : !ids.length) throw new Error("Use tack cut --list or tack cut ID...");
  const path = resolve(file);
  return withTranscriptLock(path, () => {
    const text = readTranscript(path);
    const available = blocks(text, path);
    if (values.list) {
      const rows = available.map(b => [blockId(b), b.tool, b.end - b.start, b.seq, b.suffixTokens].join("\t"));
      return ["id\ttool\tchars\tseq\tafter_tokens_est", ...rows].join("\n") + "\n";
    }
    const byId = new Map(available.map(b => [blockId(b), b]));
    const selected = new Set<Block>();
    for (const id of ids) {
      const b = byId.get(id);
      if (!b) throw new Error("Unknown block ID: " + id);
      selected.add(b);
    }
    let cursor = 0, count = 0;
    const chunks: string[] = [];
    for (const b of available) {
      if (!selected.has(b)) continue;
      const original = text.slice(b.start, b.end);
      const replacement = shorten(b, original);
      if (replacement === original) continue;
      chunks.push(text.slice(cursor, b.start), replacement);
      cursor = b.end;
      count++;
    }
    if (count) replaceTranscript(path, chunks.join("") + text.slice(cursor));
    return `cut ${count} block(s)\n`;
  });
}
