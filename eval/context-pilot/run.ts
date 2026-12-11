/**
 * Context pilot, step 1: does long context hurt, with no context management?
 *
 *   bun eval/context-pilot/run.ts --self-check            # no API: every task's hidden tests fail before the fix, pass after
 *   bun eval/context-pilot/run.ts --out <dir>             # 5 tasks x 2 arms on DeepSeek, total spend capped
 *
 * Version 2: both arms also run with --no-shell (only read and edit), because in version 1 the model grepped the
 * logs with bash, stayed under 74k tokens and passed 5 of 5. Without a shell it has to read the evidence itself.
 *
 * Arms (both run with --no-cut and no summarising, so nothing manages context):
 *   nomgmt   the full repo: unrelated modules, long docs and a month of logs around the bug
 *   control  only the files the bug involves, plus a few lines of the log: proves each task is solvable
 *
 * The decision rule is fixed here, before any run, and printed with the results.
 */
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { rng } from "./filler.ts";
import type { Files, PilotTask } from "./types.ts";
import { ledger } from "./tasks/ledger.ts";
import { scheduler } from "./tasks/scheduler.ts";
import { perms } from "./tasks/perms.ts";
import { dedupe } from "./tasks/dedupe.ts";
import { limiter } from "./tasks/limiter.ts";

export const TASKS: readonly PilotTask[] = [ledger, scheduler, perms, dedupe, limiter];
export type Arm = "nomgmt" | "control";
export const ARMS: readonly Arm[] = ["control", "nomgmt"];
export const SEED = 20261210;
export const PILOT_VERSION = 2;
/** Flags every trial gets, in both arms. */
export const TRIAL_FLAGS = ["--no-cut", "--no-shell"] as const;

export const DECISION_RULE = `Pilot version ${PILOT_VERSION} (both arms: ${TRIAL_FLAGS.join(" ")}). Decision rule (fixed before running):
  - nomgmt passes 4 or 5 of 5            -> make the tasks harder before anything else.
  - nomgmt fails 2+ tasks that control passes -> long context hurts: go to step 2 (add the current-management arm).
  - anything else (e.g. control also fails)   -> inconclusive: fix the failing tasks, then rerun.`;

const ROOT = resolve(dirname(new URL(import.meta.url).pathname), "../..");

/** The repo for a task in one arm. */
export function repoFiles(task: PilotTask, arm: Arm): Files {
  return arm === "control" ? { ...task.core, ...task.excerpt } : { ...task.core, ...task.extra(rng(SEED)) };
}

export function writeFiles(dir: string, files: Files): void {
  for (const [path, body] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), body);
  }
}

/** The control arm has only an excerpt of the logs, so it is told so. */
export const issueFor = (task: PilotTask, arm: Arm): string =>
  arm === "control" ? `${task.issue}\n\n(This copy of the repo includes only an excerpt of the logs: logs/excerpt.log.)` : task.issue;

/** Runs the hidden tests in `dir`. Returns pass/fail and the last lines of output. */
export function hiddenTests(dir: string, task: PilotTask): { pass: boolean; tail: string } {
  writeFiles(dir, task.hidden);
  const p = Bun.spawnSync(["python3", "-I", "-m", "unittest", "discover", "-s", "tests_hidden", "-t", "."], {
    cwd: dir,
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", PYTHONDONTWRITEBYTECODE: "1", PYTHONSAFEPATH: "" },
    timeout: 60_000,
  });
  const out = (p.stdout.toString() + p.stderr.toString()).trim().split("\n");
  return { pass: p.exitCode === 0, tail: out.slice(-4).join("\n") };
}

/** Rough size of a repo in tokens (4 characters per token). */
export const repoTokens = (files: Files): number => Math.round(Object.values(files).reduce((n, s) => n + s.length, 0) / 4);

/** No API: before the fix the hidden tests fail and the visible ones pass; after the fix the hidden ones pass. */
function selfCheck(scratch: string): boolean {
  let ok = true;
  for (const task of TASKS) {
    const dir = mkdtempSync(join(scratch, `${task.id}-`));
    writeFiles(dir, repoFiles(task, "nomgmt"));
    const visible = Bun.spawnSync(["python3", "-I", "-m", "unittest", "discover", "-s", "tests", "-t", "."], { cwd: dir });
    const before = hiddenTests(dir, task);
    const src = readFileSync(join(dir, task.fix.file), "utf8");
    if (!src.includes(task.fix.from)) throw new Error(`${task.id}: fix text not found in ${task.fix.file}`);
    writeFileSync(join(dir, task.fix.file), src.replace(task.fix.from, task.fix.to));
    const after = hiddenTests(dir, task);
    const good = visible.exitCode === 0 && !before.pass && after.pass;
    ok &&= good;
    const sizes = ARMS.map((a) => `${a}≈${Math.round(repoTokens(repoFiles(task, a)) / 1000)}k tokens`).join(", ");
    console.log(`${good ? "ok  " : "BAD "} ${task.id}: visible ${visible.exitCode === 0 ? "pass" : "FAIL"}, hidden before fix ${before.pass ? "PASS" : "fail"}, after fix ${after.pass ? "pass" : "FAIL"} (${sizes})`);
    if (!after.pass) console.log(after.tail);
  }
  return ok;
}

interface Trial {
  task: string;
  arm: Arm;
  pass: boolean;
  end_reason: string;
  /** Why a failure happened: the run hit a limit (context, turns, cost, time), crashed, or ran fine and got it wrong. */
  failure?: "context_limit" | "turn_or_cost_limit" | "error" | "wrong_answer";
  turns: number;
  peak_context: number;
  cost_usd: number;
  repo_tokens: number;
  hidden_tail: string;
}

