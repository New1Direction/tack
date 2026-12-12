/**
 * Reading pilot (context pilot version 3): does long context hurt when the reading itself is large?
 *
 *   bun eval/reading-pilot/run.ts --list          # the tasks, their sizes and what is checked; no API
 *   bun eval/reading-pilot/run.ts --self-check    # no API: the empty table scores 0, the true table scores 100%
 *   bun eval/reading-pilot/run.ts --out <dir>     # 5 tasks x 2 arms on DeepSeek, total spend capped
 *
 * Versions 1 and 2 put the bug in small code next to large unrelated files; the model opened only the files that
 * mattered and never passed 46k tokens. Here every answer is a table whose entries are spread across ~100k tokens
 * of documents, with old values, rejected proposals and later corrections in between, so the reading can't be
 * skipped. Both arms run with --no-cut --no-shell: nothing manages context, and nothing can grep or script it.
 *
 * Arms:
 *   nomgmt   the documents in full
 *   control  only the sentences that matter, in the same order (docs/FACTS.md): proves each task is solvable
 *
 * The decision rule is fixed here, before any run, and saved with the results.
 */
import { lstatSync, realpathSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { decide } from "../pilot-decision.ts";
import { buildTasks, TASKS, type Files, type ReadingTask, type Table } from "./tasks.ts";

export { decide };
export type Arm = "nomgmt" | "control";
export const ARMS: readonly Arm[] = ["control", "nomgmt"];
export const PILOT_VERSION = 3;
export const TRIAL_FLAGS = ["--no-cut", "--no-shell"] as const;

export const DECISION_RULE = `Reading pilot (version ${PILOT_VERSION}; both arms: ${TRIAL_FLAGS.join(" ")}). Decision rule (fixed before running):
  A task passes only when every entry of its table is right; the share of right entries is recorded too.
  - fewer than five complete pairs      -> inconclusive
  - nomgmt passes 4 or 5 of 5            -> long context did not hurt at ~100k: make the tasks harder (more or longer documents).
  - nomgmt fails 2+ tasks that control passes -> long context hurts: go to step 2 (add the current-management arm).
  - anything else (e.g. control also fails)   -> inconclusive: fix the failing tasks, then rerun.`;

const ROOT = resolve(dirname(new URL(import.meta.url).pathname), "../..");

const stub = (t: ReadingTask) => `"""Filled in from the documents. See the task."""\n\n${t.variable} = {}\n`;

/** The repo for a task in one arm. */
export function repoFiles(task: ReadingTask, arm: Arm): Files {
  const pkg = task.module.split("/")[0]!;
  const base: Files = { [`${pkg}/__init__.py`]: "", [task.module]: stub(task) };
  return arm === "control" ? { ...base, "docs/FACTS.md": task.facts } : { ...base, ...task.docs };
}

export const issueFor = (task: ReadingTask, arm: Arm): string =>
  task.issue + " Use one literal Python dictionary of strings. No imports or computed expressions." +
  (arm === "control" ? "\n\n(This copy of the repo has only the sentences that matter from each document, in docs/FACTS.md, under each document's path.)" : "");

export function writeFiles(dir: string, files: Files): void {
  for (const [path, body] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), body);
  }
}

/** Compares the model's table with the truth. */
export function score(task: ReadingTask, got: Table | null): { right: number; total: number; wrong: string[] } {
  const keys = Object.keys(task.truth);
  const wrong = keys.filter((k) => String(got?.[k] ?? "").trim() !== task.truth[k]);
  return { right: keys.length - wrong.length, total: keys.length, wrong };
}

// Only the trusted parser runs. The candidate is data on stdin, never imported or executed.
const TABLE_PARSER = `
import ast, json, sys
body = ast.parse(sys.stdin.buffer.read().decode("utf-8")).body
if body and isinstance(body[0], ast.Expr) and isinstance(body[0].value, ast.Constant) and isinstance(body[0].value.value, str):
    body = body[1:]
assignment, = body
if not isinstance(assignment, ast.Assign):
    sys.exit(1)
target, = assignment.targets
if not isinstance(target, ast.Name) or target.id != sys.argv[1] or not isinstance(assignment.value, ast.Dict):
    sys.exit(1)
table = {}
for k, v in zip(assignment.value.keys, assignment.value.values):
    if not all(isinstance(x, ast.Constant) and isinstance(x.value, str) for x in (k, v)) or k.value in table:
        sys.exit(1)
    table[k.value] = v.value
print(json.dumps(table))
`;

