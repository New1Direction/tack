/**
 * `tack recover <run>`: continue an unsealed run in the same process-independent way it would have gone on,
 * or stop and say exactly why that would be unsafe. See DURABILITY.md for the states and guarantees.
 *
 * Nothing irreversible happens before every check passes: a crash during recovery leaves the run as it was.
 */
import { reloadExtensions, type Extension } from "./extensions.ts";
import { existsSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { basename, join } from "node:path";
import { ExecutionLog } from "./log.ts";
import { Journal, JournalError, recoveryDir, recoveryRoot, type JournalRecord } from "./journal.ts";
import { describeHolder, RunJournal, RunLock, sha256, type ToolClass } from "./durable.ts";
import { readTarget, targetHash, type RawResult } from "./tools.ts";
import { canonical, hiddenPaths, within } from "./paths.ts";
import { crashPoint } from "./crash.ts";
import { estimateCostUsd, type Rates } from "./pricing.ts";
import { emptyUsage, type ProviderOutput, type Usage } from "./types.ts";

export type Values = Record<string, string | string[] | boolean | undefined>;

/** What a pending tool call (intended, no result) becomes when the turn is replayed. */
export type Decision =
  | { kind: "rerun"; why: string }
  | { kind: "applied"; output: string; why: string }
  | { kind: "skip"; output: string; why: string };

/** Everything run() needs to continue an existing run instead of starting one. */
export interface Recovered {
  runId: string;
  runDir: string;
  log: ExecutionLog;
  rj: RunJournal;
  meta: JournalRecord;
  /** The turn whose checkpoint the transcript was restored to (0: before the first model call). */
  turn: number;
  /** A chat checkpoint is after the answer. Show it and wait for a message. */
  waiting: boolean;
  replaySummary: boolean;
  checkpointText: string;
  decisions: Map<string, Decision>;
  /** The run's extensions, reloaded from its run folder and checked against their recorded digests. */
  extensions: Extension[];
  restore: {
    total: Usage;
    cost: number;
    apiCost: number;
    unknownPrice: boolean;
    missingCacheReads: number;
    nudgedAt: number[];
    blockTurn: [number, number][];
    reportedRepairs: string[];
    reportedWaiting: string[];
    activeMs: number;
    unaccountedCalls: number;
    outputs: [string, ProviderOutput][];
  };
  /** Facts for the `recovery` log event. */
  report: Record<string, unknown>;
}

/** Elevations: never carried over a crash. The person passes them to `tack recover` again if wanted. */
export const ELEVATIONS = ["sandbox", "network", "allow-host", "allow-read", "keep-env", "approve-unsandboxed"] as const;

export class Halt extends Error {
  constructor(message: string, readonly unknownOps: string[] = []) { super(message); }
}

const DAY_MS = 86_400_000;
export const JOURNAL_MAX_AGE_MS = 7 * DAY_MS;

/** Process groups: is the group recorded at `atMs` still alive? A reused group ID (new leader) does not count. */
export function groupAlive(pgid: number, atMs: number): boolean {
  const r = spawnSync("ps", ["-A", "-o", "pid=,pgid=,etime=,stat="], { encoding: "utf8" });
  if (r.status !== 0) {
    // Some hosts deny ps. Only ESRCH proves the group is gone.
    try { process.kill(-pgid, 0); } catch (e) { return (e as NodeJS.ErrnoException).code !== "ESRCH"; }
    return true;
  }
  const members = r.stdout.trim().split("\n").map((l) => l.trim().split(/\s+/)).filter((f) => Number(f[1]) === pgid);
  if (!members.some(f => !f[3]?.startsWith("Z"))) return false;
  const leader = members.find((f) => Number(f[0]) === pgid);
  if (!leader) return true; // a group can't be reused while it still has members
  const startMs = Date.now() - etimeMs(leader[2]!);
  return Math.abs(startMs - atMs) < 5000;
}

/** ps etime: [[dd-]hh:]mm:ss */
function etimeMs(e: string): number {
  const [days, rest] = e.includes("-") ? e.split("-") as [string, string] : ["0", e];
  const parts = rest.split(":").map(Number).reverse();
  return ((Number(days) * 24 + (parts[2] ?? 0)) * 3600 + (parts[1] ?? 0) * 60 + (parts[0] ?? 0)) * 1000;
}

const opTurn = (op: string) => Number(/^t(\d+)\./.exec(op)?.[1] ?? -1);

/** Rebuilds totals and bookkeeping from the log, for turns before `turn` (that turn is replayed and adds its own). */
function fromLog(log: ExecutionLog, turn: number, model: string, rates: Rates | undefined, extendedTtl: boolean, through = log.lastSeq) {
  const total = emptyUsage();
  let cost = 0, apiCost = 0, missingCacheReads = 0, unknownPrice = false;
  const nudgedAt: number[] = [], blockTurn: [number, number][] = [], reportedRepairs: string[] = [], reportedWaiting: string[] = [];
  for (let seq = 1; seq <= log.lastSeq; seq++) {
    const e = log.entry(seq)!;
    const t = typeof e.turn === "number" ? e.turn : typeof e.op === "string" ? opTurn(e.op) : -1;
    const add = (u: Usage) => {
      total.inputTokens += u.inputTokens; total.cacheReadTokens += u.cacheReadTokens;
      total.cacheWriteTokens += u.cacheWriteTokens; total.outputTokens += u.outputTokens;
      const amount = e.cost_usd === undefined ? estimateCostUsd(model, u, rates, extendedTtl) : e.cost_usd;
      if (typeof amount === "number") {
        cost += amount;
        if (!e.subscription) apiCost += amount;
      } else unknownPrice = true;
    };
    if ((e.event === "model_turn" || e.event === "compaction_call") && t < turn && seq <= through) {
      add(e.usage as Usage);
      if (e.event === "model_turn" && (e.reported_cache as { cached_tokens?: unknown } | undefined)?.cached_tokens === null) missingCacheReads++;
    }
    if (e.event === "cut_nudge" && t < turn) nudgedAt.push(e.context_tokens as number);
    if (e.event === "tool_exec" && typeof e.op === "string" && t < turn) blockTurn.push([seq, t]);
    if (e.event === "transcript_repair") reportedRepairs.push(...(e.repairs as string[]));
    if (e.event === "cut_waiting") reportedWaiting.push(...(e.blocks as string[]));
  }
  return { total, cost, apiCost, unknownPrice, missingCacheReads, nudgedAt, blockTurn, reportedRepairs, reportedWaiting };
}

/** Active time so far: each segment runs from its start record to its last record; the gaps are downtime. */
function activeTime(records: readonly JournalRecord[]): { activeMs: number; downtimeMs: number } {
  let activeMs = 0, downtimeMs = 0, segStart = 0, last = 0;
  for (const r of records) {
    const t = Date.parse(r.ts);
    if (r.op === "run" && (r.state === "started" || r.state === "recovered")) {
      if (segStart) { activeMs += last - segStart; downtimeMs += t - last; }
      segStart = t;
    }
    last = t;
  }
  if (segStart) activeMs += last - segStart;
  return { activeMs, downtimeMs: downtimeMs + (last ? Date.now() - last : 0) };
}

/** Decides each tool call of the replayed turn that was intended but has no saved result. */
function decide(rj: RunJournal, turn: number, resolve: Map<string, string>, killed: string[], onUnknown: string): { decisions: Map<string, Decision>; unknown: string[]; reasons: string[] } {
  const decisions = new Map<string, Decision>();
  const unknown: string[] = [], reasons: string[] = [];
  const intended = rj.records.filter((r) => r.state === "intended" && opTurn(r.op) === turn);
  for (const rec of intended) {
    const op = rec.op;
    if (rj.journal.find(op, "done")) continue;
    const cls = rec.class as ToolClass;
    const call = rec.call as { name: string; arguments: Record<string, unknown> };
    let verdict: Decision | null = null, why = "", settleable = false;
    if (cls === "pure" || cls === "idempotent") verdict = { kind: "rerun", why: `${call.name} has no side effects; running it again` };
    else if (cls === "edit") {
      const edit = rec.edit as { path: string; before: string; after: string; output: string } | undefined;
      if (!edit) verdict = { kind: "rerun", why: "the edit could not write, so it had no effect" };
      else {
        // The path may now be a symlink. Recovery has no authority to read outside
        // the original workspace, even if an edit was once run with /sandbox off.
        const path = canonical(edit.path);
        const permitted = within(String(rj.records[0]!.workspace), path) && !hiddenPaths().some(p => within(p, path));
        const now = permitted ? targetHash(readTarget(path)) : null;
        if (now === edit.after && edit.after !== edit.before) verdict = { kind: "applied", output: edit.output, why: `${edit.path} already has the edit's result` };
        else if (now === edit.before) verdict = { kind: "rerun", why: `${edit.path} is unchanged; the edit did not apply` };
        else if (!permitted) why = `${edit.path} is outside the permitted edit scope`;
        else why = `${edit.path} matches neither the hash before the edit nor the one it would produce`;
      }
    } else if (cls === "effect" || cls === "escape") {
      const released = rj.journal.find(op, "released");
      settleable = true;
      if (!released) verdict = { kind: "rerun", why: "the command was never released past its start gate, so it never ran" };
      else if (killed.includes(op)) why = "its process group was still running and was killed by --kill-orphans; it may have taken partial effect";
      // A durable release is permission to start. Missing filesystem evidence
      // after a power loss cannot establish that a command never ran.
      else why = "the command was released and may have run, but no result was saved";
      const sent = rj.records.filter((r) => r.state === "sent" && r.op.startsWith(`${op}.mcp`));
      if (why && sent.length) why += `; it had sent ${sent.map((r) => `MCP ${String(r.server)} ${String(r.tool)}`).join(", ")}`;
    } else why = `${call.name} is an extension tool; nothing is known about its effects`;

    // The person's per-operation answer first, then the run's --on-unknown policy for bash and MCP calls.
    const choice = resolve.get(op) ?? (!verdict && settleable && onUnknown !== "halt" ? (onUnknown === "retry" ? "rerun" : "skip") : undefined);
    const byPolicy = !resolve.has(op) && choice !== undefined;
    if (verdict && !choice) { decisions.set(op, verdict); continue; }
    if (choice === "rerun") { decisions.set(op, { kind: "rerun", why: byPolicy ? `--on-unknown retry: run again (${why})` : "the person chose to run it again" }); continue; }
    if (choice === "skip") {
      decisions.set(op, {
        kind: "skip", why: byPolicy ? `--on-unknown skip (${why})` : "the person chose to continue without running it again",
        output: `Outcome unknown: ${why || "Tack stopped before this call's result was saved"}. It may or may not have taken effect. ` +
          `${byPolicy ? "The run was started with --on-unknown skip, so" : "The person chose that"} it is not run again: check the current state before redoing it.`,
      });
      continue;
    }
    unknown.push(op);
    reasons.push(`${op} (${call.name} ${JSON.stringify(call.arguments).slice(0, 200)}): outcome unknown: ${why}`);
  }
  return { decisions, unknown, reasons };
}

export interface RecoverOptions {
  resolve: Map<string, string>;
  killOrphans: boolean;
  recoverUnsandboxed: boolean;
}

/**
 * Checks everything and builds the recovered state. Throws Halt with a precise reason when continuing
 * would be unsafe. The caller holds no lock; this takes it and passes it on in the result.
 */
export function prepareRecovery(runDir: string, opts: RecoverOptions, version: string): { recovered: Recovered; lock: RunLock } | { finalize: Recovered } {
  const runId = basename(runDir);
  const logPath = join(runDir, "log", "execution.log.jsonl");
  if (ExecutionLog.isSealed(logPath)) throw new Halt(`run ${runId} is sealed: it finished, so there is nothing to recover. tack --resume ${runId} continues it as a new run.`);
  const dir = recoveryDir(runId);
  if (!existsSync(join(dir, "journal.jsonl"))) {
    throw new Halt(`run ${runId} has no recovery journal: it stopped during startup, before any model or tool call (nothing ran; start the task again), or it was started by a Tack without durable runs.`);
  }
  const lock = RunLock.acquire(dir);
  if (!(lock instanceof RunLock)) throw new Halt(`run ${runId} is owned by ${describeHolder(lock)}; only one process may run or recover it at a time.`);
  crashPoint("recover.locked");

  let journal: Journal, journalDropped: number;
  try { ({ journal, droppedBytes: journalDropped } = Journal.open(dir)); }
  catch (e) { throw new Halt(`recovery journal for ${runId} can't be trusted: ${(e as Error).message}`); }
  const meta = journal.records[0];
  if (!meta || meta.op !== "run" || meta.state !== "started") throw new Halt(`run ${runId} stopped during startup, before any model or tool call: nothing ran. Start the task again; tack recover ${runId} --discard removes it.`);
  // Validate the journal's absolute paths before reopening the log or touching any process.
  if (typeof meta.workspace !== "string" || meta.run_dir !== runDir ||
      runDir !== join(meta.workspace, ".harness", "runs", runId) || canonical(runDir) !== runDir) {
    throw new Halt(`run ${runId} does not match its original workspace and run directory`);
  }
  const rj = RunJournal.resume(runId, journal, lock);

  let log: ExecutionLog, logDropped: number;
  try { ({ log, droppedBytes: logDropped } = ExecutionLog.reopen(join(runDir, "log"))); }
  catch (e) { throw new Halt(`execution log for ${runId} can't be trusted: ${(e as Error).message}`); }

  if (meta.version !== version) throw new Halt(`run ${runId} was started by Tack ${String(meta.version)}; this is ${version}. Recover it with that version.`);
  const sandbox = meta.sandbox as { requested: string };
  if (sandbox.requested === "none" && !opts.recoverUnsandboxed) {
    throw new Halt(`run ${runId} ran with --sandbox none, so its commands could have changed its recovery files. Pass --recover-unsandboxed to trust them anyway.`);
  }

  // Extensions: the same files as when the run started, or nothing runs. A call whose result was not saved stays
  // unknown (decide() halts on it); only --resolve settles it, since nothing is known about an extension's effects.
  let startEvent: Record<string, unknown> | undefined;
  for (let seq = 1; !startEvent && log.entry(seq); seq++) if (log.entry(seq)!.event === "run_start") startEvent = log.entry(seq);
  const recordedExt = Array.isArray(startEvent?.extensions) ? startEvent.extensions as { name: string; sha256: string }[] : [];
  let extensions: Extension[];
  try { extensions = reloadExtensions(join(runDir, "extensions"), recordedExt); }
  catch (e) { throw new Halt(`run ${runId} can't be recovered: ${(e as Error).message}.`); }

  // Anchors: every checkpoint named the log entry it followed; the log must still hold it unchanged.
  const requested = journal.records.filter((r) => (r.state === "requested" && /^t\d+\.m$/.test(r.op))
    || (r.state === "waiting" && /^t\d+\.chat$/.test(r.op)));
  for (const r of requested) {
    const e = log.entry(r.log_seq as number);
    if ((r.log_seq as number) > 0 && (!e || e.hash !== r.log_hash)) {
      throw new Halt(`execution log for ${runId} lost or changed entry ${String(r.log_seq)} recorded at ${r.op}: it can't be trusted for recovery.`);
    }
  }

  const ending = journal.latest("end");
  const last = requested.at(-1);
  if (!last && typeof meta.initial_transcript !== "string") throw new Halt(`run ${runId} stopped during startup; nothing ran. Discard it with tack recover ${runId} --discard.`);
  const turn = (last?.turn as number | undefined) ?? 0;
  let checkpointText: string;
  if (!last) checkpointText = String(meta.initial_transcript); // killed before the first checkpoint: start over from the beginning
  else {
    try { checkpointText = rj.checkpointText(last.checkpoint as string); }
    catch { throw new Halt(`checkpoint ${String(last.checkpoint)} for ${runId} is missing.`); }
    if (sha256(checkpointText) !== last.sha256) throw new Halt(`checkpoint ${String(last.checkpoint)} for ${runId} does not match its recorded hash.`);
  }

  const rates = meta.price as Rates | undefined;
  const waiting = last?.state === "waiting";
  const beforeTurn = waiting ? turn + 1 : turn;
  const fromLogState = fromLog(log, beforeTurn, meta.model as string, rates ?? undefined, !!meta.extended_ttl,
    waiting ? last.log_seq as number : undefined);
  const selection = requested.findLast(r => r.state === "waiting");
  const active = selection ? { ...meta, model: selection.model, provider: selection.provider, contextWindow: selection.contextWindow,
    values: { ...meta.values as Values, provider: selection.provider, model: selection.model,
      price: selection.price, "cache-ttl": selection.cacheTtl, effort: selection.effort } } : meta;
  const replaySummary = (journal.find(`t${turn}.x`, "answered")?.n ?? -1) > (last?.n ?? -1);
  const { activeMs, downtimeMs } = activeTime(journal.records);
  const modelOps = new Set(journal.records.filter((r) => /^t\d+\.[mx]$/.test(r.op) && r.state === "requested").map((r) => r.op));
  let unaccountedCalls = 0;
  for (const op of modelOps) {
    if (op === "t0.m") continue;
    const tries = journal.records.filter((r) => r.op === op && r.state === "requested").length;
    unaccountedCalls += tries - (journal.find(op, "answered") ? 1 : 0);
  }
  // Reasoning to replay: every answered turn before this one, since the last time it was dropped.
  const dropped = journal.records.filter((r) => r.state === "reasoning_dropped").at(-1)?.turn as number | undefined;
  const outputs: [string, ProviderOutput][] = journal.records
    .filter((r) => r.state === "answered" && /^t\d+\.m$/.test(r.op) && opTurn(r.op) < beforeTurn && opTurn(r.op) >= (dropped ?? 0) && r.output_key)
    .map((r) => [r.output_key as string, (r.response as { providerOutput: ProviderOutput }).providerOutput]);

  // Even a finished shell may have a background writer. No decision, saved result
  // or pending seal can override a live group.
  const orphans: string[] = [], killed: string[] = [];
  for (const r of journal.records.filter((x) => x.state === "released")) {
    const pgid = r.pgid as number, at = r.at as number;
    if (!Number.isSafeInteger(pgid) || pgid <= 1 || !Number.isFinite(at)) throw new Halt("invalid process group record");
    if (!groupAlive(pgid, at)) continue;
    orphans.push(`${r.op} (process group ${pgid})`);
    if (opts.killOrphans) {
      try { process.kill(-pgid, "SIGKILL"); } catch { /* check for exit below */ }
      const until = Date.now() + 1500;
      while (groupAlive(pgid, at) && Date.now() < until) Bun.sleepSync(25);
      if (!groupAlive(pgid, at)) { killed.push(r.op); continue; }
    }
    const sent = journal.records.filter(x => x.state === "sent" && x.op.startsWith(`${r.op}.mcp`));
    const detail = sent.length ? `; sent ${sent.map(x => `MCP ${x.server} ${x.tool}`).join(", ")}` : "";
    const why = `${r.op} process group ${pgid} is still running or its exit could not be verified, outcome unknown${detail}. ` +
      "Wait for it to finish or use --kill-orphans. An unfinished call will still have an unknown outcome.";
    writeFileSync(join(dir, "halted.json"), JSON.stringify({ at: new Date().toISOString(), orphans, reasons: [why] }));
    throw new Halt(why);
  }

  const recovered: Recovered = {
    runId, runDir, log, rj, meta: active, turn, waiting, replaySummary, checkpointText, decisions: new Map(), extensions,
    restore: { ...fromLogState, activeMs, unaccountedCalls, outputs },
    report: { turn, downtime_ms: downtimeMs, log_dropped_bytes: logDropped, journal_dropped_bytes: journalDropped, orphans, orphans_killed: killed },
  };
  if (ending) return { finalize: recovered };

  const onUnknown = String((meta.values as Values)["on-unknown"] ?? "halt");
  const { decisions, unknown, reasons } = decide(rj, turn, opts.resolve, killed, onUnknown);
  if (unknown.length) {
    writeFileSync(join(dir, "halted.json"), JSON.stringify({ at: new Date().toISOString(), unknown, reasons }));
    throw new Halt([
      `Run ${runId} can't continue safely: ${unknown.length === 1 ? "one operation has" : `${unknown.length} operations have`} an unknown outcome.`,
      ...reasons.map((r) => `  ${r}`),
      `Check what happened, then: tack recover ${runId} --resolve ${unknown[0]}=skip (continue; the model is told the outcome is unknown)`,
      `                     or: tack recover ${runId} --resolve ${unknown[0]}=rerun (run it again; you accept a possible duplicate)`,
    ].join("\n"), unknown);
  }
  rmSync(join(dir, "halted.json"), { force: true });
  recovered.decisions = decisions;
  recovered.report = { ...recovered.report, reused: journal.records.filter((r) => r.state === "done" && opTurn(r.op) === turn).map((r) => r.op),
    decisions: Object.fromEntries([...decisions].map(([op, d]) => [op, { kind: d.kind, why: d.why }])), unaccounted_model_calls: unaccountedCalls };
  return { recovered, lock };
}

/** The original run's values, minus anything that raised its permissions, plus what the person passes now. */
export function recoveryValues(original: Values, now: Values): { values: Values; dropped: string[] } {
  const values: Values = { ...original };
  const dropped: string[] = [];
  for (const k of ELEVATIONS) {
    const v = original[k];
    const raised = k === "sandbox" ? v !== undefined && v !== "workspace" : Array.isArray(v) ? v.length > 0 : !!v;
    if (raised) dropped.push(k);
    delete values[k];
    if (now[k] !== undefined) values[k] = now[k];
  }
  return { values, dropped: dropped.filter((k) => now[k] === undefined) };
}

/** A saved tool result, for reuse. */
export const savedRaw = (r: JournalRecord): RawResult => r.raw as RawResult;

/** Runs with a journal and no receipt, for `tack runs` and `tack recover`. */
export function recoveryStatus(runId: string): "recoverable" | "halted" | null {
  const dir = recoveryDir(runId);
  if (!existsSync(join(dir, "journal.jsonl"))) return null;
  return existsSync(join(dir, "halted.json")) ? "halted" : "recoverable";
}

/**
 * Deletes recovery journals untouched for 7 days: they hold raw secrets. A run still owned by a live process
 * keeps its journal. The deleted run stays unsealed; tack runs shows it as abandoned.
 */
export function sweepRecovery(now = Date.now()): string[] {
  const root = recoveryRoot();
  if (!existsSync(root)) return [];
  const removed: string[] = [];
  for (const id of readdirSync(root)) {
    const dir = join(root, id);
    const journal = join(dir, "journal.jsonl");
    try {
      if (existsSync(journal) && now - statSync(journal).mtimeMs < JOURNAL_MAX_AGE_MS) continue;
      const lock = RunLock.acquire(dir);
      if (!(lock instanceof RunLock)) continue;
      rmSync(dir, { recursive: true, force: true });
      lock.release();
      removed.push(id);
    } catch { /* leave it for the next sweep */ }
  }
  return removed;
}
