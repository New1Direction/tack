/**
 * The recovery journal: an append-only, hash-chained record of a run's operations, synced to disk before Tack
 * acts on a record. Unlike the execution log it is not scrubbed, because recovery must replay exactly what
 * happened, so it lives under Tack's private config (hidden from the model's commands, extensions, MCP
 * servers and the file tools) and is deleted once the run is sealed.
 *
 * A line is acknowledged only once its sync returns. A torn last line (an OS crash mid-write) was never
 * acknowledged, so it is dropped on open; damage anywhere else means the journal can't be trusted.
 */
import { createHash } from "node:crypto";
import { closeSync, existsSync, ftruncateSync, mkdirSync, openSync, readFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import { configDir } from "./paths.ts";
import { syncFd, type SyncLevel } from "./libc.ts";
import { crashPoint } from "./crash.ts";

const GENESIS = "0".repeat(64);

export type JournalRecord = { n: number; op: string; state: string; ts: string } & Record<string, unknown>;

export const recoveryRoot = (): string => join(configDir(), "recovery");
export const recoveryDir = (runId: string): string => join(recoveryRoot(), runId);

const hashOf = (prev: string, body: string) => createHash("sha256").update(prev).update("\n").update(body).digest("hex");

export class JournalError extends Error {}

export class Journal {
  readonly records: JournalRecord[] = [];
  private head = GENESIS;
  private failed = false;
  private constructor(readonly path: string, private readonly fd: number) {}

  /** A new journal for a new run. Fails if one exists. */
  static create(dir: string): Journal {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const path = join(dir, "journal.jsonl");
    return new Journal(path, openSync(path, "wx", 0o600));
  }

  /** Opens and verifies an existing journal. `droppedBytes` is the size of a torn last line, if one was removed. */
  static open(dir: string): { journal: Journal; droppedBytes: number } {
    const path = join(dir, "journal.jsonl");
    if (!existsSync(path)) throw new JournalError(`recovery journal missing: ${path}`);
    const text = readFileSync(path, "utf8");
    const lines = text.split("\n");
    const tail = lines.pop()!; // "" when the file ends with a newline
    // Append mode: every write lands at the end, whatever the file offset.
    const fd = openSync(path, "a+");
    const journal = new Journal(path, fd);
    for (let i = 0; i < lines.length; i++) {
      let rec: Record<string, unknown>;
      try { rec = JSON.parse(lines[i]!); }
      catch { throw new JournalError(`journal line ${i + 1} is not valid JSON`); }
      const { prev, hash, ...body } = rec;
      if (prev !== journal.head || hashOf(journal.head, JSON.stringify(body)) !== hash) {
        throw new JournalError(`journal line ${i + 1} does not match its hash chain`);
      }
      if (body.n !== i + 1) throw new JournalError(`journal line ${i + 1} is numbered ${String(body.n)}`);
      journal.records.push(body as JournalRecord);
      journal.head = hash as string;
    }
    const droppedBytes = Buffer.byteLength(tail);
    if (droppedBytes) {
      ftruncateSync(fd, Buffer.byteLength(text) - droppedBytes);
      syncFd(fd, "data");
    }
    return { journal, droppedBytes };
  }

  /**
   * Appends a record and syncs it. Only after this returns may Tack act on it. "full" (F_FULLFSYNC on macOS) is
   * for records that release an effect outside Tack (a bash gate, an MCP call); it also flushes everything
   * written before it. Other records use fsync: enough for a process kill, the fault that matters most.
   */
  append(op: string, state: string, data: Record<string, unknown> = {}, sync: SyncLevel = "data"): JournalRecord {
    if (this.failed) throw new JournalError("journal write failed earlier, reopen the run with tack recover");
    const body = { n: this.records.length + 1, op, state, ts: new Date().toISOString(), ...data } as JournalRecord;
    const json = JSON.stringify(body);
    const hash = hashOf(this.head, json);
    const line = JSON.stringify({ ...body, prev: this.head, hash }) + "\n";
    crashPoint("journal.before-write");
    // Never release a command after a short write. Leave a torn tail for open()
    // to discard and fail the current operation before the gate receives go.
    this.failed = true;
    if (writeSync(this.fd, line, null, "utf8") !== Buffer.byteLength(line)) {
      throw new JournalError("incomplete journal write");
    }
    crashPoint("journal.before-sync");
    syncFd(this.fd, sync);
    this.records.push(body);
    this.head = hash;
    this.failed = false;
    return body;
  }

  /** The latest record for an operation, or undefined. */
  latest(op: string): JournalRecord | undefined {
    for (let i = this.records.length - 1; i >= 0; i--) if (this.records[i]!.op === op) return this.records[i];
    return undefined;
  }

  /** The latest record of an operation in a given state. */
  find(op: string, state: string): JournalRecord | undefined {
    for (let i = this.records.length - 1; i >= 0; i--) {
      const r = this.records[i]!;
      if (r.op === op && r.state === state) return r;
    }
    return undefined;
  }

  close(): void {
    try { closeSync(this.fd); } catch { /* already closed */ }
  }
}
