/** Recovery boundaries the crash sweep can't reach by killing at a point: races, tampering, signals, leftovers. */
import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { recoveryDir } from "../src/journal.ts";
import { ExecutionLog } from "../src/log.ts";
import { sweepRecovery } from "../src/recover.ts";
import { counter, effects, increment, journalOf, logOf, recoverArgs, runDirOf, sandboxArgs, scenario, startMock, tack, TASK, workspace } from "./durable-harness.ts";
import { hasSandbox } from "./host.ts";
import { CLI } from "./helpers.ts";
import { spawnFixture } from "./mock-transport.ts";

const ts = hasSandbox ? test : test.skip;
const SLOW = 120_000;
const base = (ws: string) => ["--provider", "claude-api", "--model", "claude-sonnet-5-5", "--price", "3,15", "-w", ws];
const envFor = (url: string, extra: Record<string, string> = {}) => ({ ...process.env, ANTHROPIC_API_KEY: "k", ANTHROPIC_BASE_URL: url, ...extra });
const idOf = (ws: string) => runDirOf(ws).split("/").at(-1)!;

/** Starts a run that is killed at `crashAt`, and returns what's needed to recover it. */
async function crashed(crashAt: string, args: string[] = sandboxArgs, script?: Parameters<typeof startMock>[0], delayMs?: number) {
  const ws = workspace();
  const mock = startMock(script, { delayMs });
  const p = await tack([...base(ws), ...args, TASK], envFor(mock.url, { TACK_CRASH_AT: crashAt }), ws);
  expect(p.signal).toBe("SIGKILL");
  return { ws, mock, recover: (more: string[] = recoverArgs, env: Record<string, string> = {}) => tack(["recover", "last", "-w", ws, ...more], envFor(mock.url, env), ws) };
}

test("two recoveries at once: one continues, the other is refused while the first holds the run", async () => {
  const c = await crashed("model.after-save:2", sandboxArgs, undefined, 0);
  c.mock.stop();
  const slow = startMock(undefined, { delayMs: 150 });
  const env = envFor(slow.url);
  const [a, b] = await Promise.all([
    tack(["recover", "last", "-w", c.ws, ...recoverArgs], env, c.ws),
    Bun.sleep(400).then(() => tack(["recover", "last", "-w", c.ws, ...recoverArgs], env, c.ws)),
  ]);
  slow.stop();
  const codes = [a.code, b.code].sort();
  expect(codes).toEqual([0, 3]);
  expect([a, b].find((p) => p.code === 3)!.stderr).toContain("is owned by");
  expect(effects(c.ws)).toEqual(["A", "B"]);
}, SLOW);

test("a changed checkpoint halts recovery instead of continuing from it", async () => {
  const c = await crashed("tool.after-done:2");
  const dir = recoveryDir(idOf(c.ws));
  const cp = readdirSync(dir).find((f) => f.startsWith("checkpoint-"))!;
  writeFileSync(join(dir, cp), readFileSync(join(dir, cp), "utf8") + "\ninjected\n");
  const p = await c.recover();
  c.mock.stop();
  expect(p.code).toBe(3);
  expect(p.stderr).toContain("does not match its recorded hash");
}, SLOW);

test("a changed execution log halts recovery", async () => {
  const c = await crashed("tool.after-done:3");
  const log = join(runDirOf(c.ws), "log", "execution.log.jsonl");
  chmodSync(log, 0o644);
  writeFileSync(log, readFileSync(log, "utf8").replace('"run_start"', '"run_started"'));
  const p = await c.recover();
  c.mock.stop();
  expect(p.code).toBe(3);
  expect(p.stderr).toContain("can't be trusted");
}, SLOW);

test("an edit that reached the file before its result was saved is recognised as applied, not run twice", async () => {
  // tool.before-done hits: t1.c0 (bash), t1.c1 (read), t2.c0 (the edit v1 -> v2).
  const c = await crashed("tool.before-done:3");
  expect(readFileSync(join(c.ws, "notes.txt"), "utf8")).toBe("version v2\n");
  const p = await c.recover();
  c.mock.stop();
  expect(p.code).toBe(0);
  const rec = logOf(c.ws).find((e) => e.event === "recovery")!;
  expect(rec.decisions["t2.c0"].kind).toBe("applied");
  expect(readFileSync(join(c.ws, "notes.txt"), "utf8")).toBe("version v2\n");
}, SLOW);

