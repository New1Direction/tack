/**
 * Automatic summarizing ("compaction"), the context strategy most harnesses use:
 * once context passes a threshold, older turns are replaced by a model-written
 * summary and the most recent turns are kept as they are. Tack offers it as an
 * alternative to letting the model cut its own context, so the two can be compared.
 */
import { isRunNoteBlock } from "./run-note.ts";
import { escapeBody, HEADER_RE, PIN_END } from "./transcript.ts";
import { readTranscript, replaceTranscript, withTranscriptLock } from "./transcript-file.ts";

/** Recent context kept verbatim at most, as in pi's default (keepRecentTokens 20k). */
export const KEEP_RECENT_TOKENS = 20_000;
/**
 * Tokens to keep verbatim when summarizing at `compactAt`. Pi summarizes near a full
 * window, where 20k is small. At a low threshold, keeping 20k leaves almost no room,
 * so it summarized again every few turns (seen live: 5 summaries in 17 turns at 40k).
 * A quarter of the threshold leaves about three quarters of it to grow into.
 */
export function keepRecentTokens(compactAt: number): number {
  return Math.min(KEEP_RECENT_TOKENS, Math.floor(compactAt / 4));
}
/** The same four-bytes-per-token estimate the cut command uses. */
export const BYTES_PER_TOKEN = 4;

export const SUMMARY_PROMPT = `You summarize the earlier part of a coding agent's working transcript so the agent can continue without it. The original text will not be shown again.
Write a concise but complete summary covering: the goal and its constraints; what has been done and what was verified; every fact needed later, kept exact (file paths, identifiers, numbers, error messages, data values); decisions made and why; what remains to do.
Output only the summary.`;

const SUMMARY_HEADER = "=== USER ===\n[runtime] Earlier work in this run was summarized to save room:\n";

export interface Split {
  pinned: string;
  /** Rounds to summarize. */
  head: string;
  /** Recent rounds kept verbatim; always starts at a model turn. */
  tail: string;
  /** The latest run note from the head, kept word for word so the run's file paths survive. */
  note: string;
}

/**
 * Splits the transcript at the start of a round (after a meter or a chat reply), so a
 * tool call is never separated from its result. Keeps the most recent rounds that
 * fit in keepBytes, but always at least the last round. Null if there is only one round.
 */
export function splitForCompaction(text: string, keepBytes: number): Split | null {
  const pinEnd = text.indexOf(PIN_END);
  if (pinEnd === -1) return null;
  const bodyStart = text.indexOf("\n", pinEnd) + 1;
  const start = bodyStart + (/^\n*/.exec(text.slice(bodyStart))?.[0].length ?? 0);
  const headers = [...text.matchAll(new RegExp(HEADER_RE.source, "gm"))].filter(m => m.index! >= start);
  const blockEnd = (i: number) => headers[i + 1]?.index ?? text.length;
  const isNote = (i: number) => headers[i]![1] === "METER" && isRunNoteBlock(text.slice(headers[i]!.index!, blockEnd(i)));
  const boundaries: number[] = [];
  let work = false;
  for (let i = 1; i < headers.length; i++) {
    if (!isNote(i - 1)) work = true;
    const prev = headers[i - 1]![1], next = headers[i]![1];
    if (work && ((prev === "METER" && next !== "METER") || (prev === "ASSISTANT" && next === "USER"))) {
      boundaries.push(headers[i]!.index!);
    }
  }
  if (!boundaries.length) return null;
  const cut = boundaries.find(b => Buffer.byteLength(text.slice(b)) <= keepBytes) ?? boundaries.at(-1)!;
  const notes = headers.map((_, i) => i).filter((i) => headers[i]!.index! < cut && isNote(i));
  const last = notes.at(-1);
  const note = last === undefined ? "" : text.slice(headers[last]!.index!, Math.min(blockEnd(last), cut));
  return { pinned: text.slice(0, start), head: text.slice(start, cut), tail: text.slice(cut), note };
}

export interface CompactionResult {
  removedChars: number;
  keptChars: number;
  summary: string;
}

/**
 * Summarizes the older rounds of the transcript and replaces them with one block.
 * Returns null when there is nothing to compact, or when the transcript changed
 * while the summary was being written (the change wins; nothing is replaced).
 */
export async function compactTranscript(path: string, keepBytes: number,
  summarize: (head: string) => Promise<string>): Promise<CompactionResult | null> {
  const before = readTranscript(path);
  const split = splitForCompaction(before, keepBytes);
  if (!split) return null;
  const summary = (await summarize(split.head)).trim();
  if (!summary) throw new Error("summary was empty");
  return withTranscriptLock(path, () => {
    if (readTranscript(path) !== before) return null;
    replaceTranscript(path, `${split.pinned}${SUMMARY_HEADER}${escapeBody(summary)}\n\n${split.note}${split.tail}`);
    return { removedChars: split.head.length, keptChars: split.tail.length, summary };
  });
}
