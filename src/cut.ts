import { constants, mkdirSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { requestsDir } from "./sandbox.ts";
import type { PendingCut } from "./cache-policy.ts";
import { basename, dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { HEADER_RE, PIN_END, parseMeta, resultRefs, unescapeBody } from "./transcript.ts";
import { readRegularFile, readTranscript, replaceTranscript, withRegularFile, withTranscriptLock } from "./transcript-file.ts";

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
  const refs = resultRefs(text, matches, basename(dirname(path)));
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
        // Pair each call with its own following result. Providers can reuse call IDs.
        const seq = kind === "TOOL_RESULT" ? refs.get(i) : seqById.get(meta.id);
        if (kind === "TOOL_RESULT" && seq) seqById.set(meta.id, seq);
        else seqById.delete(meta.id);
        found.push({ kind, id: meta.id, tool: meta.name, seq, start, end, suffixTokens: Math.ceil(suffixBytes / 4) });
      }
    }
    suffixBytes += Buffer.byteLength(text.slice(m.index, next));
    next = m.index;
  }
  // Old transcripts lack seq headers. Only consult their journal if a completed result needs one.
  if (found.some(b => b.kind === "TOOL_RESULT" && !b.seq)) {
    seqById.clear();
    const journal = join(dirname(path), "log", "execution.log.jsonl");
    if (existsSync(journal)) for (const line of readFileSync(journal, "utf8").trimEnd().split("\n")) {
      if (!line) continue;
      const e = JSON.parse(line);
      if (e.event === "tool_exec" && Number.isSafeInteger(e.seq)) seqById.set(e.id, String(e.seq));
    }
    for (const b of found) b.seq ??= seqById.get(b.id);
  }
  return found.reverse().filter(b => b.seq);
}

const blockId = (b: Block) => (b.kind === "TOOL_CALL" ? "c" : "r") + b.seq;
const stub = (length: number, seq: string) => `[cut: ${length} chars; full output at log seq=${seq}]`;
const isStub = (s: string) => /^\[cut: \d+ chars; full output at log seq=\d+(?:@[A-Za-z0-9_-]+)?\]$/.test(s);

function shorten(b: Block, body: string): string {
  if (b.kind === "TOOL_RESULT") {
    const replacement = stub(unescapeBody(body).length, b.seq!);
    return isStub(body) || Buffer.byteLength(replacement) >= Buffer.byteLength(body) ? body : replacement;
  }
  const nl = body.indexOf("\n");
  const args = JSON.parse(nl === -1 ? body : body.slice(0, nl));
  if (!args || typeof args !== "object" || Array.isArray(args)) throw new Error("Invalid tool arguments for " + blockId(b));
  let changed = false;
  for (const [key, value] of Object.entries(args)) {
    if (typeof value !== "string" || isStub(value)) continue;
    const replacement = stub(value.length, b.seq!);
    if (Buffer.byteLength(JSON.stringify(value)) <= Buffer.byteLength(JSON.stringify(replacement))) continue;
    args[key] = replacement;
    changed = true;
  }
  if (!changed) return body;
  const replacement = JSON.stringify(args) + (nl === -1 ? "" : body.slice(nl));
  return Buffer.byteLength(replacement) < Buffer.byteLength(body) ? replacement : body;
}

export interface BlockSize { id: string; tool: string; chars: number; removedTokens: number; afterTokens: number }

/** Estimate only bytes actually removed, including JSON escapes and pointer overhead. */
function savings(b: Block, text: string): BlockSize[] {
  const body = text.slice(b.start, b.end);
  const removed = Buffer.byteLength(body) - Buffer.byteLength(shorten(b, body));
  return removed > 0 ? [{ id: blockId(b), tool: b.tool, chars: body.length, removedTokens: tokensOf(removed), afterTokens: b.suffixTokens }] : [];
}

/** Inherited blocks predate this run and count as turn zero. */
export function largestBlocks(path: string, n: number, include: (seq: number) => boolean = () => true): BlockSize[] {
  const text = readTranscript(path);
  return blocks(text, path)
    .filter(b => include(b.seq!.includes("@") ? 0 : Number(b.seq)))
    .flatMap(b => savings(b, text))
    .sort((x, y) => y.removedTokens - x.removedTokens || y.chars - x.chars)
    .slice(0, n);
}

