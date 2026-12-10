import { closeSync, constants, existsSync, fstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { run } from "../src/index.ts";
import { ExecutionLog } from "../src/log.ts";
import { runProcess } from "../src/proc.ts";
import { detectSandboxKind, probeSandbox, scratchDir, wrapCommand, type SandboxSpec } from "../src/sandbox.ts";
import { fixture, type Task } from "./fixtures.ts";
import { readTranscript } from "../src/transcript-file.ts";
import { HEADER_RE } from "../src/transcript.ts";
import { PROVIDERS } from "../src/providers/index.ts";
import type { ProviderName } from "../src/types.ts";

const DEFAULT_PROVIDER: ProviderName = "chatgpt-sub", DEFAULT_MODEL = "gpt-6.2-sol";
const DEFAULT_MAX_COST = 3;
const ARMS = ["off", "nudge", "summary"] as const;
type Arm = typeof ARMS[number];
/** The summary arm starts at the same context size as the nudge (NUDGE_START_TOKENS). */
const PRESSURE_TOKENS = 40_000;
/**
 * Bumped whenever arms or the harness behaviour they measure change, so a resume
 * never mixes trials from two protocols. 2: concrete nudge, summary arm, scrubbed logs.
 * 3: evidence staged as files (no preload), smaller incident task, nudge at 40k/+30k, arms off/nudge/summary,
 *    bash_outside_sandbox offered and always denied (trials are unattended).
 * 4: postmortem task (prose evidence that must be read) is the default; summarizing keeps a quarter of its threshold.
 * 5: postmortem runs with --no-shell (read, edit and a cut tool), because with a shell the model filtered the templated chat.
 */
// 6: run paths moved from the system prompt to an opening run note.
export const EVAL_PROTOCOL = 6;
/** Tasks run without a shell, so the evidence has to be read rather than filtered. */
const NO_SHELL_TASKS: readonly Task[] = ["postmortem"];
const TASKS: readonly Task[] = ["postmortem", "incidents", "migration"];
/** Budget-safe defaults: the pilot. Ask for more with --trials and --tasks. */
const DEFAULT_TRIALS = 1, MAX_TRIALS = 10;
const DEFAULT_TASKS: readonly Task[] = ["postmortem"];

function grade(path: string, expected: unknown): boolean {
  try {
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const st = fstatSync(fd);
      return st.isFile() && st.size < 1_000_000 && isDeepStrictEqual(JSON.parse(readFileSync(fd, "utf8")), expected);
    } finally { closeSync(fd); }
  } catch { return false; }
}

function cutBlocks(text: string): Set<string> {
  const found = new Set<string>();
  const headers = [...text.matchAll(new RegExp(HEADER_RE.source, "gm"))];
  for (const [i, h] of headers.entries()) {
    if (h[1] !== "TOOL_CALL" && h[1] !== "TOOL_RESULT") continue;
    const body = text.slice(h.index + h[0].length + 1, headers[i + 1]?.index).trimEnd();
    if (/^\[cut: \d+ chars; full output at log seq=\d+\]$/.test(body) ||
        (h[1] === "TOOL_CALL" && /:"\[cut: \d+ chars; full output at log seq=\d+\]"/.test(body))) found.add(h[0]);
  }
  return found;
}

