/** `tack recover`: list unsealed runs, continue one, finish one that was sealing, or discard one. */
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { canonical } from "./paths.ts";
import { ExecutionLog } from "./log.ts";
import { recoveryDir } from "./journal.ts";
import { describeHolder, RunLock } from "./durable.ts";
import { Halt, prepareRecovery, recoveryValues, sweepRecovery, type Recovered, type Values } from "./recover.ts";
import { listRuns, resolveRun } from "./session.ts";
import { openChatView, type ChatView } from "./chat-view.ts";

type RunFn = (values: Values, task: string, chat: ChatView | undefined, prepare: undefined, session: undefined, recovered: Recovered) => Promise<number>;

/** True when the run had turned its sandbox off from the chat (/sandbox off) and not back on. */
export function sandboxWasOff(log: ExecutionLog): boolean {
  let off = false;
  for (let seq = 1, e = log.entry(seq); e; e = log.entry(++seq)) if (e.event === "sandbox_change") off = e.mode === "none";
  return off;
}

export const HALTED = 3;
const err = (s: string) => process.stderr.write(s + "\n");

function exitFor(reason: string): number {
  if (reason === "verified" || reason === "completed") return 0;
  if (reason === "interrupted") return 130;
  return ["max_time", "max_cost", "max_turns"].includes(reason) ? 2 : 1;
}

/** Parses repeated --resolve op=skip|rerun. */
export function parseResolve(raw: string[]): Map<string, string> {
  const m = new Map<string, string>();
  for (const r of raw) {
    const hit = /^(t\d+\.c\d+)=(skip|rerun)$/.exec(r.trim());
    if (!hit) throw new Error(`--resolve takes <op>=skip or <op>=rerun, like t3.c0=skip; got "${r}"`);
    m.set(hit[1]!, hit[2]!);
  }
  return m;
}

type Report = (result: Record<string, unknown>) => void;

/** The run was sealing when it stopped. Preserve the committed outcome. */
function finalize(r: Recovered, report: Report): number {
  const end = r.rj.journal.latest("end")!;
  const reason = String(end.reason);
  if (r.log.opSeq("end", "run_end") === undefined) {
    r.log.append({ event: "run_end", op: "end", reason, status: end.status, check: end.check, finished_by_recovery: true, ...r.report });
  }
  r.log.seal();
  report((end.outcome as Record<string, unknown> | undefined) ?? { reason, run_id: r.runId, log: r.log.path });
  r.rj.discard();
  err(`[tack] run ${r.runId} had already ended (${reason}); its log is now sealed.`);
  return exitFor(reason);
}

/** Seals a run as discarded and deletes its raw recovery data. */
function discard(runDir: string, runId: string): number {
  const dir = recoveryDir(runId);
  const lock = RunLock.acquire(dir);
  if (!(lock instanceof RunLock)) { err(`[tack] run ${runId} is owned by ${describeHolder(lock)}`); return HALTED; }
  const logPath = join(runDir, "log", "execution.log.jsonl");
  let sealed = ExecutionLog.isSealed(logPath);
  if (!sealed) {
    try {
      const { log } = ExecutionLog.reopen(join(runDir, "log"));
      if (log.opSeq("end", "run_end") === undefined) log.append({ event: "run_end", op: "end", reason: "discarded" });
      log.seal();
      sealed = true;
    } catch (e) {
      err(`[tack] the log of ${runId} can't be sealed (${(e as Error).message}); deleting its recovery data anyway.`);
    }
  }
  rmSync(dir, { recursive: true, force: true });
  lock.release();
  err(`[tack] run ${runId} discarded${sealed ? " and sealed" : ""}; its recovery data is deleted.`);
  return 0;
}

