/**
 * Crash-and-recover harness: a scripted, streaming mock model, side effects counted in files the test reads
 * directly, real Tack processes and real SIGKILLs (through TACK_CRASH_AT).
 *
 * The mock picks its answer from the conversation, not from how many requests it has seen: the step is one
 * more than the highest tool_result ID (s<k>_<i>) in the request. So a recovered run gets the same answers
 * an uninterrupted one would.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SUMMARY_PROMPT } from "../src/compact.ts";
import { recoveryDir } from "../src/journal.ts";
import { ExecutionLog } from "../src/log.ts";
import { validateAnthropic } from "./mock-apis.ts";
import { CLI, tmpWorkspace } from "./helpers.ts";
import { serveMock, spawnFixture } from "./mock-transport.ts";
import { fixtureSandbox, hasSandbox } from "./host.ts";

export interface Call { name: string; input: Record<string, unknown> }
/** Step k (from 1) is the tool calls of turn k; after the last step the model answers FINAL. */
export type Script = Call[][];
export const FINAL = "All done.";

/** Increments counter `name` and records the effect's order. Not idempotent, on purpose. */
export const increment = (name: string) =>
  `n=$(cat counters/${name} 2>/dev/null || echo 0); echo $((n+1)) > counters/${name}; echo ${name} >> counters/effects`;

export const SCRIPT: Script = [
  [{ name: "bash", input: { command: increment("A") } }, { name: "read", input: { path: "notes.txt" } }],
  [{ name: "edit", input: { path: "notes.txt", old_text: "v1", new_text: "v2" } }, { name: "bash", input: { command: "echo ok" } }],
  [{ name: "search", input: { pattern: "v2" } }, { name: "bash", input: { command: increment("B") } }],
  [{ name: "read", input: { path: "notes.txt" } }],
];

export interface MockRequest { kind: "step" | "summary"; step: number; at: number; error?: string }

const maxStep = (text: string) => Math.max(0, ...[...text.matchAll(/\bs(\d+)_\d+\b/g)].map((m) => Number(m[1])));

function sse(events: Record<string, unknown>[], delayMs: number): Response {
  const enc = new TextEncoder();
  let i = 0;
  return new Response(new ReadableStream({
    async pull(c) {
      if (i >= events.length) return c.close();
      if (delayMs) await Bun.sleep(delayMs);
      const e = events[i++]!;
      c.enqueue(enc.encode(`event: ${String(e.type)}\ndata: ${JSON.stringify(e)}\n\n`));
    },
  }), { headers: { "content-type": "text/event-stream" } });
}

/** The streamed reply for a step: deterministic text, tool calls and usage. */
function reply(step: number, calls: Call[] | undefined, summary: boolean): Record<string, unknown>[] {
  const usage = { input_tokens: summary ? 300 : 1000 * step, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
  const ev: Record<string, unknown>[] = [{ type: "message_start", message: { usage } }];
  const text = summary ? `Summary up to step ${step}: counters incremented as asked.` : calls ? `Step ${step}.` : FINAL;
  ev.push({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: text.slice(0, 4) } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: text.slice(4) } },
    { type: "content_block_stop", index: 0 });
  (summary ? [] : calls ?? []).forEach((c, i) => {
    const json = JSON.stringify(c.input);
    ev.push({ type: "content_block_start", index: i + 1, content_block: { type: "tool_use", id: `s${step}_${i}`, name: c.name, input: {} } },
      { type: "content_block_delta", index: i + 1, delta: { type: "input_json_delta", partial_json: json.slice(0, 5) } },
      { type: "content_block_delta", index: i + 1, delta: { type: "input_json_delta", partial_json: json.slice(5) } },
      { type: "content_block_stop", index: i + 1 });
  });
  ev.push({ type: "message_delta", delta: { stop_reason: !summary && calls ? "tool_use" : "end_turn" }, usage: { output_tokens: 40 } },
    { type: "message_stop" });
  return ev;
}

export function startMock(script: Script = SCRIPT, opts: { delayMs?: number } = {}) {
  const requests: MockRequest[] = [];
  const server = serveMock({
    async fetch(req) {
      const body = await req.json() as Record<string, any>;
      const summary = body.system?.[0]?.text === SUMMARY_PROMPT;
      const error = validateAnthropic(body);
      const text = JSON.stringify(body.messages);
      const step = summary ? maxStep(text) : maxStep(text) + 1;
      requests.push({ kind: summary ? "summary" : "step", step, at: Date.now(), ...(error ? { error } : {}) });
      if (error) return Response.json({ type: "error", error: { type: "invalid_request_error", message: error } }, { status: 400 });
      return sse(reply(step, script[step - 1], summary), opts.delayMs ?? 0);
    },
  });
  return { ...server, requests };
}