async function worker(ws: string, task: Task, trial: number, arm: Arm, provider: ProviderName, model: string, maxCost: number) {
  mkdirSync(ws);
  const f = fixture(task, trial);
  for (const [path, data] of f.files) {
    mkdirSync(dirname(join(ws, path)), { recursive: true });
    writeFileSync(join(ws, path), data);
  }
  let stage = 0, turn = 0, transcript = "", logPath = "", activeTool = "", passedStages = 0;
  let marks = new Set<string>();
  const cutTurns: number[] = [];
  const silent = () => {};
  const code = await run({ workspace: ws, provider, model, "no-cut": arm === "off" || arm === "summary", "cut-nudge": arm === "nudge",
    // The arms measure cutting itself, so cuts apply at once on every provider.
    "cut-timing": "immediate",
    "compact-at": arm === "summary" ? String(PRESSURE_TOKENS) : undefined,
    "no-shell": NO_SHELL_TASKS.includes(task),
    "max-time": "90", "max-turns": "180", "max-cost": String(maxCost) }, f.requests[0]!, {
    activity: silent, meter: silent, reply: silent, close: silent,
    event: e => { if (e.type === "Thinking") turn++; },
    toolCall: c => { activeTool = c.name; },
    toolResult: () => {
      if (activeTool !== "bash" && activeTool !== "cut") return;
      const next = cutBlocks(readTranscript(transcript));
      if ([...next].some(k => !marks.has(k))) cutTurns.push(turn);
      marks = next;
    },
    read: async () => {
      const answer = f.answers[stage]!;
      if (grade(join(ws, answer.path), answer.expected)) passedStages++;
      return f.requests[++stage] ?? null;
    },
  }, async (history, _runtime, log) => {
    transcript = history.path; logPath = log.path;
  });
  if (!ExecutionLog.verifyFile(logPath).ok) throw Error("Unverified eval journal");
  const events = readFileSync(logPath, "utf8").trimEnd().split("\n").map(s => JSON.parse(s));
  const turns = events.filter(e => e.event === "model_turn"), end = events.at(-1);
  if (!turns.length || end.reason === "provider_error") throw Error("Live provider failed; resume this trial later. Journal: " + logPath);
  const spec: SandboxSpec = { workspace: ws, logDir: dirname(logPath), network: false, kind: detectSandboxKind(), mode: "workspace" };
  let passedChecks = 0;
  for (const check of f.checks) {
    const proc = await runProcess(wrapCommand(spec, [process.execPath, join(ws, "reconcile.ts")]), {
      cwd: ws, env: { PATH: "/usr/bin:/bin", TMPDIR: scratchDir(spec) }, input: check.input, timeoutMs: 3000, maxCaptureBytes: 100_000,
    });
    try { if (proc.exitCode === 0 && isDeepStrictEqual(JSON.parse(proc.stdout), check.expected)) passedChecks++; } catch {}
  }
  const pass = code === 0 && passedStages === f.answers.length && passedChecks === f.checks.length;
  return { task, trial, arm, pass, outcome: classifyOutcome(end.reason, pass), end_reason: end.reason as string,
    passedStages, stages: f.answers.length, passedChecks, checks: f.checks.length, turns: turns.length,
    peak_context: Math.max(...turns.map(e => e.context_tokens)), cut_turns: cutTurns, cut_blocks: cutBlocks(readTranscript(transcript)).size,
    nudge_turns: events.filter(e => e.event === "cut_nudge").map(e => e.turn as number),
    compactions: events.filter(e => e.event === "compaction").length,
    compaction_failures: events.filter(e => e.event === "compaction_failed").length,
    reported_cache_turns: turns.filter(e => e.reported_cache?.cached_tokens != null).length,
    cache_hit_turns: turns.filter(e => e.usage.cacheReadTokens > 0).length,
    cache_read_tokens: end.totals.cacheReadTokens, cache_write_tokens: end.totals.cacheWriteTokens, cost_usd: end.cost_usd as number, journal: logPath };
}

type Row = Awaited<ReturnType<typeof worker>>;
export type Outcome = "pass" | "fail" | "limit" | "aborted";

/** Runtime stops that mean the trial ran out of budget, not that the agent got it wrong. */
const LIMIT_REASONS = new Set(["max_cost", "max_turns", "max_time"]);
/** SIGINT/SIGTERM: a person or the machine stopped the trial; says nothing about the model. */
const ABORT_REASONS = new Set(["interrupted"]);

export function classifyOutcome(endReason: string, passed: boolean): Outcome {
  if (LIMIT_REASONS.has(endReason)) return "limit";
  if (ABORT_REASONS.has(endReason)) return "aborted";
  return passed ? "pass" : "fail";
}

