import { type AnimEvent } from "./anim/state.ts";
import { type CommandProgress } from "./anim/command.ts";
import { Changes, type Change } from "./changes.ts";
import { checkFeedback, runCheck, SELF_REVIEW, type Acceptance, type CheckResult } from "./check.ts";
import { crashPoint } from "./crash.ts";
import { type RunJournal, toolClass } from "./durable.ts";
import type { ExecutionLog } from "./log.ts";
import type { Recovered } from "./recover.ts";
import type { ToolRuntime } from "./tools.ts";
import type { Transcript } from "./transcript.ts";
import type { ModelResponse, ToolCall, ToolResult } from "./types.ts";
import type { Chat } from "./runner.ts";

export interface ToolExecutorDeps {
  workspace: string;
  allowRead: readonly string[];
  runtime: ToolRuntime;
  changes: Changes;
  rj: RunJournal;
  log: ExecutionLog;
  transcript: Transcript;
  recovered?: Recovered;
  chat?: Chat;
  progress?: CommandProgress;
  plan?: Acceptance;
  maxTurns: number;
  maxTimeMs: number;
  bashTimeoutMs: number;
  maxResultChars: number;
  startedAt: number;
  emit: (event: AnimEvent) => void;
  atCostLimit: () => boolean;
  stop: (reason: string, message: string) => number;
  finish: (reason: string, extra?: Record<string, unknown>) => void;
  err: (s: string) => void;
  setCheckGroup: (pgid: number | undefined) => void;
  setCheck: (result: CheckResult | undefined) => void;
  getReviewTurn: () => number | undefined;
  setReviewTurn: (turn: number) => void;
  isInterrupted: () => boolean;
  setCurrentOp: (op: string | undefined) => void;
}