export interface Proc { code: number | null; signal: string | null; stdout: string; stderr: string; startedAt: number; ms: number }

export async function tack(args: string[], env: Record<string, string | undefined>, cwd: string): Promise<Proc> {
  const startedAt = Date.now();
  const p = spawnFixture(CLI, args, env, cwd);
  const [stdout, stderr] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
  await p.exited;
  return { code: p.exitCode, signal: p.signalCode === null ? null : String(p.signalCode), stdout, stderr, startedAt, ms: Date.now() - startedAt };
}

export const TASK = "Follow the steps.";
/** Run flags: the real sandbox where this machine has one. */
export const sandboxArgs = fixtureSandbox;
export const recoverArgs = hasSandbox ? [] : ["--recover-unsandboxed", "--sandbox", "none", "--network"];

export function workspace(): string {
  const ws = tmpWorkspace("tack-durable-");
  writeFileSync(join(ws, "notes.txt"), "version v1\n");
  mkdirSync(join(ws, "counters"));
  return ws;
}

export const runDirOf = (ws: string) => {
  const runs = join(ws, ".harness", "runs");
  return join(runs, readdirSync(runs).sort().at(-1)!);
};

export function journalOf(ws: string): Record<string, any>[] {
  const id = runDirOf(ws).split("/").at(-1)!;
  const path = join(recoveryDir(id), "journal.jsonl");
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
}