export async function recoverCli(values: Values, ref: string | undefined, version: string, run: RunFn, report: Report): Promise<number> {
  const workspace = canonical(resolve((values.workspace as string | undefined) ?? "."));
  sweepRecovery();
  if (!ref) {
    const rows = listRuns(workspace).filter((r) => r.reason === "recoverable" || r.reason === "halted" || r.reason === "running");
    process.stdout.write(rows.length
      ? rows.map((r) => `${r.runId}\t${r.reason}\t${r.task.replace(/\s+/g, " ").slice(0, 60)}`).join("\n") + "\n"
      : "No unsealed runs with recovery data in this workspace.\n");
    return 0;
  }
  const runDir = resolveRun(workspace, ref);
  const runId = runDir.split("/").at(-1)!;
  if (values.discard) return discard(runDir, runId);
  if (values["on-unknown"] !== undefined) {
    err("[tack] --on-unknown is chosen when a run starts and can't change on recovery; use --resolve <op>=skip|rerun for one operation.");
    return HALTED;
  }
  const sealedLog = join(runDir, "log", "execution.log.jsonl");
  if (ExecutionLog.isSealed(sealedLog) && existsSync(recoveryDir(runId))) {
    // Killed after sealing, before the raw journal was deleted: the run is finished; finish the clean-up.
    const lock = RunLock.acquire(recoveryDir(runId));
    if (!(lock instanceof RunLock)) { err(`[tack] run ${runId} is owned by ${describeHolder(lock)}`); return HALTED; }
    rmSync(recoveryDir(runId), { recursive: true, force: true });
    lock.release();
    const end = readFileSync(sealedLog, "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>).find((e) => e.event === "run_end");
    err(`[tack] run ${runId} had already finished and been sealed; its leftover recovery data is deleted.`);
    const reason = String(end?.reason ?? "unknown");
    report({ reason, check: end?.check, run_id: runId, log: sealedLog });
    return exitFor(reason);
  }

  let prepared;
  try {
    prepared = prepareRecovery(runDir, {
      resolve: parseResolve((values.resolve as string[] | undefined) ?? []),
      killOrphans: !!values["kill-orphans"],
      recoverUnsandboxed: !!values["recover-unsandboxed"],
    }, version);
  } catch (e) {
    if (!(e instanceof Halt)) throw e;
    err(`[tack] ${e.message}`);
    return HALTED;
  }
  if ("finalize" in prepared) return finalize(prepared.finalize, report);
  const r = prepared.recovered;
  const isChat = !!r.meta.chat;
  if (isChat && !(process.stdin.isTTY && process.stdout.isTTY)) {
    prepared.lock.release();
    err(`[tack] run ${runId} was a chat: recover it in a terminal, where you can answer it (tack recover ${runId}). Nothing was changed.`);
    return HALTED;
  }
  const { values: v, dropped } = recoveryValues(r.meta.values as Values, values);
  // The original -w may be relative or omitted. prepareRecovery verified the absolute path.
  v.workspace = String(r.meta.workspace);
  // A /sandbox off from the chat is a permission too: the recovered run starts with the sandbox on.
  if (isChat && sandboxWasOff(r.log)) dropped.push("sandbox-off-in-chat");
  if (!existsSync(join(runDir, "transcript.md"))) err(`[tack] transcript missing; restoring it from the checkpoint`);
  r.report = { ...r.report, elevations_dropped: dropped };
  const flags = dropped.filter((d) => d !== "sandbox-off-in-chat");
  if (flags.length) err(`[tack] not restored from before the crash: --${flags.join(", --")}. Pass them again to grant them.`);
  if (flags.length < dropped.length) err("[tack] not restored from before the crash: /sandbox off from the chat. The sandbox is on; type /sandbox off to turn it off again.");
  err(`[tack] recovering run ${runId} from turn ${r.turn}`);
  if (!isChat) return run(v, String(r.meta.task), undefined, undefined, undefined, r);
  const chat = await openChatView(String(r.meta.workspace), String(r.meta.model), v.effort as string | undefined);
  try {
    chat.activity(`Recovered run ${runId} from turn ${r.turn}.${dropped.includes("sandbox-off-in-chat") ? " The sandbox is on again; type /sandbox off to turn it off." : ""}`);
    const reused = Array.isArray(r.report.reused) ? r.report.reused.length : 0;
    chat.activity("Task: " + String(r.meta.task).slice(0,180) + "\n" +
      (r.waiting ? "Waiting for your next message" : "Continuing from checkpoint") + " · " + reused + " saved tool results · " +
      r.restore.unaccountedCalls + " calls with uncertain usage. Edit undo starts fresh.");
    return await run(v, String(r.meta.task), chat, undefined, undefined, r);
  } finally {
    chat.close();
  }
}
