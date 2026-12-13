/**
 * Sessions: continue (resume) or branch a past run.
 *
 * A resumed or branched run is a new run. Its transcript starts as a copy of the parent's,
 * whole or up to a branch point, and the parent's run folder and sealed log are never changed.
 * The new run's run_start records the parent's run ID, the parent log's final hash and the branch
 * point, so `tack verify` can check the whole chain back to the first run.
 */
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { ExecutionLog } from "./log.ts";
import { recoveryDir } from "./journal.ts";
import { lockFree } from "./durable.ts";
import { recoveryStatus } from "./recover.ts";
import { canonical, within } from "./paths.ts";
import { HEADER_RE, resultRefs, PIN_END, unescapeBody } from "./transcript.ts";

type Entry = Record<string, unknown>;

export interface ParentRun {
  runId: string;
  runDir: string;
  logPath: string;
  transcriptPath: string;
  provider?: string;
  model?: string;
  /** A terminal reply that older versions could hide by immediately closing the chat. */
  limitReply?: string;
  /** The parent's pinned task, which the new run keeps. */
  task: string;
  /** Hash of the parent log's last entry. */
  logHash: string;
}

export interface Session {
  parent: ParentRun;
  /** Log sequence, qualified by the source run for inherited calls. Null for a resume. */
  at: number | string | null;
  /** The parent's transcript after the pinned task, as copied. */
  body: string;
  bodySha256: string;
}

/** What the new run records about its parent in run_start. */
export function parentRecord(s: Session): Entry {
  return { run_id: s.parent.runId, log_hash: s.parent.logHash, at: s.at, transcript_sha256: s.bodySha256 };
}

export const runsDir = (workspace: string) => join(workspace, ".harness", "runs");

function readEntries(logPath: string): Entry[] {
  return readFileSync(logPath, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Entry);
}

/** Run folders in a workspace, oldest first (run IDs start with an ISO timestamp). */
export function runIds(workspace: string): string[] {
  const dir = runsDir(workspace);
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((d) => existsSync(join(dir, d, "log", "execution.log.jsonl"))).sort();
}

/**
 * Finds a run by "last", a full run ID, a unique prefix or the end of an ID, or a path to its folder.
 * A path must still be a run folder inside this workspace.
 */
export function resolveRun(workspace: string, ref: string): string {
  const dir = runsDir(workspace);
  const ids = runIds(workspace);
  if (ref === "last") {
    const id = ids.at(-1);
    if (!id) throw new Error("No runs in this workspace yet");
    return join(dir, id);
  }
  if (ref.includes("/")) {
    const path = canonical(resolve(ref));
    if (!within(canonical(dir), path) || !ids.includes(basename(path))) throw new Error(`${ref} is not a run folder in ${dir}`);
    return path;
  }
  const hits = ids.filter((id) => id === ref || id.startsWith(ref) || id.endsWith(ref));
  if (hits.length === 1) return join(dir, hits[0]!);
  throw new Error(hits.length ? `${ref} matches ${hits.length} runs; give more of the ID` : `No run ${ref} in ${dir}; tack runs lists them`);
}

/** Checks the parent's sealed log and reads what a new run needs from it. Refuses a log that does not verify. */
export function loadParent(runDir: string, store?: string): ParentRun {
  const logPath = join(runDir, "log", "execution.log.jsonl");
  const transcriptPath = join(runDir, "transcript.md");
  const check = ExecutionLog.verifyFile(logPath, { store });
  if (!check.ok) throw new Error(`Cannot continue run ${basename(runDir)}: its log does not verify (${check.error})`);
  if (!existsSync(transcriptPath)) throw new Error(`Run ${basename(runDir)} has no transcript`);
  const entries = readEntries(logPath);
  const start = entries[0];
  if (start?.event !== "run_start" || typeof start.task !== "string") throw new Error(`Run ${basename(runDir)} has no run_start entry`);
  const last = entries.findLast(e => e.event === "model_change") ?? start;
  const end = entries.at(-1), reply = entries.at(-2);
  const limitReply = end?.event === "run_end" && end.reason === "max_turns" &&
    reply?.event === "model_turn" && Array.isArray(reply.tool_calls) && !reply.tool_calls.length &&
    typeof reply.text === "string" ? reply.text.trim() : undefined;
  return { runId: basename(runDir), runDir, logPath, transcriptPath, task: start.task, logHash: String(entries.at(-1)!.hash),
    limitReply,
    provider: typeof last.provider === "string" ? last.provider : undefined,
    model: typeof last.model === "string" ? last.model : undefined };
}

/** The transcript after the pinned task. */
function transcriptBody(transcriptPath: string): string {
  const text = readFileSync(transcriptPath, "utf8");
  const end = text.indexOf(`\n${PIN_END}\n`);
  if (!text.startsWith("=== PINNED TASK ===\n") || end === -1) throw new Error("Invalid pinned task boundary");
  return text.slice(end + PIN_END.length + 2).replace(/^\n+/, "");
}

/** Blocks that start a new turn. TOOL_RESULT and METER blocks belong to the turn before them. */
const TURN_START = new Set(["ASSISTANT", "USER", "TOOL_CALL"]);

/**
 * Keeps everything up to the end of the turn that ran tool call `seq` (its log sequence number, the N in cN or rN).
 * Cutting at a turn's end means no tool call is ever left without its result.
 */
