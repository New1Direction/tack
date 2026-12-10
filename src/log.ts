import { createHash } from "node:crypto";
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { canonical, configDir } from "./paths.ts";
import { redactValue } from "./redact.ts";
import { basename, dirname, join } from "node:path";

const GENESIS = "0".repeat(64);

function chainHash(prev: string, bodyJson: string): string {
  return createHash("sha256").update(prev).update("\n").update(bodyJson).digest("hex");
}

function digest(data: string | Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

function receiptPath(path: string, store: string): string {
  return join(store, digest(join(canonical(dirname(path)), basename(path))));
}

export const receiptStore = () => join(configDir(), "receipts");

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
    writeFileSync(this.path, "", { flag: "wx", mode: 0o600 });
    chmodSync(this.path, 0o444);
    this.recordStat();
  }

  /**
   * Appends an event and returns its sequence number. Secrets in any string are
   * replaced before the line is hashed or written; `redactions` says what was removed.
   */
  append(event: Record<string, unknown>): number {
    this.checkIntegrity();
    const seq = ++this.seq;
    const { value: scrubbed, hits } = redactValue(event);
    const body = { seq, ts: new Date().toISOString(), ...scrubbed, ...(hits.length ? { redactions: hits } : {}) };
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

  seal(store = receiptStore()): void {
    if (!this.verifyNow()) throw new Error("Cannot seal a changed execution log");
    mkdirSync(store, { recursive: true, mode: 0o700 });
    writeFileSync(receiptPath(this.path, store), digest(this.mirror), { flag: "wx", mode: 0o600 });
  }

  static verifyFile(path: string, options: { chainOnly?: boolean; store?: string } = {}) {
    const bytes = readFileSync(path);
    const result = ExecutionLog.checkChain(bytes.toString("utf8"));
    if (!result.ok || options.chainOnly) return result;
    let expected: string;
    try {
      expected = readFileSync(receiptPath(path, options.store ?? receiptStore()), "utf8");
    } catch {
      return { ok: false, entries: result.entries, error: "no readable completion receipt for this log location" };
    }
    return expected === digest(bytes) ? result : { ...result, ok: false, error: "log differs from its completion receipt" };
  }

  private static checkChain(text: string): { ok: boolean; entries: number; error?: string } {
    const lines = text.split("\n").filter((l) => l.length > 0);
    let prev = GENESIS;
    for (let i = 0; i < lines.length; i++) {
      let obj: Record<string, unknown>;
      try {
        obj = JSON.parse(lines[i]!);
      } catch {
        return { ok: false, entries: i, error: `line ${i + 1}: not valid JSON` };
      }
      if (!obj || typeof obj !== "object" || Array.isArray(obj)) return { ok: false, entries: i, error: "Invalid log entry" };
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
