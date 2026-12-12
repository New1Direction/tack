/**
 * What a run writes so it can survive the process running it (see DURABILITY.md).
 *
 * Operation IDs: t<turn>.m (model call), t<turn>.c<i> (tool call i), t<turn>.x (compaction summary), end.
 * The same ID is used again only by a retry after a crash; an intended repeat is a new turn or index.
 */
import { createHash } from "node:crypto";
import { closeSync, existsSync, ftruncateSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { crashPoint } from "./crash.ts";
import { Journal, recoveryDir, type JournalRecord } from "./journal.ts";
import { syncFd, tryLockExclusive, type SyncLevel } from "./libc.ts";
import { readTranscript } from "./transcript-file.ts";
import type { ExecutionLog } from "./log.ts";

export const sha256 = (data: string | Buffer): string => createHash("sha256").update(data).digest("hex");

/** How a tool call may be treated when a crash leaves its outcome unrecorded. */
export type ToolClass = "pure" | "idempotent" | "edit" | "effect" | "escape" | "opaque";

export function toolClass(name: string): ToolClass {
  switch (name) {
    case "read": case "search": return "pure";
    case "cut": return "idempotent"; // adds block IDs to a set
    case "edit": return "edit";
    case "bash": return "effect";
    case "bash_outside_sandbox": return "escape";
    default: return "opaque"; // extension tools: nothing is known about their effects
  }
}

export interface LockHolder { pid: number; host: string; started_at: string }

/** The run lock: held by the kernel for as long as this process lives. Local disks only. */
export class RunLock {
  private constructor(private readonly fd: number) {}

  static acquire(dir: string): RunLock | LockHolder {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const path = join(dir, "lock");
    const fd = openSync(path, "a+", 0o600);
    if (!tryLockExclusive(fd)) {
      closeSync(fd);
      try { return JSON.parse(readFileSync(path, "utf8")) as LockHolder; }
      catch { return { pid: 0, host: "unknown", started_at: "unknown" }; }
    }
    // Who holds it, for the message the next process prints. Exclusion comes from the kernel lock, not from this.
    ftruncateSync(fd, 0);
    writeSync(fd, JSON.stringify({ pid: process.pid, host: hostname(), started_at: new Date().toISOString() }));
    return new RunLock(fd);
  }

  release(): void {
    try { closeSync(this.fd); } catch { /* already closed */ }
  }
}

/** True if no live process owns the run. Takes and drops the lock without touching its holder record. */
export function lockFree(dir: string): boolean {
  const path = join(dir, "lock");
  if (!existsSync(path)) return true;
  const fd = openSync(path, "r");
  try { return tryLockExclusive(fd); } finally { closeSync(fd); }
}

export const describeHolder = (h: LockHolder): string => `process ${h.pid} on ${h.host}, started ${h.started_at}`;

const checkpointName = (turn: number) => `checkpoint-${turn}.md`;

/** Writes a file so that it is either absent or complete, and durable. */
function writeDurably(dir: string, name: string, data: string): void {
  const tmp = join(dir, `.${name}.tmp`);
  const fd = openSync(tmp, "w", 0o600);
  try { writeSync(fd, data); syncFd(fd, "data"); } finally { closeSync(fd); }
  crashPoint("checkpoint.before-rename");
  renameSync(tmp, join(dir, name));
  const dfd = openSync(dir, "r");
  try { syncFd(dfd, "data"); } finally { closeSync(dfd); }
}

/** The durable side of one run: its journal, lock and checkpoints. */
export class RunJournal {
  private constructor(readonly runId: string, readonly dir: string, readonly journal: Journal, private readonly lock: RunLock) {}

  /** Starts the journal of a new run. */
  static start(runId: string, meta: Record<string, unknown>): RunJournal {
    const dir = recoveryDir(runId);
    const lock = RunLock.acquire(dir);
    if (!(lock instanceof RunLock)) throw new Error(`run ${runId} is already owned by ${describeHolder(lock)}`);
    const rj = new RunJournal(runId, dir, Journal.create(dir), lock);
    rj.journal.append("run", "started", meta);
    return rj;
  }

  /** Continues an existing journal; the caller already holds the lock. */
  static resume(runId: string, journal: Journal, lock: RunLock): RunJournal {
    return new RunJournal(runId, recoveryDir(runId), journal, lock);
  }

  get records(): readonly JournalRecord[] { return this.journal.records; }

  /**
   * Saves the transcript exactly as the coming model request will see it, then records the request.
   * The previous checkpoint is kept until this record is on disk.
   */
  checkpoint(turn: number, transcriptPath: string, log: ExecutionLog, attempt: number): void {
    this.saveCheckpoint(checkpointName(turn), transcriptPath, log, `t${turn}.m`, "requested", { turn, attempt });
  }

  /** The user changed the chat between requests. Recovery must wait here, without calling a model. */
  waiting(turn: number, transcriptPath: string, log: ExecutionLog, selection: {
    provider: string; model: string; price?: string; cacheTtl: string; effort?: string;
  }): void {
    const name = `checkpoint-${turn}-${this.records.length}.md`;
    this.saveCheckpoint(name, transcriptPath, log, `t${turn}.chat`, "waiting", { turn, ...selection });
    crashPoint("chat.after-save");
  }

  private saveCheckpoint(name: string, transcriptPath: string, log: ExecutionLog, op: string, state: string, data: Record<string, unknown>): void {
    const text = readTranscript(transcriptPath);
    writeDurably(this.dir, name, text);
    crashPoint("checkpoint.before-record");
    this.journal.append(op, state, { ...data, checkpoint: name, sha256: sha256(text), log_seq: log.lastSeq, log_hash: log.lastHash });
    for (const f of readdirSync(this.dir)) {
      if (/^checkpoint-\d+(-\d+)?\.md$/.test(f) && f !== name) rmSync(join(this.dir, f), { force: true });
    }
  }

  checkpointText(name: string): string {
    return readFileSync(join(this.dir, name), "utf8");
  }

  record(op: string, state: string, data: Record<string, unknown> = {}, sync: SyncLevel = "data"): JournalRecord {
    return this.journal.append(op, state, data, sync);
  }

  /** Where the bash gate marks that a command actually started. */
  markerPath(op: string): string {
    const ops = join(this.dir, "ops");
    if (!existsSync(ops)) mkdirSync(ops, { mode: 0o700 });
    return join(ops, `${op}.started`);
  }

  /** After the run is sealed: the raw recovery data is no longer needed. */
  discard(): void {
    this.journal.close();
    this.lock.release();
    rmSync(this.dir, { recursive: true, force: true });
  }
}