test("an edit whose file changed in between halts with outcome unknown", async () => {
  const c = await crashed("tool.after-intent:3");
  writeFileSync(join(c.ws, "notes.txt"), "someone else wrote this\n");
  const p = await c.recover();
  c.mock.stop();
  expect(p.code).toBe(3);
  expect(p.stderr).toContain("outcome unknown");
  expect(p.stderr).toContain("matches neither");
}, SLOW);

test("a run started with --sandbox none is not recovered without --recover-unsandboxed", async () => {
  const c = await crashed("model.after-save:2", ["--sandbox", "none", "--network"]);
  const refused = await c.recover([]);
  expect(refused.code).toBe(3);
  expect(refused.stderr).toContain("--recover-unsandboxed");
  // Trusting the files is not the same as granting the elevation: without --sandbox none --network the tools differ.
  const ok = await c.recover(["--recover-unsandboxed", "--sandbox", "none", "--network"]);
  c.mock.stop();
  expect(ok.code).toBe(0);
  expect(logOf(c.ws).find((e) => e.event === "recovery")!.elevations_dropped).toEqual([]);
}, SLOW);

ts("elevations are never restored: a run with --network must be given it again", async () => {
  const c = await crashed("model.after-save:2", ["--network"]);
  const without = await c.recover([]);
  expect(without.code).not.toBe(0);
  expect(without.stderr).toContain("tools differ");
  const withIt = await c.recover(["--network"]);
  c.mock.stop();
  expect(withIt.code).toBe(0);
}, SLOW);

test("SIGTERM leaves the run recoverable; SIGINT seals it", async () => {
  for (const [sig, sealed] of [["SIGTERM", false], ["SIGINT", true]] as const) {
    const ws = workspace();
    const mock = startMock(undefined, { delayMs: 200 });
    const p = spawnFixture(CLI, [...base(ws), ...sandboxArgs, TASK], envFor(mock.url), ws);
    await Bun.sleep(1500);
    p.kill(sig);
    await p.exited;
    mock.stop();
    const log = join(runDirOf(ws), "log", "execution.log.jsonl");
    expect(ExecutionLog.isSealed(log)).toBe(sealed);
    expect(journalOf(ws).length > 0).toBe(!sealed);
    if (!sealed) expect(logOf(ws).some((e) => e.event === "run_suspended")).toBe(true);
  }
}, SLOW);

test("a command still running from the crashed process halts recovery; --kill-orphans stops it and the outcome stays unknown", async () => {
  const script = [[{ name: "bash", input: { command: `sleep 4; ${increment("A")}` } }]];
  const ws = workspace();
  const mock = startMock(script);
  const p = spawnFixture(CLI, [...base(ws), ...sandboxArgs, TASK], envFor(mock.url), ws);
  await Bun.sleep(1500);
  p.kill("SIGKILL");
  await p.exited;
  const r1 = await tack(["recover", "last", "-w", ws, ...recoverArgs], envFor(mock.url), ws);
  const r2 = await tack(["recover", "last", "-w", ws, ...recoverArgs, "--kill-orphans"], envFor(mock.url), ws);
  await Bun.sleep(4000);
  mock.stop();
  // Linux bwrap kills its sandbox with Tack (--die-with-parent), so there may be nothing left over there.
  expect(r1.code).toBe(3);
  expect(r1.stderr).toContain("outcome unknown");
  expect(r2.code).toBe(3);
  if (r1.stderr.includes("still running")) expect(r2.stderr).toContain("--kill-orphans");
  expect(counter(ws, "A")).toBe(0); // the orphan was stopped before it incremented
}, SLOW);