const HELP = `tack cut [--transcript FILE] --list | ID...
List completed tool blocks or shorten their bodies. cN selects arguments, rN selects output.
Use the listed rN@RUN or cN@RUN for blocks inherited from earlier runs.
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
  if (values.list) {
    return withTranscriptLock(path, () => {
      const rows = blocks(readTranscript(path), path).map(b => [blockId(b), b.tool, b.end - b.start, b.seq, b.suffixTokens].join("\t"));
      return ["id\ttool\tchars\tseq\tafter_tokens_est", ...rows].join("\n") + "\n";
    });
  }
  // Inside a run the harness decides when each cut applies, from prices it read at startup.
  if (env.TACK_CUT_QUEUE) return requestCuts(path, ids, env.TACK_CUT_QUEUE);
  return `cut ${cutBlocks(path, ids, false).length} block(s)\n`;
}

/** Cuts the given blocks in one rewrite and returns the IDs it changed. Unknown IDs throw, or are skipped when `skipUnknown`. */
function cutBlocks(path: string, ids: readonly string[], skipUnknown: boolean): string[] {
  return withTranscriptLock(path, () => {
    const text = readTranscript(path);
    const available = blocks(text, path);
    const byId = new Map(available.map(b => [blockId(b), b]));
    const selected = new Set<Block>();
    for (const id of ids) {
      const b = byId.get(id);
      if (b) selected.add(b);
      else if (!skipUnknown) throw new Error("Unknown block ID: " + id);
    }
    let cursor = 0;
    const chunks: string[] = [], changed: string[] = [];
    for (const b of available) {
      if (!selected.has(b)) continue;
      const original = text.slice(b.start, b.end);
      const replacement = shorten(b, original);
      if (replacement === original) continue;
      chunks.push(text.slice(cursor, b.start), replacement);
      cursor = b.end;
      changed.push(blockId(b));
    }
    if (changed.length) replaceTranscript(path, chunks.join("") + text.slice(cursor));
    return changed;
  });
}

/** Checks the IDs exist, then records them for the harness. */
function requestCuts(path: string, ids: readonly string[], queue: string): string {
  const known = withTranscriptLock(path, () => new Set(blocks(readTranscript(path), path).map(blockId)));
  const unknown = ids.find(id => !known.has(id));
  if (unknown) throw new Error("Unknown block ID: " + unknown);
  mkdirSync(dirname(queue), { recursive: true, mode: 0o700 });
  withRegularFile(queue, constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND,
    fd => writeFileSync(fd, ids.join("\n") + "\n"));
  return `requested ${ids.length} cut(s). Before your next turn Tack applies each cut that pays for itself now ` +
    "(the tokens it removes, re-read every turn, cost more than rewriting the cached prompt after it). " +
    "The rest wait for the next task or an expired cache. Nothing is lost either way.\n";
}

/** Where cut requests wait: beside the transcript, in the run folder the sandbox lets the run write. */
export const cutQueuePath = (logDir: string) => join(requestsDir(logDir), "cut-queue");

export const tokensOf = (bytes: number) => Math.ceil(bytes / 4);

/** The queued cuts that can still be made, with their sizes. IDs already cut or gone are dropped. */
export function queuedCuts(queue: string, transcriptPath: string): PendingCut[] {
  if (!existsSync(queue)) return [];
  const ids = new Set(readRegularFile(queue).split("\n").filter(Boolean));
  const path = resolve(transcriptPath);
  return withTranscriptLock(path, () => {
    const text = readTranscript(path);
    return blocks(text, path)
      .filter(b => ids.has(blockId(b)))
      .flatMap(b => savings(b, text));
  });
}

/** Cuts the given blocks now. Returns the IDs it changed; unknown or already-cut IDs are skipped. */
export function applyCuts(transcriptPath: string, ids: readonly string[]): string[] {
  return ids.length ? cutBlocks(resolve(transcriptPath), ids, true) : [];
}

/** Replaces the queue with the given IDs, or removes it when there are none. */
export function setQueue(queue: string, ids: readonly string[]): void {
  if (ids.length) replaceTranscript(queue, ids.join("\n") + "\n");
  else rmSync(queue, { force: true });
}