export function createToolExecutor(deps: ToolExecutorDeps) {
  const {
    workspace, allowRead, runtime, changes, rj, log, transcript, recovered,
    chat, progress, plan, maxTurns, maxTimeMs, bashTimeoutMs, maxResultChars,
    startedAt, emit, atCostLimit, stop, finish, err,
  } = deps;

  const durableTool = async (op: string, turn: number, index: number, call: ToolCall): Promise<ToolResult> => {
    deps.setCurrentOp(op);
    const saved = rj.journal.find(op, "done");
    if (saved) return runtime.record(call, saved.raw as Parameters<typeof runtime.record>[1], op, "reused");
    const decision = recovered?.decisions.get(op);
    if (decision && decision.kind !== "rerun") {
      const raw = { output: decision.output, isError: decision.kind === "skip", extra: { recovery: decision.kind }, durationMs: 0 };
      rj.record(op, "done", { raw, resolved: decision.kind });
      return runtime.record(call, raw, op, decision.kind);
    }
    const cls = toolClass(call.name);
    let snapshot: Change | undefined;
    const edit = cls === "edit" ? runtime.editPlan(call, chat ? (c) => { snapshot = c; } : undefined) : null;
    rj.record(op, "intended", { turn, index, call, class: cls, ...(edit ? { edit } : {}), ...(decision ? { rerun: decision.why } : {}) });
    crashPoint("tool.after-intent");
    const gated = cls === "effect" || cls === "escape";
    const raw = await runtime.perform(call, gated ? {
      release: (pgid) => { rj.record(op, "released", { pgid, at: Date.now() }, "full"); crashPoint("tool.after-release"); },
    } : undefined);
    crashPoint("tool.before-done");
    rj.record(op, "done", { raw });
    crashPoint("tool.after-done");
    if (!raw.isError && snapshot) {
      const tracked = changes.record(snapshot);
      if (tracked) chat?.change?.(tracked);
      else if (snapshot.before !== snapshot.after) chat?.activity("Edit not checkpointed (size, path or content changed).");
    }
    return runtime.record(call, raw, op, decision ? "rerun" : undefined);
  };

  const runTools = async (turn: number, calls: ToolCall[], resp: ModelResponse): Promise<ToolResult[]> => {
    const results: ToolResult[] = [];
    if (chat && calls.length && resp.text.trim()) chat.reply(resp.text.trim());
    const argPreview = (c: ToolCall) => String(c.arguments.command ?? c.arguments.pattern ?? c.arguments.path ?? c.arguments.task ?? "").slice(0, 140);
    const isParallelPure = (index: number, c: ToolCall) => {
      if (deps.isInterrupted() || toolClass(c.name) !== "pure") return false;
      const op = `t${turn}.c${index}`;
      if (rj.journal.find(op, "done")) return false;
      const d = recovered?.decisions.get(op);
      return !d || d.kind === "rerun";
    };
    for (let index = 0; index < calls.length; index++) {
      const c = calls[index]!;
      if (isParallelPure(index, c) && index + 1 < calls.length && isParallelPure(index + 1, calls[index + 1]!)) {
        const batch: Array<{ idx: number; op: string; c: ToolCall; decision: ReturnType<NonNullable<typeof recovered>["decisions"]["get"]> }> = [];
        for (let j = index; j < calls.length && isParallelPure(j, calls[j]!); j++) {
          const op = `t${turn}.c${j}`;
          batch.push({ idx: j, op, c: calls[j]!, decision: recovered?.decisions.get(op) });
        }
        for (const item of batch) {
          deps.setCurrentOp(item.op);
          rj.record(item.op, "intended", {
            turn, index: item.idx, call: item.c, class: "pure",
            ...(item.decision ? { rerun: item.decision.why } : {}),
          });
          crashPoint("tool.after-intent");
          progress?.message(`[turn ${turn}] ${item.c.name} ${JSON.stringify(item.c.arguments).slice(0, 160)}`);
        }
        const first = batch[0]!.c;
        emit({ type: "ToolStart", name: first.name, args_short: argPreview(first) });
        if (chat) chat.toolCall(first);
        const raws = await Promise.all(batch.map((item) => runtime.perform(item.c)));
        for (let b = 0; b < batch.length; b++) {
          const item = batch[b]!;
          const raw = raws[b]!;
          crashPoint("tool.before-done");
          rj.record(item.op, "done", { raw });
          crashPoint("tool.after-done");
          const result = runtime.record(item.c, raw, item.op, item.decision ? "rerun" : undefined);
          const ok = !result.is_error;
          if (b > 0) {
            emit({ type: "ToolStart", name: item.c.name, args_short: argPreview(item.c) });
            if (chat) chat.toolCall(item.c);
          }
          emit({ type: "ToolEnd", ok });
          results.push(result);
          chat?.toolResult(result, ok);
        }
        index += batch.length - 1;
        continue;
      }
      if (deps.isInterrupted() && !rj.journal.find(`t${turn}.c${index}`, "done")) {
        results.push({ name: c.name, tool_call_id: c.id, is_error: true, content: "Not run: user interrupted." });
        continue;
      }
      emit({ type: "ToolStart", name: c.name, args_short: argPreview(c) });
      if (chat) chat.toolCall(c);
      else progress?.message(`[turn ${turn}] ${c.name} ${JSON.stringify(c.arguments).slice(0, 160)}`);
      const result = await durableTool(`t${turn}.c${index}`, turn, index, c);
      const shellTool = result.name === "bash" || result.name === "bash_outside_sandbox";
      const ok = !result.is_error && (!shellTool || /^exit_code: 0(?:\n|$)/.test(result.content));
      emit({ type: "ToolEnd", ok });
      results.push(result);
      chat?.toolResult(result, ok);
    }
    return results;
  };

  const verify = async (turn: number, phase: "edit" | "review" | "final"): Promise<"pass" | "retry" | number> => {
    if (!plan) return "pass";
    const remaining = () => Math.floor(maxTimeMs - (performance.now() - startedAt));
    if (remaining() <= 0) return stop("max_time", "Time limit reached before verification");
    const killed = phase === "edit" ? 0 : runtime.cleanup();
    const op = phase === "edit" ? `t${turn}.edit-check` : `t${turn}.v`;
    rj.record(op, "checking", { turn });
    emit({ type: "ToolStart", name: "check", args_short: "" });
    const result = await runCheck(workspace, plan, Math.min(bashTimeoutMs, remaining()), {
      release: (pgid) => {
        deps.setCheckGroup(pgid);
        rj.record(op, "released", { pgid, at: Date.now() }, "full");
      },
    }, undefined, allowRead);
    deps.setCheckGroup(undefined);
    deps.setCheck(phase === "final" || result.blocked || (phase === "review" && !result.passed) ? result : undefined);
    log.append({ event: "check", phase, turn, op, killed_process_groups: killed, ...result });
    crashPoint("check.after-result");
    emit({ type: "ToolEnd", ok: result.passed });
    progress?.message(`[check] ${result.passed ? "passed" : "failed"} in ${result.duration_ms}ms`);
    if (remaining() <= 0) return stop("max_time", "Time limit reached during verification");
    if (result.passed) {
      if (phase === "review") {
        if (turn >= maxTurns) return stop("max_turns", "Turn limit reached before self-review");
        if (atCostLimit()) return stop("max_cost", "Cost limit reached before self-review");
        deps.setReviewTurn(turn + 1);
        transcript.appendUser(SELF_REVIEW);
        progress?.message("[check] reviewing the proposed fix");
        return "retry";
      }
      if (phase === "edit") transcript.appendNotes(["The check passed after editing. If done, reply without tools for final verification."]);
      return "pass";
    }
    if (!result.blocked) {
      if (atCostLimit()) return stop("max_cost", "Cost limit reached with a failing check");
      if (turn < maxTurns) {
        transcript.appendUser(checkFeedback(result, maxResultChars));
        return "retry";
      }
    }
    const error = result.blocked ? "Could not run the required check" : "Required check failed";
    finish(result.blocked ? "check_blocked" : "check_failed", { turn, error });
    err(`[check] ${error}. See ${log.path}`);
    return 1;
  };

  return { durableTool, runTools, verify };
}