test("tack recover --discard seals the run and deletes its raw journal", async () => {
  const c = await crashed("tool.after-done:2");
  const p = await c.recover(["--discard"]);
  c.mock.stop();
  expect(p.code).toBe(0);
  expect(existsSync(recoveryDir(idOf(c.ws)))).toBe(false);
  expect(ExecutionLog.verifyFile(join(runDirOf(c.ws), "log", "execution.log.jsonl")).ok).toBe(true);
  expect(logOf(c.ws).find((e) => e.event === "run_end")!.reason).toBe("discarded");
}, SLOW);

test("journals untouched for 7 days are deleted; tack runs lists recoverable runs", async () => {
  const c = await crashed("tool.after-done:2");
  c.mock.stop();
  const runs = await tack(["runs", "--plain", "-w", c.ws], process.env as Record<string, string>, c.ws);
  expect(runs.stdout).toContain("recoverable");
  const journal = join(recoveryDir(idOf(c.ws)), "journal.jsonl");
  const old = (Date.now() - 8 * 86_400_000) / 1000;
  utimesSync(journal, old, old);
  expect(sweepRecovery()).toContain(idOf(c.ws));
  expect(existsSync(journal)).toBe(false);
}, SLOW);

test("a recovered run reuses the turn's saved results and never repeats a finished bash call", async () => {
  // Killed between the two calls of turn 3: the search is done, the increment of B not started.
  const o = await scenario({ crashAt: "tool.after-done:5" });
  expect(o.end).toBe("completed");
  expect(counter(o.ws, "B")).toBe(1);
  const rec = logOf(o.ws).find((e) => e.event === "recovery")!;
  expect(rec.reused).toContain("t3.c0");
}, SLOW);

ts("an approval is never carried over a crash: recovery asks again, and an unattended recovery is denied", async () => {
  const script = [[{ name: "bash_outside_sandbox", input: { command: increment("A"), reason: "needs the counter" } }]];
  // Killed after intent, before the gate released the command: it never ran.
  const c = await crashed("tool.after-intent:1", ["--approve-unsandboxed"], script);
  const denied = await c.recover([]);
  expect(denied.code).toBe(0);
  expect(counter(c.ws, "A")).toBe(0);
  const exec = logOf(c.ws).filter((e) => e.event === "tool_exec" && e.op === "t1.c0");
  expect(exec.length).toBe(1);
  expect(exec[0]!.is_error).toBe(true);
  // The original run was approved by its flag; the recovered call was asked again and nobody could approve.
  const asked = logOf(c.ws).filter((e) => e.event === "sandbox_escape").map((e) => e.decided_by);
  expect(asked).toEqual(["unattended"]);

  // The same crash, recovered with the approval given again: it runs once.
  const again = await crashed("tool.after-intent:1", ["--approve-unsandboxed"], script);
  const approved = await again.recover(["--approve-unsandboxed"]);
  again.mock.stop(); c.mock.stop();
  expect(approved.code).toBe(0);
  expect(counter(again.ws, "A")).toBe(1);
}, SLOW);

test("the time limit counts active time only: downtime between the crash and recovery is not charged", async () => {
  const c = await crashed("model.after-save:2", [...sandboxArgs, "--max-time", "0.1"]); // 6 s of active time
  await Bun.sleep(7000);
  const p = await c.recover();
  c.mock.stop();
  expect(p.code).toBe(0);
  const log = logOf(c.ws);
  expect(log.find((e) => e.event === "recovery")!.downtime_ms).toBeGreaterThanOrEqual(7000);
  const end = log.find((e) => e.event === "run_end")!;
  expect(end.reason).toBe("completed");
  expect(end.elapsed_ms).toBeLessThan(6000);
}, SLOW);

test("--on-unknown skip continues past a started bash call without running it again; the choice is in the log", async () => {
  const o = await scenario({ crashAt: "tool.before-done:1", args: ["--on-unknown", "skip"] });
  expect(o.end).toBe("completed");
  expect(counter(o.ws, "A")).toBe(1);
  const log = logOf(o.ws);
  expect(log.find((e) => e.event === "run_start")!.on_unknown).toBe("skip");
  const d = log.find((e) => e.event === "recovery")!.decisions["t1.c0"];
  expect(d.kind).toBe("skip");
  expect(d.why).toContain("--on-unknown skip");
  expect(String(log.find((e) => e.event === "tool_exec" && e.op === "t1.c0")!.output)).toContain("Outcome unknown");
}, SLOW);