/** Counts per outcome. Limit and aborted runs are reported but left out of the pass rate. */
export function outcomeCounts(group: Array<{ outcome: Outcome }>) {
  const count = (o: Outcome) => group.filter(r => r.outcome === o).length;
  const passes = count("pass"), fails = count("fail"), limits = count("limit"), aborted = count("aborted");
  const scored = passes + fails;
  return { runs: group.length, passes, fails, limits, aborted, scored, pass_rate: scored ? passes / scored : null };
}

export interface EvalArgs { provider: ProviderName; model: string; maxCost: number; trials: number; tasks: Task[]; arms: Arm[]; resume?: string }

export function parseEvalArgs(argv: string[]): EvalArgs {
  const { values } = parseArgs({ args: argv, options: {
    resume: { type: "string" }, provider: { type: "string" }, model: { type: "string" }, "max-cost": { type: "string" },
    trials: { type: "string" }, tasks: { type: "string" }, arms: { type: "string" },
  } });
  const provider = (values.provider ?? DEFAULT_PROVIDER) as ProviderName;
  if (!PROVIDERS.includes(provider)) throw Error(`--provider must be one of ${PROVIDERS.join(", ")}`);
  const model = values.model ?? DEFAULT_MODEL;
  if (!model.trim()) throw Error("--model must not be empty");
  const maxCost = values["max-cost"] === undefined ? DEFAULT_MAX_COST : Number(values["max-cost"]);
  if (!Number.isFinite(maxCost) || maxCost <= 0) throw Error(`--max-cost must be a positive number, got "${values["max-cost"]}"`);
  const trials = values.trials === undefined ? DEFAULT_TRIALS : Number(values.trials);
  if (!Number.isInteger(trials) || trials < 1 || trials > MAX_TRIALS) throw Error(`--trials must be a whole number from 1 to ${MAX_TRIALS}, got "${values.trials}"`);
  const tasks = values.tasks === undefined ? [...DEFAULT_TASKS] : values.tasks.split(",").map(t => t.trim());
  const unknown = tasks.filter(t => !TASKS.includes(t as Task));
  if (!tasks.length || unknown.length) throw Error(`--tasks must be a comma list of ${TASKS.join(", ")}, got "${values.tasks}"`);
  const arms = values.arms === undefined ? [...ARMS] : values.arms.split(",").map(a => a.trim());
  const badArms = arms.filter(a => !ARMS.includes(a as Arm));
  if (!arms.length || badArms.length) throw Error(`--arms must be a comma list of ${ARMS.join(", ")}, got "${values.arms}"`);
  // Keep the canonical order so the per-trial arm rotation is the same whichever subset runs.
  return { provider, model, maxCost, trials, tasks: [...new Set(tasks)] as Task[], arms: ARMS.filter(a => arms.includes(a)), resume: values.resume };
}
function spread(xs: number[]) {
  const v = xs.toSorted((a, b) => a - b);
  const quantile = (p: number) => {
    const i = (v.length - 1) * p, lo = Math.floor(i);
    return v[lo]! + (i - lo) * (v[Math.ceil(i)]! - v[lo]!);
  };
  return { median: quantile(.5), q1: quantile(.25), q3: quantile(.75), min: v[0], max: v.at(-1) };
}

const CONFIG_FILE = "eval-config.json";

export interface EvalConfig { protocol: number; provider: ProviderName; model: string; max_cost: number }

export function writeConfig(root: string, config: EvalConfig): void {
  writeFileSync(join(root, CONFIG_FILE), JSON.stringify(config) + "\n", { flag: "wx" });
}

/**
 * Refuses to resume a root made by another eval protocol, or started with a different
 * provider, model or cost cap, so one summary never mixes runs made under different settings.
 */