export function logOf(ws: string): Record<string, any>[] {
  return readFileSync(join(runDirOf(ws), "log", "execution.log.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
}

export const counter = (ws: string, name: string) =>
  existsSync(join(ws, "counters", name)) ? Number(readFileSync(join(ws, "counters", name), "utf8").trim()) : 0;
export const effects = (ws: string) =>
  existsSync(join(ws, "counters", "effects")) ? readFileSync(join(ws, "counters", "effects"), "utf8").trim().split("\n").filter(Boolean) : [];

export interface Outcome {
  ws: string;
  procs: Proc[];
  /** "completed", "halted", "error" or "gave_up". */
  end: string;
  halts: string[];
  resolved: string[];
  /** Requests for a model call that was already saved when the request was made. Must be 0. */
  repeatedRecorded: number;
  /** Requests the mock rejected as invalid (tool pairing, roles). Must be 0. */
  invalidRequests: number;
  requests: MockRequest[];
}

/**
 * One scenario: run with a kill at `crashAt`, then `tack recover` until the run ends or halts. Kills during
 * recovery come from `recoverCrashes`, one per attempt. On a halt, `resolve` (if given) answers the unknown
 * operation once and recovery goes on.
 */
export async function scenario(opts: { crashAt?: string; recoverCrashes?: string[]; resolve?: "skip" | "rerun"; haltAttempts?: number; script?: Script; args?: string[]; delayMs?: number } = {}): Promise<Outcome> {
  const ws = workspace();
  const mock = startMock(opts.script ?? SCRIPT, { delayMs: opts.delayMs });
  const env = { ...process.env, ANTHROPIC_API_KEY: "test-key", ANTHROPIC_BASE_URL: mock.url };
  const base = ["--provider", "claude-api", "--model", "claude-sonnet-5-5", "--price", "3,15", "-w", ws];
  const procs: Proc[] = [];
  const halts: string[] = [], resolved: string[] = [];
  let repeatedRecorded = 0;
  const checkRepeats = (snapshot: Record<string, any>[], after: number) => {
    const saved = new Set(snapshot.filter((r) => r.state === "answered").map((r) => r.op));
    for (const q of mock.requests.filter((q) => q.at >= after)) {
      if (saved.has(q.kind === "summary" ? `t${q.step}.x` : `t${q.step}.m`)) repeatedRecorded++;
    }
  };
  try {
    let p = await tack([...base, "--compact-at", "2500", ...sandboxArgs, ...(opts.args ?? []), TASK],
      { ...env, TACK_CRASH_AT: opts.crashAt }, ws);
    procs.push(p);
    let end = p.code === 0 ? "completed" : p.signal === "SIGKILL" ? "" : "error";
    let pendingResolve: string | undefined;
    for (let i = 0; !end && i < 8; i++) {
      const snapshot = journalOf(ws), at = Date.now();
      p = await tack(["recover", "last", "-w", ws, ...recoverArgs, ...(pendingResolve ? ["--resolve", pendingResolve] : [])],
        { ...env, TACK_CRASH_AT: opts.recoverCrashes?.[i] }, ws);
      procs.push(p);
      checkRepeats(snapshot, at);
      if (pendingResolve) { resolved.push(pendingResolve); pendingResolve = undefined; }
      if (p.signal === "SIGKILL") continue;
      if (p.code === 0) end = "completed";
      else if (p.code === 3) {
        halts.push(p.stderr.trim());
        const op = /\n\s+(t\d+\.c\d+) \(/.exec(p.stderr)?.[1];
        if (opts.resolve && op && !resolved.some((r) => r.startsWith(op))) pendingResolve = `${op}=${opts.resolve}`;
        else if (halts.length >= (opts.haltAttempts ?? 1)) end = "halted";
      } else end = "error";
    }
    return { ws, procs, end: end || "gave_up", halts, resolved, repeatedRecorded,
      invalidRequests: mock.requests.filter((q) => q.error).length, requests: mock.requests };
  } finally {
    mock.stop();
  }
}

/** The tool operations in the log, in order, and the run_end entry. */
export function logFacts(ws: string) {
  const log = logOf(ws);
  const toolOps = log.filter((e) => e.event === "tool_exec").map((e) => e.op as string);
  const end = log.find((e) => e.event === "run_end");
  const sum = { inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0 };
  for (const e of log.filter((x) => x.event === "model_turn" || x.event === "compaction_call")) {
    for (const k of Object.keys(sum) as (keyof typeof sum)[]) sum[k] += e.usage[k];
  }
  return { log, toolOps, end, usageSum: sum, modelTurns: log.filter((e) => e.event === "model_turn").length };
}

export const sha = (s: string) => createHash("sha256").update(s).digest("hex");

/** What an uninterrupted run produces, to compare recovered runs with. */
export interface Reference { toolOps: string[]; effects: string[]; usageSum: Record<string, number>; modelTurns: number; notes: string; final: string }

/** The model's final answer: the text of the last model turn in the log. */
export const finalAnswer = (log: Record<string, any>[]): string =>
  String(log.filter((e) => e.event === "model_turn").at(-1)?.text ?? "");

export async function reference(): Promise<Reference> {
  const o = await scenario({});
  if (o.end !== "completed") throw new Error(`reference run did not complete: ${o.procs[0]!.stderr.slice(-500)}`);
  const f = logFacts(o.ws);
  if (f.end?.reason !== "completed" || finalAnswer(f.log) !== FINAL || o.procs[0]!.stdout.trim() !== FINAL) {
    throw new Error("Reference run exited without recording and printing the scripted final answer");
  }
  return { toolOps: f.toolOps, effects: effects(o.ws), usageSum: f.usageSum, modelTurns: f.modelTurns,
    notes: readFileSync(join(o.ws, "notes.txt"), "utf8"), final: finalAnswer(f.log) };
}

/** The ways a crash-and-recover run can be wrong. Empty means correct. */
export interface Check {
  violations: string[];
  duplicateEffects: number;
  lostConfirmedOps: number;
  wrongOrder: boolean;
  accountingError: boolean;
  correct: boolean;
}

export function check(o: Outcome, ref: Reference): Check {
  const v: string[] = [];
  const counts = new Map<string, number>();
  for (const e of effects(o.ws)) counts.set(e, (counts.get(e) ?? 0) + 1);
  const duplicateEffects = [...counts.values()].reduce((s, n) => s + Math.max(0, n - 1), 0);
  if (duplicateEffects) v.push(`duplicate effects: ${effects(o.ws).join(",")}`);
  if (o.repeatedRecorded) v.push(`${o.repeatedRecorded} recorded model calls requested again`);
  if (o.invalidRequests) v.push(`${o.invalidRequests} invalid provider requests`);
  if (o.end !== "completed" && o.end !== "halted") v.push(`ended as ${o.end}: ${o.procs.at(-1)!.stderr.slice(-400)}`);
  let lostConfirmedOps = 0, wrongOrder = false, accountingError = false, correct = false;
  if (o.end === "completed") {
    const f = logFacts(o.ws);
    if (f.end?.reason !== "completed") v.push("missing completed run_end");
    // Every operation of the reference ran and was logged once, in the same order.
    lostConfirmedOps = ref.toolOps.filter((op) => !f.toolOps.includes(op)).length;
    if (lostConfirmedOps) v.push(`lost operations: ${ref.toolOps.filter((op) => !f.toolOps.includes(op)).join(",")}`);
    wrongOrder = JSON.stringify(f.toolOps) !== JSON.stringify(ref.toolOps);
    if (wrongOrder) v.push(`tool order ${f.toolOps.join(",")} != ${ref.toolOps.join(",")}`);
    if (JSON.stringify(effects(o.ws)) !== JSON.stringify(ref.effects) && !o.resolved.length) {
      const bashOps = f.log
        .filter((e) => e.event === "tool_exec" && e.name === "bash")
        .map((e) => `${e.op}(exit=${e.exit_code},sig=${e.signal},err=${e.is_error}):${JSON.stringify(String(e.output ?? "").slice(0, 200))}`);
      v.push(`effects ${effects(o.ws).join(",")} (A=${counter(o.ws, "A")},B=${counter(o.ws, "B")}) [${bashOps.join("; ")}]`);
    }
    accountingError = JSON.stringify(f.usageSum) !== JSON.stringify(ref.usageSum) || f.modelTurns !== ref.modelTurns ||
      (f.end?.totals !== undefined && JSON.stringify(f.end.totals) !== JSON.stringify(ref.usageSum));
    if (accountingError) v.push(`accounting: log ${JSON.stringify(f.usageSum)} end ${JSON.stringify(f.end?.totals)} turns ${f.modelTurns}`);
    if (journalOf(o.ws).length) v.push("journal not deleted after sealing");
    const verified = ExecutionLog.verifyFile(join(runDirOf(o.ws), "log", "execution.log.jsonl"));
    if (!verified.ok) v.push(`tack verify fails: ${verified.error}`);
    const answer = finalAnswer(f.log);
    if (answer !== ref.final) v.push(`final answer "${answer}" != reference "${ref.final}"`);
    const printed = o.procs.map((p) => p.stdout.trim()).filter(Boolean).at(-1);
    if (printed !== undefined && printed !== ref.final) v.push(`printed answer "${printed}" != reference`);
    correct = readFileSync(join(o.ws, "notes.txt"), "utf8") === ref.notes && answer === ref.final;
    if (readFileSync(join(o.ws, "notes.txt"), "utf8") !== ref.notes) v.push("final workspace differs from the reference");
  } else if (o.end === "halted") {
    for (const h of o.halts) if (!h.includes("outcome unknown") && !h.includes("nothing ran")) v.push(`halt without a precise reason: ${h.slice(0, 200)}`);
  }
  return { violations: v, duplicateEffects, lostConfirmedOps, wrongOrder, accountingError, correct };
}

/** Every crash point an uninterrupted run reaches, as name:n. */
export async function tracePoints(): Promise<string[]> {
  const ws = workspace();
  const mock = startMock();
  const file = join(ws, "..", `trace-${Date.now()}.txt`);
  writeFileSync(file, "");
  try {
    const p = await tack(["--provider", "claude-api", "--model", "claude-sonnet-5-5", "--price", "3,15", "-w", ws, "--compact-at", "2500", ...sandboxArgs, TASK],
      { ...process.env, ANTHROPIC_API_KEY: "test-key", ANTHROPIC_BASE_URL: mock.url, TACK_CRASH_TRACE: file }, ws);
    if (p.code !== 0 || p.stdout.trim() !== FINAL || logFacts(ws).end?.reason !== "completed") throw new Error("trace run failed");
    return readFileSync(file, "utf8").split("\n").filter(Boolean);
  } finally { mock.stop(); }
}

/** Seeded choice, so a failing scenario can be run again exactly. */
export function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Crash points of a recovery process, killed at a seeded one of its first hits. */
export const RECOVERY_POINTS = ["recover.locked:1", "journal.before-write:1", "journal.before-sync:2", "checkpoint.before-rename:1",
  "checkpoint.before-record:1", "model.before-call:1", "model.after-save:1", "tool.after-intent:1", "tool.before-done:1",
  "transcript.before-rename:1", "turn.after-results:1", "finish.before-run-end:1", "seal.before-link:1", "finish.after-seal:1"];
