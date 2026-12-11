import { createHash } from "node:crypto";
import { appendFileSync, chmodSync, existsSync, linkSync, mkdirSync, readFileSync, statSync, truncateSync, unlinkSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { crashPoint } from "./crash.ts";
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
  /** Seq of each event that carries an operation ID, by "op|event": how recovery avoids logging anything twice. */
  private readonly byOp = new Map<string, number>();
  tamperCount = 0;

  constructor(dir: string, existing?: { text: string; head: string; seq: number }) {
    this.dir = dir;
    this.path = join(dir, "execution.log.jsonl");
    if (existing) {
      this.mirror = existing.text;
      this.head = existing.head;
      this.seq = existing.seq;
      for (const line of existing.text.split("\n").filter(Boolean)) this.index(JSON.parse(line) as Record<string, unknown>);
    } else {
      mkdirSync(dir, { recursive: true });
      writeFileSync(this.path, "", { flag: "wx", mode: 0o600 });
      chmodSync(this.path, 0o444);
    }
    this.recordStat();
  }

  /**
   * Reopens the log of an unsealed run to continue it. The chain must verify. A torn last line (an OS crash
   * mid-append) was never part of the chain, so it is cut off; `droppedBytes` says how much.
   */
  static reopen(dir: string): { log: ExecutionLog; droppedBytes: number } {
    const path = join(dir, "execution.log.jsonl");
    let text = readFileSync(path, "utf8");
    let droppedBytes = 0;
    if (text.length && !text.endsWith("\n")) {
      const keep = text.lastIndexOf("\n") + 1;
      droppedBytes = Buffer.byteLength(text.slice(keep));
      text = text.slice(0, keep);
      chmodSync(path, 0o644);
      truncateSync(path, Buffer.byteLength(text));
      chmodSync(path, 0o444);
    }
    const check = ExecutionLog.checkChain(text);
    if (!check.ok) throw new Error(`execution log does not verify: ${check.error}`);
    const lines = text.split("\n").filter(Boolean);
    const last = lines.length ? (JSON.parse(lines.at(-1)!) as { seq: number; hash: string }) : { seq: 0, hash: GENESIS };
    return { log: new ExecutionLog(dir, { text, head: last.hash, seq: last.seq }), droppedBytes };
  }

  get lastSeq(): number { return this.seq; }
  get lastHash(): string { return this.head; }

  /** The seq of an event already logged for an operation, if any. */
  opSeq(op: string, event: string): number | undefined {
    return this.byOp.get(`${op}|${event}`);
  }

  /** The entry with a given seq, from the in-memory copy. */
  entry(seq: number): Record<string, unknown> | undefined {
    const line = this.mirror.split("\n")[seq - 1];
    return line ? (JSON.parse(line) as Record<string, unknown>) : undefined;
  }

  private index(e: Record<string, unknown>): void {
    if (typeof e.op === "string" && typeof e.event === "string") this.byOp.set(`${e.op}|${e.event}`, e.seq as number);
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
    this.index(body);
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

  /**
   * Writes the completion receipt. Atomic (a temporary file linked into place), so a crash leaves either no
   * receipt or a complete one, and repeatable: an existing receipt for exactly this log counts as done.
   */
  seal(store = receiptStore()): void {
    if (!this.verifyNow()) throw new Error("Cannot seal a changed execution log");
    mkdirSync(store, { recursive: true, mode: 0o700 });
    const final = receiptPath(this.path, store);
    const value = digest(this.mirror);
    const tmp = join(store, `.${randomBytes(8).toString("hex")}.tmp`);
    writeFileSync(tmp, value, { flag: "wx", mode: 0o600 });
    try {
      crashPoint("seal.before-link");
      linkSync(tmp, final);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST" || readFileSync(final, "utf8") !== value) throw e;
    } finally {
      unlinkSync(tmp);
    }
  }

  /** True if this log location has a receipt that matches the file. */
  static isSealed(path: string, store = receiptStore()): boolean {
    try { return readFileSync(receiptPath(path, store), "utf8") === digest(readFileSync(path)); }
    catch { return false; }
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

  static checkChain(text: string): { ok: boolean; entries: number; error?: string } {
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