export function readTable(dir: string, task: ReadingTask): Table | null {
  try {
    const file = join(realpathSync(dir), task.module);
    const st = lstatSync(file);
    if (!st.isFile() || st.size > 256 * 1024 || realpathSync(file) !== file) return null;
    const p = Bun.spawnSync(["python3", "-I", "-S", "-c", TABLE_PARSER, task.variable], {
      stdin: readFileSync(file), env: { PATH: process.env.PATH ?? "/usr/bin:/bin" }, timeout: 10_000,
    });
    return p.exitCode === 0 ? JSON.parse(p.stdout.toString()) as Table : null;
  } catch { return null; }
}

const tokens = (files: Files) => Math.round(Object.values(files).reduce((n, s) => n + s.length, 0) / 4);

function list(tasks: readonly ReadingTask[]): void {
  for (const t of tasks) {
    console.log(`${t.id}: ${Object.keys(t.truth).length} entries in ${t.module} (${t.variable}); nomgmt ${Object.keys(t.docs).length} documents ≈${Math.round(tokens(t.docs) / 1000)}k tokens; control ≈${Math.round(t.facts.length / 400) / 10}k tokens`);
    console.log(`  ${t.issue}\n`);
  }
}

function selfCheck(scratch: string, tasks: readonly ReadingTask[]): boolean {
  let ok = true;
  for (const task of tasks) {
    const dir = mkdtempSync(join(scratch, `${task.id}-`));
    writeFiles(dir, repoFiles(task, "nomgmt"));
    const empty = score(task, readTable(dir, task));
    writeFileSync(join(dir, task.module), `${task.variable} = ${JSON.stringify(task.truth, null, 2)}\n`);
    const full = score(task, readTable(dir, task));
    // Every fact sentence of the control arm must appear, word for word, in the full documents.
    const missing = task.facts.split("\n").filter((l) => l && !l.startsWith("#") && !l.startsWith("The sentences") && !Object.values(task.docs).some((d) => d.includes(l)));
    const good = empty.right === 0 && full.right === full.total && missing.length === 0;
    ok &&= good;
    console.log(`${good ? "ok  " : "BAD "} ${task.id}: empty table ${empty.right}/${empty.total}, true table ${full.right}/${full.total}, control sentences missing from the documents: ${missing.length}`);
  }
  return ok;
}

interface Trial {
  task: string; arm: Arm; pass: boolean; right: number; total: number; wrong: string[];
  end_reason: string;
  /** Why a failure happened: the context overflowed, the run hit a turn/cost/time limit, crashed, or finished with wrong entries. */
  failure?: "context_limit" | "turn_or_cost_limit" | "error" | "wrong_answer";
  turns: number; peak_context: number; cost_usd: number; repo_tokens: number;
}

interface LogEvent { event: string; reason?: string; error?: string; cost_usd?: number; usage?: { inputTokens: number; cacheReadTokens: number; cacheWriteTokens: number } }

