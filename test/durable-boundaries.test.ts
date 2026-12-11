/** Recovery boundaries the crash sweep can't reach by killing at a point: races, tampering, signals, leftovers. */
import { expect, test } from "bun:test";
import { chmodSync, existsSync, readFileSync, readdirSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { recoveryDir } from "../src/journal.ts";
import { ExecutionLog } from "../src/log.ts";
import { sweepRecovery } from "../src/recover.ts";
import { counter, effects, increment, journalOf, logOf, recoverArgs, runDirOf, sandboxArgs, scenario, startMock, tack, TASK, workspace } from "./durable-harness.ts";
import { hasLoopback, hasSandbox } from "./host.ts";

const t = hasLoopback ? test : test.skip;
const ts = hasLoopback && hasSandbox ? test : test.skip;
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

t("two recoveries at once: one continues, the other is refused while the first holds the run", async () => {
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

t("a changed checkpoint halts recovery instead of continuing from it", async () => {
  const c = await crashed("tool.after-done:2");
  const dir = recoveryDir(idOf(c.ws));
  const cp = readdirSync(dir).find((f) => f.startsWith("checkpoint-"))!;
  writeFileSync(join(dir, cp), readFileSync(join(dir, cp), "utf8") + "\ninjected\n");
  const p = await c.recover();
  c.mock.stop();
  expect(p.code).toBe(3);
  expect(p.stderr).toContain("does not match its recorded hash");
}, SLOW);

t("a changed execution log halts recovery", async () => {
  const c = await crashed("tool.after-done:3");
  const log = join(runDirOf(c.ws), "log", "execution.log.jsonl");
  chmodSync(log, 0o644);
  writeFileSync(log, readFileSync(log, "utf8").replace('"run_start"', '"run_started"'));
  const p = await c.recover();
  c.mock.stop();
  expect(p.code).toBe(3);
  expect(p.stderr).toContain("can't be trusted");
}, SLOW);

t("an edit that reached the file before its result was saved is recognised as applied, not run twice", async () => {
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

t("an edit whose file changed in between halts with outcome unknown", async () => {
  const c = await crashed("tool.after-intent:3");
  writeFileSync(join(c.ws, "notes.txt"), "someone else wrote this\n");
  const p = await c.recover();
  c.mock.stop();
  expect(p.code).toBe(3);
  expect(p.stderr).toContain("outcome unknown");
  expect(p.stderr).toContain("matches neither");
}, SLOW);

ts("a run started with --sandbox none is not recovered without --recover-unsandboxed", async () => {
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

t("SIGTERM leaves the run recoverable; SIGINT seals it", async () => {
  for (const [sig, sealed] of [["SIGTERM", false], ["SIGINT", true]] as const) {
    const ws = workspace();
    const mock = startMock(undefined, { delayMs: 200 });
    const p = Bun.spawn(["bun", join(import.meta.dir, "..", "src", "index.ts"), ...base(ws), ...sandboxArgs, TASK],
      { cwd: ws, env: envFor(mock.url), stdout: "ignore", stderr: "pipe" });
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

t("a command still running from the crashed process halts recovery; --kill-orphans stops it and the outcome stays unknown", async () => {
  const script = [[{ name: "bash", input: { command: `sleep 4; ${increment("A")}` } }]];
  const ws = workspace();
  const mock = startMock(script);
  const p = Bun.spawn(["bun", join(import.meta.dir, "..", "src", "index.ts"), ...base(ws), ...sandboxArgs, TASK],
    { cwd: ws, env: envFor(mock.url), stdout: "ignore", stderr: "ignore" });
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

t("tack recover --discard seals the run and deletes its raw journal", async () => {
  const c = await crashed("tool.after-done:2");
  const p = await c.recover(["--discard"]);
  c.mock.stop();
  expect(p.code).toBe(0);
  expect(existsSync(recoveryDir(idOf(c.ws)))).toBe(false);
  expect(ExecutionLog.verifyFile(join(runDirOf(c.ws), "log", "execution.log.jsonl")).ok).toBe(true);
  expect(logOf(c.ws).find((e) => e.event === "run_end")!.reason).toBe("discarded");
}, SLOW);

t("journals untouched for 7 days are deleted; tack runs lists recoverable runs", async () => {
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

t("a recovered run reuses the turn's saved results and never repeats a finished bash call", async () => {
  // Killed between the two calls of turn 3: the search is done, the increment of B not started.
  const o = await scenario({ crashAt: "tool.after-done:5" });
  expect(o.end).toBe("completed");
  expect(counter(o.ws, "B")).toBe(1);
  const rec = logOf(o.ws).find((e) => e.event === "recovery")!;
  expect(rec.reused).toContain("t3.c0");
}, SLOW);