test("--on-unknown retry runs a started bash call again, accepting the duplicate", async () => {
  const o = await scenario({ crashAt: "tool.before-done:1", args: ["--on-unknown", "retry"] });
  expect(o.end).toBe("completed");
  expect(counter(o.ws, "A")).toBe(2);
  expect(logOf(o.ws).find((e) => e.event === "recovery")!.decisions["t1.c0"].kind).toBe("rerun");
}, SLOW);

test("--on-unknown is fixed at run start: recover refuses to change it, and the default is halt", async () => {
  const c = await crashed("tool.before-done:1");
  const p = await c.recover([...recoverArgs, "--on-unknown", "skip"]);
  const q = await c.recover();
  c.mock.stop();
  expect(p.code).toBe(3);
  expect(p.stderr).toContain("chosen when a run starts");
  expect(q.code).toBe(3);
  expect(logOf(c.ws).find((e) => e.event === "run_start")!.on_unknown).toBe("halt");
  const bad = await tack([...base(c.ws), "--on-unknown", "maybe", TASK], envFor("http://127.0.0.1:9"), c.ws);
  expect(bad.code).not.toBe(0);
  expect(bad.stderr).toContain("halt, skip or retry");
}, SLOW);

ts("pending reads use only grants explicitly given to recovery", async () => {
  const shared = mkdtempSync(join(tmpdir(), "tack-shared-"));
  const path = join(shared, "data");
  writeFileSync(path, "GRANTED-MARKER");
  for (const regrant of [false, true]) {
    const args = ["--allow-read", shared];
    const c = await crashed("model.after-save:1", args, [[{ name: "read", input: { path } }]]);
    try {
      expect((await c.recover(regrant ? args : [])).code).toBe(0);
      const entries = logOf(c.ws);
      expect(entries.find(e => e.event === "recovery")!.allowed_read).toHaveLength(regrant ? 1 : 0);
      const result = entries.find(e => e.event === "tool_exec")!;
      expect(result.is_error).toBe(!regrant);
      expect(String(result.output).includes("GRANTED-MARKER")).toBe(regrant);
    } finally { c.mock.stop(); }
  }
}, SLOW);

ts("an MCP call is journaled before it is sent, and a halt names it", async () => {
  const config = mkdtempSync(join(tmpdir(), "tack-durable-mcp-"));
  const ws = workspace();
  const server = join(ws, "mock-mcp.js");
  writeFileSync(server, `
let buf = "";
process.stdin.setEncoding("utf8").on("data", (c) => { buf += c; let i;
  while ((i = buf.indexOf("\\n")) >= 0) { const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1);
    const r = m.method === "initialize" ? { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "a", version: "1" } }
      : m.method === "tools/list" ? { tools: [{ name: "echo", inputSchema: { type: "object" } }] }
      : { content: [{ type: "text", text: "echoed" }] };
    if (m.id !== undefined) process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: r }) + "\\n"); } });`);
  writeFileSync(join(config, "mcp.json"), JSON.stringify({ servers: { alpha: { command: ["bun", server], policy: "allow" } } }), { mode: 0o600 });
  const script = [[{ name: "bash", input: { command: `tack mcp alpha echo --json '{"text":"hi"}'` } }]];
  const env = { TACK_CONFIG_DIR: config };
  const mock = startMock(script);
  const killed = await tack([...base(ws), ...sandboxArgs, TASK], envFor(mock.url, { ...env, TACK_CRASH_AT: "mcp.after-sent:1" }), ws);
  expect(killed.signal).toBe("SIGKILL");
  const r1 = await tack(["recover", "last", "-w", ws, ...recoverArgs], envFor(mock.url, env), ws);
  const r2 = await tack(["recover", "last", "-w", ws, ...recoverArgs, "--kill-orphans"], envFor(mock.url, env), ws);
  mock.stop();
  expect(r1.code).toBe(3);
  expect(r1.stderr).toContain("outcome unknown");
  expect(r1.stderr).toContain("sent MCP alpha echo");
  expect(r2.code).toBe(3);
}, SLOW);
