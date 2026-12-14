import { join } from "node:path";
import { cacheCosts, cutPaysNow, decideCuts, type CacheCosts, type CacheTtl, type CutTiming } from "./cache-policy.ts";
import { fmtDur, fmtTok, type Values } from "./cli-args.ts";
import { BYTES_PER_TOKEN, compactTranscript, keepRecentTokens, SUMMARY_PROMPT } from "./compact.ts";
import { ContextLimit, estimateRequest } from "./context-window.ts";
import { crashPoint } from "./crash.ts";
import { applyCuts, cutQueuePath, largestBlocks, queuedCuts, setQueue } from "./cut.ts";
import type { RunJournal } from "./durable.ts";
import type { ExecutionLog } from "./log.ts";
import { cutNudge, NUDGE_BLOCKS, shouldNudge } from "./nudge.ts";
import type { Rates } from "./pricing.ts";
import type { Recovered } from "./recover.ts";
import { decideDropThinking } from "./thinking.ts";
import type { Transcript } from "./transcript.ts";
import { estimateTurnsLeft, pastRunTurns } from "./turns-left.ts";
import { contextTokens, type Message, type ModelResponse, type Provider, type ToolResult, type Usage } from "./types.ts";

export interface ContextManagerDeps {
  workspace: string;
  runDir: string;
  transcript: Transcript;
  log: ExecutionLog;
  rj: RunJournal;
  values: Values;
  timing: CutTiming;
  fixedTurnsLeft: number | undefined;
  recovered?: Recovered;
  shell: boolean;
  initialModel: string;
  initialCacheTtl: CacheTtl;
  initialPriceOverride: Rates | undefined;
  maxTurns: number;
  maxTimeMs: number;
  maxCost: number;
  startedAt: number;
  getBudgetInput: () => number;
  getProvider: () => Provider;
  getEffort: () => string | undefined;
  getBillingState: () => { total: Usage; missingCacheReads: number; isSub: boolean; knownPrice: boolean; apiCost: number };
  costLabel: () => string;
  addUsage: (u: Usage) => Record<string, unknown>;
  logOnce: (op: string, event: Record<string, unknown> & { event: string }) => number;
}