export function cutAtTurn(body: string, seq: number | string, currentRun?: string): string {
  const headers = [...body.matchAll(new RegExp(HEADER_RE.source, "gm"))];
  const refs = resultRefs(body, headers, currentRun);
  const i = headers.findIndex((_, index) => refs.get(index) === String(seq));
  if (i === -1) throw new Error(`No tool result r${seq} in that run's transcript; tack cut --list in the run shows block IDs`);
  const next = headers.slice(i + 1).find((m) => TURN_START.has(m[1]!));
  return next ? body.slice(0, next.index) : body;
}

/** Parse local or run-qualified branch points, including c12 and r12@RUN. */
export function parseBranchPoint(at: string): number | string {
  const m = /^[cr]?([1-9]\d*(?:@[A-Za-z0-9_-]+)?)$/.exec(at.trim());
  if (!m) throw new Error(`--at must be a block ID like c12 or r12, got "${at}"`);
  return m[1]!.includes("@") ? m[1]! : Number(m[1]);
}

export function openSession(workspace: string, ref: string, at?: string, store?: string): Session {
  const parent = loadParent(resolveRun(workspace, ref), store);
  const whole = transcriptBody(parent.transcriptPath);
  const seq = at === undefined ? null : parseBranchPoint(at);
  const body = seq === null ? whole : cutAtTurn(whole, seq, parent.runId);
  return { parent, at: seq, body, bodySha256: createHash("sha256").update(body).digest("hex") };
}

export interface ChainLink {
  runId: string;
  ok: boolean;
  entries: number;
  error?: string;
}

/**
 * Verifies a log, then each parent it names, back to the first run. A parent must verify on its own
 * and its last entry must still be the hash the child recorded when it started.
 */
export function verifyChain(logPath: string, opts: { chainOnly?: boolean; store?: string } = {}): ChainLink[] {
  const links: ChainLink[] = [];
  const seen = new Set<string>();
  let path = logPath;
  let expectedHash: string | null = null;
  for (;;) {
    const runId = basename(dirname(dirname(path)));
    if (seen.has(runId)) return [...links, { runId, ok: false, entries: 0, error: "runs name each other as parents" }];
    seen.add(runId);
    if (!existsSync(path)) return [...links, { runId, ok: false, entries: 0, error: "parent run's log is missing" }];
    const r = ExecutionLog.verifyFile(path, { chainOnly: opts.chainOnly, store: opts.store });
    let entries: Entry[] = [];
    try { entries = readEntries(path); } catch { /* reported by verifyFile */ }
    if (r.ok && expectedHash !== null && entries.at(-1)?.hash !== expectedHash) {
      return [...links, { runId, ok: false, entries: r.entries, error: "parent log changed since the child run started from it" }];
    }
    links.push({ runId, ok: r.ok, entries: r.entries, error: r.error });
    const parent = entries[0]?.event === "run_start" ? (entries[0].parent as Entry | undefined) : undefined;
    if (!r.ok || !parent || typeof parent.run_id !== "string") return links;
    path = join(dirname(dirname(dirname(path))), parent.run_id, "log", "execution.log.jsonl");
    expectedHash = String(parent.log_hash);
  }
}

export interface RunSummary {
  runId: string;
  parent: string | null;
  at: number | string | null;
  task: string;
  reason: string;
  turns: number | null;
  costUsd: number | null;
  provider: string;
  model: string;
}

/** A run without run_end: still running, recoverable, halted on an unknown outcome, or stopped for good. */
function unsealedStatus(runId: string): string {
  const status = recoveryStatus(runId);
  if (!status) return "stopped (no recovery data)";
  return lockFree(recoveryDir(runId)) ? status : "running";
}

/** One line of facts per run, read from its log. Unreadable logs are listed with reason "unreadable". */
export function listRuns(workspace: string): RunSummary[] {
  return runIds(workspace).map((runId) => {
    try {
      const entries = readEntries(join(runsDir(workspace), runId, "log", "execution.log.jsonl"));
      const start = entries[0] ?? {};
      const end = [...entries].reverse().find((e) => e.event === "run_end");
      const parent = start.parent as Entry | undefined;
      const lastModel = entries.findLast(e => e.event === "model_change") ?? start;
      const turns = entries.filter((e) => e.event === "model_turn").length;
      return {
        runId,
        parent: typeof parent?.run_id === "string" ? parent.run_id : null,
        at: typeof parent?.at === "number" || typeof parent?.at === "string" ? parent.at : null,
        task: String(start.message ?? start.task ?? ""),
        reason: end ? String(end.reason) : unsealedStatus(runId),
        turns,
        costUsd: typeof end?.cost_usd === "number" ? end.cost_usd : null,
        provider: String(lastModel.provider ?? ""),
        model: String(lastModel.model ?? ""),
      };
    } catch {
      return { runId, parent: null, at: null, task: "", reason: "unreadable", turns: null, costUsd: null, provider: "", model: "" };
    }
  });
}

export function formatRuns(rows: RunSummary[]): string {
  if (!rows.length) return "No runs in this workspace yet.\n";
  const short = (id: string) => id.slice(-16);
  const lines = rows.map((r) => [
    short(r.runId),
    r.parent ? `${short(r.parent)}${r.at === null ? "" : `@r${r.at}`}` : "-",
    r.reason,
    r.turns ?? "?",
    r.costUsd === null ? "-" : `$${r.costUsd.toFixed(4)}`,
    `${r.provider}/${r.model}`,
    unescapeBody(r.task).replace(/\s+/g, " ").slice(0, 60),
  ].join("\t"));
  return `run\tparent\tended\tturns\tcost\tmodel\ttask\n${lines.join("\n")}\n`;
}