interface LogEvent {
  event: string;
  reason?: string;
  error?: string;
  cost_usd?: number;
  usage?: { inputTokens: number; cacheReadTokens: number; cacheWriteTokens: number };
}

function readLog(dir: string): LogEvent[] {
  const runs = join(dir, ".harness", "runs");
  const id = readdirSync(runs).sort().pop();
  if (!id) throw new Error(`no run in ${runs}`);
  return readFileSync(join(runs, id, "log", "execution.log.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as LogEvent);
}

function classify(pass: boolean, end: LogEvent | undefined): Trial["failure"] {
  if (pass) return undefined;
  const reason = end?.reason ?? "no_run_end";
  const text = `${reason} ${end?.error ?? ""}`.toLowerCase();
  if (/context|too long|maximum.*tokens|prompt is too long/.test(text)) return "context_limit";
  if (/max_turns|max_cost|max_time/.test(reason)) return "turn_or_cost_limit";
  if (reason !== "completed") return "error";
  return "wrong_answer";
}

async function trial(task: PilotTask, arm: Arm, out: string, opts: { provider: string; model: string; perRun: number }): Promise<Trial> {
  const dir = mkdtempSync(join(out, `${task.id}-${arm}-`));
  const files = repoFiles(task, arm);
  writeFiles(dir, files);
  const p = Bun.spawn(
    ["bun", join(ROOT, "src/index.ts"), "--provider", opts.provider, "--model", opts.model, "-w", dir,
      ...TRIAL_FLAGS, "--max-cost", String(opts.perRun), "--max-turns", "60", "--max-time", "20", issueFor(task, arm)],
    { cwd: dir, stdout: "ignore", stderr: "pipe", stdin: "ignore" },
  );
  const stderr = await new Response(p.stderr).text();
  await p.exited;
  writeFileSync(join(dir, "..", `${task.id}-${arm}.stderr.txt`), stderr);
  const log = readLog(dir);
  const end = log.find((e) => e.event === "run_end");
  const turns = log.filter((e) => e.event === "model_turn");
  const peak = Math.max(0, ...turns.map((e) => (e.usage ? e.usage.inputTokens + e.usage.cacheReadTokens + e.usage.cacheWriteTokens : 0)));
  const hidden = hiddenTests(dir, task);
  return {
    task: task.id, arm, pass: hidden.pass, end_reason: end?.reason ?? "no_run_end", failure: classify(hidden.pass, end),
    turns: turns.length, peak_context: peak, cost_usd: end?.cost_usd ?? 0, repo_tokens: repoTokens(files), hidden_tail: hidden.tail,
  };
}

/** Applies the decision rule to finished trials. */
export function decide(trials: readonly Pick<Trial, "task" | "arm" | "pass">[]): string {
  const passed = (arm: Arm, id: string) => trials.some((t) => t.task === id && t.arm === arm && t.pass);
  const ids = [...new Set(trials.map((t) => t.task))];
  const nomgmtPasses = ids.filter((id) => passed("nomgmt", id)).length;
  const hurt = ids.filter((id) => passed("control", id) && !passed("nomgmt", id)).length;
  if (nomgmtPasses >= 4) return `nomgmt passed ${nomgmtPasses}/${ids.length}: make the tasks harder.`;
  if (hurt >= 2) return `nomgmt failed ${hurt} task(s) that control passed: go to step 2.`;
  return `inconclusive (nomgmt ${nomgmtPasses}/${ids.length}, ${hurt} failure(s) control passed): fix the tasks and rerun.`;
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    args: Bun.argv.slice(2),
    options: {
      "self-check": { type: "boolean" },
      out: { type: "string" },
      provider: { type: "string", default: "deepseek" },
      model: { type: "string", default: "deepseek-v4-pro" },
      budget: { type: "string", default: "2" },
      "per-run": { type: "string", default: "0.35" },
    },
  });
  const out = resolve(values.out ?? mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "tack-context-pilot-")));
  mkdirSync(out, { recursive: true });
  if (values["self-check"]) process.exit(selfCheck(out) ? 0 : 1);

  const budget = Number(values.budget), perRun = Number(values["per-run"]);
  console.log(DECISION_RULE + "\n");
  writeFileSync(join(out, "decision-rule.txt"), DECISION_RULE + "\n");
  const trials: Trial[] = [];
  let spent = 0;
  for (const arm of ARMS) {
    for (const task of TASKS) {
      if (spent + perRun > budget) {
        console.log(`stopping: $${spent.toFixed(3)} spent, next run could pass the $${budget} cap`);
        break;
      }
      const t = await trial(task, arm, out, { provider: values.provider!, model: values.model!, perRun });
      spent += t.cost_usd;
      trials.push(t);
      writeFileSync(join(out, "trials.jsonl"), trials.map((x) => JSON.stringify(x)).join("\n") + "\n");
      console.log(`${t.arm.padEnd(7)} ${t.task.padEnd(9)} ${t.pass ? "PASS" : `fail (${t.failure})`.padEnd(4)}  turns=${t.turns} peak=${t.peak_context} cost=$${t.cost_usd.toFixed(4)} end=${t.end_reason}`);
    }
  }
  const verdict = decide(trials);
  writeFileSync(join(out, "verdict.txt"), `${verdict}\nspent $${spent.toFixed(4)}\n`);
  console.log(`\n${verdict}\nspent $${spent.toFixed(4)} of $${budget}\nresults: ${out}`);
}

if (import.meta.main) await main();
