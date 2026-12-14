/**
 * Sandboxed, read-only, budget-sliced subruns (`--subruns`). Keeps noisy file/log exploration out
 * of the parent prompt cache while sealing its own execution log linked back to the parent run.
 */
import { existsSync, readFileSync } from "node:fs";
import type { Values } from "./cli-args.ts";
import type { RunHooks } from "./runner.ts";

export interface SubrunRequest {
  task: string;
  maxTurns?: number;
  maxCostUsd?: number;
}

export interface SubrunContext {
  parentRunId: string;
  parentLogHash: () => string;
  parentOp: () => string;
  values: Values;
  remainingTurns: () => number;
  remainingCostUsd: () => number | undefined;
  recordCost: (deltaUsd: number) => void;
  runFn: (
    options: Values,
    task: string | undefined,
    chat?: undefined,
    prepare?: undefined,
    session?: undefined,
    recovered?: undefined,
    useDefault?: boolean,
    hooks?: RunHooks,
  ) => Promise<number>;
}

export async function runSubtask(
  req: SubrunRequest,
  ctx: SubrunContext,
): Promise<{ output: string; isError: boolean; extra: Record<string, unknown> }> {
  const leftTurns = Math.max(1, ctx.remainingTurns());
  const requestedTurns = typeof req.maxTurns === "number" && Number.isFinite(req.maxTurns) ? Math.floor(req.maxTurns) : 8;
  const maxTurns = Math.max(1, Math.min(requestedTurns, 20, leftTurns));

  const leftCost = ctx.remainingCostUsd();
  const requestedCost = typeof req.maxCostUsd === "number" && Number.isFinite(req.maxCostUsd) ? req.maxCostUsd : 0.25;
  const maxCost = leftCost === undefined
    ? Math.max(0.01, requestedCost)
    : Math.max(0.01, Math.min(requestedCost, leftCost));

  const childValues: Values = {
    provider: ctx.values.provider,
    model: ctx.values.model,
    "base-url": ctx.values["base-url"],
    price: ctx.values.price,
    effort: ctx.values.effort,
    "cache-ttl": ctx.values["cache-ttl"],
    workspace: ctx.values.workspace,
    "allow-read": ctx.values["allow-read"],
    "deny-read": ctx.values["deny-read"],
    "hide-dotenv": ctx.values["hide-dotenv"],
    sandbox: ctx.values.sandbox === "none" ? "none" : "workspace",
    network: ctx.values.sandbox === "none",
    "max-turns": String(maxTurns),
    "max-cost": String(maxCost),
    "max-result-chars": ctx.values["max-result-chars"],
    "context-window": ctx.values["context-window"],
    "no-project-instructions": ctx.values["no-project-instructions"],
    "no-skills": ctx.values["no-skills"],
    "no-extensions": true,
    "no-mcp": true,
    subruns: false,
    sign: false,
    json: false,
  };

  let outcome: Record<string, unknown> = {};
  const exitCode = await ctx.runFn(
    childValues,
    req.task,
    undefined,
    undefined,
    undefined,
    undefined,
    false,
    {
      readOnly: true,
      suppressStdout: true,
      parentSubrun: {
        run_id: ctx.parentRunId,
        log_hash: ctx.parentLogHash(),
        op: ctx.parentOp(),
      },
      onOutcome: (r) => { outcome = r; },
    },
  );

  const costUsd = typeof outcome.cost_usd === "number" ? outcome.cost_usd : 0;
  if (costUsd > 0) ctx.recordCost(costUsd);

  let childLogHash: string | undefined;
  const childLog = typeof outcome.log === "string" ? outcome.log : undefined;
  if (childLog && existsSync(childLog)) {
    try {
      const last = readFileSync(childLog, "utf8").trim().split("\n").at(-1);
      if (last) childLogHash = String((JSON.parse(last) as { hash?: string }).hash ?? "");
    } catch { /* ignore unreadable log */ }
  }

  const text = typeof outcome.result === "string" && outcome.result.trim()
    ? outcome.result
    : typeof outcome.error === "string" && outcome.error
      ? outcome.error
      : `(subrun ended: ${String(outcome.reason ?? "no output")})`;

  return {
    output: text,
    isError: exitCode !== 0 && outcome.reason !== "max_turns",
    extra: {
      child_run_id: outcome.run_id ?? null,
      child_log: childLog ?? null,
      child_log_hash: childLogHash ?? null,
      child_turns: outcome.turns ?? null,
      child_cost_usd: outcome.cost_usd ?? null,
      reason: outcome.reason ?? null,
    },
  };
}