function readLog(dir: string): LogEvent[] {
  const runs = join(dir, ".harness", "runs");
  const id = readdirSync(runs).sort().pop();
  if (!id) throw new Error(`no run in ${runs}`);
  return readFileSync(join(runs, id, "log", "execution.log.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as LogEvent);
}

export function classify(pass: boolean, end: LogEvent | undefined): Trial["failure"] {
  if (pass) return undefined;
  const reason = end?.reason ?? "no_run_end";
  const text = `${reason} ${end?.error ?? ""}`.toLowerCase();
  if (/context|too long|maximum.*tokens|prompt is too long/.test(text)) return "context_limit";
  if (/max_turns|max_cost|max_time/.test(reason)) return "turn_or_cost_limit";
  if (reason !== "completed") return "error";
  return "wrong_answer";
}

async function trial(task: ReadingTask, arm: Arm, out: string, opts: { provider: string; model: string; perRun: number }): Promise<Trial> {
  const dir = mkdtempSync(join(out, `${task.id}-${arm}-`));
  const files = repoFiles(task, arm);
  writeFiles(dir, files);
  const p = Bun.spawn(
    ["bun", join(ROOT, "src/index.ts"), "--provider", opts.provider, "--model", opts.model, "-w", dir,
      ...TRIAL_FLAGS, "--max-cost", String(opts.perRun), "--max-turns", "80", "--max-time", "25", issueFor(task, arm)],
    { cwd: dir, stdout: "ignore", stderr: "pipe", stdin: "ignore" },
  );
  const stderr = await new Response(p.stderr).text();
  await p.exited;
  writeFileSync(join(out, `${task.id}-${arm}.stderr.txt`), stderr);
  const log = readLog(dir);
  const end = log.find((e) => e.event === "run_end");
  const turns = log.filter((e) => e.event === "model_turn");
  const peak = Math.max(0, ...turns.map((e) => (e.usage ? e.usage.inputTokens + e.usage.cacheReadTokens + e.usage.cacheWriteTokens : 0)));
  const s = score(task, readTable(dir, task));
  const pass = s.right === s.total;
  return { task: task.id, arm, pass, right: s.right, total: s.total, wrong: s.wrong, end_reason: end?.reason ?? "no_run_end",
    failure: classify(pass, end), turns: turns.length, peak_context: peak, cost_usd: end?.cost_usd ?? 0, repo_tokens: tokens(files) };
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    args: Bun.argv.slice(2),
    options: {
      list: { type: "boolean" }, "self-check": { type: "boolean" }, out: { type: "string" },
      provider: { type: "string", default: "deepseek" }, model: { type: "string", default: "deepseek-v4-pro" },
      budget: { type: "string", default: "2" }, "per-run": { type: "string", default: "0.4" },
      scale: { type: "string", default: "1" }, arms: { type: "string", default: ARMS.join(",") },
    },
  });
  const scale = Number(values.scale);
  if (!(scale > 0)) throw new Error("--scale must be a positive number");
  const arms = values.arms!.split(",") as Arm[];
  if (!arms.length || arms.some((a) => !ARMS.includes(a))) throw new Error(`--arms must be from ${ARMS.join(",")}`);
  const tasks = buildTasks(scale);
  if (values.list) return list(tasks);
  const out = resolve(values.out ?? mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "tack-reading-pilot-")));
  mkdirSync(out, { recursive: true });
  if (values["self-check"]) process.exit(selfCheck(out, tasks) ? 0 : 1);

  const budget = Number(values.budget), perRun = Number(values["per-run"]);
  const header = `${DECISION_RULE}\nThis run: scale ${scale} (documents about ${Math.round(100 * scale)}k tokens), arms ${arms.join(", ")}, model ${values.model}.`;
  console.log(header + "\n");
  writeFileSync(join(out, "decision-rule.txt"), header + "\n");
  const trials: Trial[] = [];
  let spent = 0;
  for (const arm of arms) {
    for (const task of tasks) {
      if (spent + perRun > budget) { console.log(`stopping: $${spent.toFixed(3)} spent, the next run could pass the $${budget} cap`); break; }
      const t = await trial(task, arm, out, { provider: values.provider!, model: values.model!, perRun });
      spent += t.cost_usd;
      trials.push(t);
      writeFileSync(join(out, "trials.jsonl"), trials.map((x) => JSON.stringify(x)).join("\n") + "\n");
      console.log(`${t.arm.padEnd(7)} ${t.task.padEnd(13)} ${t.pass ? "PASS" : `fail (${t.failure})`} ${t.right}/${t.total}  turns=${t.turns} peak=${t.peak_context} cost=$${t.cost_usd.toFixed(4)} end=${t.end_reason}${t.wrong.length ? `  wrong: ${t.wrong.join(", ")}` : ""}`);
    }
  }
  const verdict = decide(trials);
  writeFileSync(join(out, "verdict.txt"), `${verdict}\nspent $${spent.toFixed(4)}\n`);
  console.log(`\n${verdict}\nspent $${spent.toFixed(4)} of $${budget}\nresults: ${out}`);
}

if (import.meta.main) await main();