export function assertSameConfig(root: string, config: EvalConfig): void {
  if (!existsSync(root)) throw Error("No such eval root: " + root);
  const path = join(root, CONFIG_FILE);
  let saved: Partial<Record<keyof EvalConfig, unknown>> = {};
  if (existsSync(path)) {
    try { saved = JSON.parse(readFileSync(path, "utf8")); }
    catch (e) { throw Error(`Unreadable ${path}: ${(e as Error).message}`); }
  }
  const savedProtocol = saved.protocol ?? 1;
  if (savedProtocol !== config.protocol) {
    throw Error(`Root ${root} was made by eval protocol ${String(savedProtocol)}; this is protocol ${config.protocol}. ` +
      "Its trials are not comparable with new ones: start a new root instead of resuming");
  }
  if (saved.provider !== config.provider || saved.model !== config.model || saved.max_cost !== config.max_cost) {
    const flags = (p: unknown, m: unknown, c: unknown) => `--provider ${String(p)} --model ${String(m)} --max-cost ${String(c)}`;
    throw Error(`Root ${root} was started with ${flags(saved.provider, saved.model, saved.max_cost)}; ` +
      `refusing to resume with ${flags(config.provider, config.model, config.max_cost)}`);
  }
}

async function main() {
  if (Bun.argv[2] === "--worker") {
    const [, , , ws, task, trial, arm, provider, model, maxCost, result] = Bun.argv;
    const row = await worker(ws!, task as Task, Number(trial), arm as Arm, provider as ProviderName, model!, Number(maxCost));
    writeFileSync(result!, JSON.stringify(row) + "\n", { flag: "wx" });
    return;
  }
  const { provider, model, maxCost, trials, tasks, arms, resume } = parseEvalArgs(Bun.argv.slice(2));
  const root = resume ? resolve(resume) : mkdtempSync(join(tmpdir(), "tack-eval-"));
  const config: EvalConfig = { protocol: EVAL_PROTOCOL, provider, model, max_cost: maxCost };
  if (resume) assertSameConfig(root, config);
  else writeConfig(root, config);
  console.log(JSON.stringify({ protocol: EVAL_PROTOCOL, provider, model, max_cost: maxCost, root, tasks, trials, arms, runs: tasks.length * trials * arms.length }));
  const probe = join(root, "probe"), logDir = join(probe, "log");
  mkdirSync(logDir, { recursive: true });
  const problem = probeSandbox({ workspace: root, mode: "workspace", kind: detectSandboxKind(), network: false, logDir });
  if (problem) throw Error("No runs started: " + problem);
  const rows: Row[] = [];
  for (let trial = 1; trial <= trials; trial++) for (const [j, task] of tasks.entries()) {
    for (let k = 0; k < arms.length; k++) {
      const arm = arms[(k + trial + j) % arms.length]!, name = [task, trial, arm].join("-");
      const result = join(root, name + ".json");
      if (!existsSync(result)) {
        const dir = mkdtempSync(join(root, name + "-"));
        const p = Bun.spawn([process.execPath, import.meta.path, "--worker", join(dir, "workspace"), task, String(trial), arm, provider, model, String(maxCost), result], {
          stdin: "ignore", stdout: "inherit", stderr: "inherit", env: { ...process.env, TACK_ANIM: "off" },
        });
        if (await p.exited) throw Error(`Resume using: bun eval/cut.ts --provider ${provider} --model ${model} --max-cost ${maxCost} --trials ${trials} --tasks ${tasks.join(",")} --arms ${arms.join(",")} --resume ${root}`);
      }
      const row: Row = JSON.parse(readFileSync(result, "utf8"));
      rows.push(row); console.log(JSON.stringify(row));
    }
  }
  for (const task of tasks) for (const arm of arms) {
    const group = rows.filter(r => r.task === task && r.arm === arm);
    console.log(JSON.stringify({ task, arm, ...outcomeCounts(group),
      runs_with_cuts: group.filter(r => r.cut_turns.length).length, runs_over_60k: group.filter(r => r.peak_context >= 60000).length,
      runs_over_30_turns: group.filter(r => r.turns >= 30).length, api_equivalent_usd: spread(group.map(r => r.cost_usd)),
      peak_context: spread(group.map(r => r.peak_context)), turns: spread(group.map(r => r.turns)) }));
  }
}

if (import.meta.main) await main().catch(e => { console.error(e.message); process.exitCode = 1; });