export function createContextManager(deps: ContextManagerDeps) {
  const {
    workspace, runDir, transcript, log, rj, values, timing, fixedTurnsLeft,
    recovered, shell, maxTurns, maxTimeMs, maxCost, startedAt, logOnce,
  } = deps;
  const reportedRepairs = new Set<string>(recovered?.restore.reportedRepairs ?? []);
  const reportedWaiting = new Set<string>(recovered?.restore.reportedWaiting ?? []);
  const nudgedAt: number[] = [...(recovered?.restore.nudgedAt ?? [])];
  const blockTurn = new Map<number, number>(recovered?.restore.blockTurn ?? []);
  const queue = cutQueuePath(log.dir);
  const pastTotals = fixedTurnsLeft === undefined ? pastRunTurns(join(workspace, ".harness", "runs"), runDir) : [];
  let costs: CacheCosts = cacheCosts(deps.initialModel, deps.initialCacheTtl, deps.initialPriceOverride);
  let taskStart = !recovered;
  let lastCallAt: number | undefined;

  const turnsLeftAfter = (turnsSoFar: number) => fixedTurnsLeft ?? estimateTurnsLeft(turnsSoFar, pastTotals);

  const applyRequestedCuts = (turn: number) => {
    const pending = queuedCuts(queue, transcript.path);
    if (!pending.length) return setQueue(queue, []);
    const idleMs = lastCallAt === undefined ? 0 : Date.now() - lastCallAt;
    const turnsLeft = turnsLeftAfter(turn - 1);
    const d = decideCuts(pending, { timing, taskStart, idleMs, turnsLeft, costs });
    const applied = applyCuts(transcript.path, d.apply);
    setQueue(queue, d.wait);
    if (applied.length) log.append({ event: "cut_applied", turn, blocks: applied, reason: d.reason, idle_ms: idleMs, turns_left: turnsLeft });
    const newlyWaiting = d.wait.filter((id) => !reportedWaiting.has(id));
    newlyWaiting.forEach((id) => reportedWaiting.add(id));
    if (newlyWaiting.length) log.append({ event: "cut_waiting", turn, blocks: newlyWaiting });
    const notes = [
      ...(applied.length ? [`cut applied: ${applied.join(" ")}`] : []),
      ...(newlyWaiting.length ? [`cut waiting: ${newlyWaiting.join(" ")} (rewriting the cache after it costs more than it saves now; ` +
        "applied at the next task or once the cache expires)"] : []),
    ];
    if (notes.length) transcript.appendNotes(notes);
  };

  const maybeDropThinking = (turn: number) => {
    const chars = transcript.storedReasoningChars();
    if (!chars) return;
    const idleMs = lastCallAt === undefined ? 0 : Date.now() - lastCallAt;
    const turnsLeft = turnsLeftAfter(turn - 1);
    const d = decideDropThinking(transcript.load().messages, chars, { timing, idleMs, turnsLeft, costs });
    const { removedTokens, afterTokens } = d;
    if (d.apply.length) {
      transcript.dropStoredReasoning();
      rj.record(`t${turn}.d`, "reasoning_dropped", { turn });
      log.append({ event: "thinking_dropped", turn, tokens: removedTokens, after_tokens: afterTokens, reason: d.reason, idle_ms: idleMs, turns_left: turnsLeft });
    } else {
      log.append({ event: "thinking_kept", turn, tokens: removedTokens, after_tokens: afterTokens });
    }
  };

  const loadContext = (turn: number, replaying: boolean): Message[] => {
    if (!replaying) {
      applyRequestedCuts(turn);
      if (values["drop-thinking"] && taskStart) maybeDropThinking(turn);
    }
    let { messages, repairs } = transcript.load();
    const fresh = replaying ? [] : repairs.filter((r) => !reportedRepairs.has(r));
    if (fresh.length) {
      fresh.forEach((r) => reportedRepairs.add(r));
      log.append({ event: "transcript_repair", turn, repairs: fresh });
      transcript.appendNotes(fresh.map((r) => `transcript repaired: ${r}`));
      ({ messages } = transcript.load());
    }
    return messages;
  };

  const compact = async (turn: number, contextNow: number, threshold: number, manual = false): Promise<string> => {
    const op = `t${turn}.x`;
    try {
      const done = await compactTranscript(transcript.path, keepRecentTokens(threshold) * BYTES_PER_TOKEN, async (head) => {
        const saved = rj.journal.find(op, "answered");
        let answer: { text: string; usage: Usage; stopReason?: string };
        if (saved) answer = saved as unknown as typeof answer;
        else {
          const input: Message[] = [{ role: "user", content: [{ type: "text", text: head }] }];
          if (estimateRequest(SUMMARY_PROMPT, input, []) > deps.getBudgetInput()) {
            throw new ContextLimit("Summary input exceeds the context budget. Automatic windowing will keep the original transcript.");
          }
          rj.record(op, "requested", { turn });
          const r = await deps.getProvider().call(SUMMARY_PROMPT, input, [], deps.getEffort());
          crashPoint("compaction.after-call");
          answer = { text: r.text, usage: r.usage, stopReason: r.stopReason };
          rj.record(op, "answered", { turn, ...answer });
        }
        const { text, usage } = answer;
        const billing = deps.addUsage(usage);
        logOnce(op, { event: "compaction_call", turn, usage, ...billing, manual });
        if (answer.stopReason === "refusal") throw new Error("Provider refused to summarize the context");
        if (answer.stopReason && answer.stopReason !== "end") throw new Error("The provider returned an incomplete summary");
        return text;
      });
      crashPoint("compaction.after-replace");
      if (!done) return "Nothing to compact. The latest round stays in context.";
      logOnce(op, { event: "compaction", turn, context_tokens: contextNow, removed_chars: done.removedChars, kept_chars: done.keptChars, summary: done.summary, manual });
      return `Compacted older context. Kept the pinned task and ${done.keptChars.toLocaleString()} recent characters.`;
    } catch (e) {
      const error = e instanceof Error ? e.message : String(e);
      logOnce(op, { event: "compaction_failed", turn, error, manual });
      return `Compaction failed. Context unchanged. ${error}`;
    }
  };

  const meterLine = (turn: number, resp: ModelResponse, results: ToolResult[]): string => {
    const now = performance.now() - startedAt;
    const { total, missingCacheReads, isSub, knownPrice, apiCost } = deps.getBillingState();
    const costStr = knownPrice
      ? isSub
        ? deps.costLabel()
        : `$${apiCost.toFixed(4)} of $${maxCost}`
      : "unknown (no price for this model)";
    const transcriptKb = (transcript.bytes() + results.reduce((n, r) => n + Buffer.byteLength(r.content) + 80, 0)) / 1024;
    const cached = missingCacheReads === turn ? "unreported"
      : fmtTok(total.cacheReadTokens) + (missingCacheReads ? " reported" : "");
    return `turn ${turn}/${maxTurns} | context ${fmtTok(contextTokens(resp.usage))} tokens (transcript ${transcriptKb.toFixed(1)} KB)` +
      ` | tokens in ${fmtTok(contextTokens(total))} (cached ${cached}) out ${fmtTok(total.outputTokens)}` +
      ` | cost ${costStr} | elapsed ${fmtDur(now)} of ${fmtDur(maxTimeMs)}`;
  };

  const maybeNudge = (turn: number, contextNow: number) => {
    const turnOf = (seq: number) => blockTurn.get(seq) ?? 0;
    if (!values["cut-nudge"] || !shouldNudge({ contextNow, turn, firedAt: nudgedAt, blockTurns: [...blockTurn.values()] })) return;
    const wouldApply = (b: { removedTokens: number; afterTokens: number }) =>
      timing === "immediate" || (timing === "auto" && cutPaysNow({ ...b, turnsLeft: turnsLeftAfter(turn) }, costs));
    const biggest = largestBlocks(transcript.path, Number.MAX_SAFE_INTEGER, (seq) => turnOf(seq) < turn).filter(wouldApply).slice(0, NUDGE_BLOCKS);
    if (!biggest.length) return;
    transcript.appendNotes([cutNudge(contextNow, biggest, shell)]);
    logOnce(`t${turn}.nudge`, { event: "cut_nudge", turn, context_tokens: contextNow, blocks: biggest });
    nudgedAt.push(contextNow);
  };

  return {
    loadContext,
    compact,
    meterLine,
    maybeNudge,
    markResultTurn: (seq: number, turn: number) => blockTurn.set(seq, turn),
    resetCosts: (model: string, cacheTtl: CacheTtl, priceOverride: Rates | undefined) => {
      costs = cacheCosts(model, cacheTtl, priceOverride);
      lastCallAt = undefined;
    },
    markCallStarted: () => {
      lastCallAt = Date.now();
      taskStart = false;
    },
    markTaskStart: () => { taskStart = true; },
  };
}
