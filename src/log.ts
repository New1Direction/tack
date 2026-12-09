import { createHash } from "node:crypto";
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const GENESIS = "0".repeat(64);

function chainHash(prev: string, bodyJson: string): string {
  return createHash("sha256").update(prev).update("\n").update(bodyJson).digest("hex");
}

/**
 * Append-only, hash-chained JSONL execution log.
 *
 * Layers of protection:
 *  1. The log lives in its own directory, which the bash sandbox mounts read-only
 *     (bubblewrap on Linux, sandbox-exec on macOS). That is the OS-level guarantee.
 *  2. The file is chmod 0444 between runtime writes, and the edit tool refuses it.
 *  3. The runtime keeps an in-memory copy. Before every append it checks the file;
 *     if it was changed by anything else, the runtime restores it and records a
 *     `log_tamper` event. Each line also carries prev/hash (SHA-256 chain), so
 *     `verify` can detect edits made to a copy after the run.
 */
export class ExecutionLog {
  readonly path: string;
  readonly dir: string;
  private mirror = "";
  private head = GENESIS;
  private seq = 0;
  private expectedSize = 0;
  private expectedMtimeMs = 0;
  private restoring = false;
  tamperCount = 0;

  constructor(dir: string) {
    this.dir = dir;
    mkdirSync(dir, { recursive: true });
    this.path = join(dir, "execution.log.jsonl");
    writeFileSync(this.path, "", "utf8");
    chmodSync(this.path, 0o444);
    this.recordStat();
  }

  /** Appends an event and returns its sequence number. */
  append(event: Record<string, unknown>): number {
    this.checkIntegrity();
    const seq = ++this.seq;
    const body = { seq, ts: new Date().toISOString(), ...event };
    const bodyJson = JSON.stringify(body);
    const hash = chainHash(this.head, bodyJson);
    const line = JSON.stringify({ ...body, prev: this.head, hash }) + "\n";
    this.writeAppend(line);
    this.head = hash;
    return seq;
  }

  /** Full byte-for-byte comparison against the in-memory copy. */
  verifyNow(): boolean {
    try {
      return readFileSync(this.path, "utf8") === this.mirror;
    } catch {
      return false;
    }
  }

  private writeAppend(line: string): void {
    try {
      chmodSync(this.path, 0o644);
    } catch {
      /* file may have been removed; restore below handles it */
    }
    try {
      appendFileSync(this.path, line, "utf8");
    } finally {
      try {
        chmodSync(this.path, 0o444);
      } catch {
        /* ignore */
      }
    }
    this.mirror += line;
    this.recordStat();
  }

  private recordStat(): void {
    const st = statSync(this.path);
    this.expectedSize = st.size;
    this.expectedMtimeMs = st.mtimeMs;
  }

  private checkIntegrity(): void {
    if (this.restoring) return;
    let st: { size: number; mtimeMs: number } | null = null;
    try {
      st = statSync(this.path);
    } catch {
      st = null;
    }
    if (st && st.size === this.expectedSize && st.mtimeMs === this.expectedMtimeMs) return;

    let current: string | null = null;
    try {
      current = readFileSync(this.path, "utf8");
    } catch {
      current = null;
    }
    if (current === this.mirror) {
      this.recordStat();
      return;
    }

    // Something other than the runtime changed the log. Restore it and record that.
    this.tamperCount++;
    this.restoring = true;
    try {
      mkdirSync(dirname(this.path), { recursive: true });
      if (existsSync(this.path)) chmodSync(this.path, 0o644);
      writeFileSync(this.path, this.mirror, "utf8");
      chmodSync(this.path, 0o444);
      this.recordStat();
    } finally {
      this.restoring = false;
    }
    const seq = ++this.seq;
    const body = {
      seq,
      ts: new Date().toISOString(),
      event: "log_tamper",
      detail: current === null ? "log file was missing; restored" : `log file changed (${current.length} chars vs ${this.mirror.length} expected); restored`,
    };
    const bodyJson = JSON.stringify(body);
    const hash = chainHash(this.head, bodyJson);
    this.writeAppend(JSON.stringify({ ...body, prev: this.head, hash }) + "\n");
    this.head = hash;
  }

  /** Checks the hash chain of a log file. */
  static verifyFile(path: string): { ok: boolean; entries: number; error?: string } {
    const text = readFileSync(path, "utf8");
    const lines = text.split("\n").filter((l) => l.length > 0);
    let prev = GENESIS;
    for (let i = 0; i < lines.length; i++) {
      let obj: Record<string, unknown>;
      try {
        obj = JSON.parse(lines[i]!);
      } catch {
        return { ok: false, entries: i, error: `line ${i + 1}: not valid JSON` };
      }
      const { prev: p, hash: h, ...body } = obj;
      if (p !== prev) return { ok: false, entries: i, error: `line ${i + 1}: prev hash does not match line ${i}` };
      if (chainHash(prev, JSON.stringify(body)) !== h) {
        return { ok: false, entries: i, error: `line ${i + 1}: content does not match its hash` };
      }
      if (body.seq !== i + 1) return { ok: false, entries: i, error: `line ${i + 1}: seq is ${String(body.seq)}` };
      prev = h as string;
    }
    return { ok: true, entries: lines.length };
  }
}
