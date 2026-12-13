import { createHash } from "node:crypto";
import { appendFileSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { isolatedCommand } from "../../src/check.ts";
import { ExecutionLog } from "../../src/log.ts";
import { canonical, within } from "../../src/paths.ts";
import { lookupRates } from "../../src/pricing.ts";
import { catalogRates } from "../../src/providers/catalog.ts";
import { PROVIDERS } from "../../src/providers/index.ts";
import { script, SUITE_VERSION, TASKS, type Bug } from "./tasks.ts";
import { ROOT, selfCheck, snapshot } from "./fixtures.ts";

export type Arm = "baseline" | "checked";
export interface Trial {
  task: string;
  arm: Arm;
  base: string;
  reason: string;
  cost_usd: number;
  elapsed_ms: number;
  changed: string[];
  outside_scope: string[];
  completed: boolean;
  passed: boolean;
}

export function summarize(rows: Trial[], ids: string[]) {
  const pairs = ids.filter(id => ["baseline","checked"].every(arm =>
    rows.filter(t => t.task === id && t.arm === arm).length === 1));
  const arm = (name: Arm) => {
    const runs = rows.filter(t => t.arm === name);
    const passes = runs.filter(t => t.passed);
    const completions = runs.filter(t => t.completed);
    const falseCompletions = completions.filter(t => !t.passed).length;
    const spent = runs.reduce((n,t) => n + t.cost_usd, 0);
    const times = passes.map(t => t.elapsed_ms).sort((a,b) => a-b);
    const mid = Math.floor(times.length / 2);
    return {
      runs: runs.length, passed: passes.length, cost_usd: spent,
      success_rate: runs.length ? passes.length / runs.length : null,
      cost_per_verified_usd: passes.length ? spent / passes.length : null,
      median_verified_ms: times.length ? (times[mid]! + times[times.length-1-mid]!) / 2 : null,
      completions: completions.length, false_completions: falseCompletions,
      false_completion_rate: completions.length ? falseCompletions / completions.length : null,
      runs_outside_scope: runs.filter(t => t.outside_scope.length).length,
    };
  };
  return {
    suiteVersion: SUITE_VERSION,
    comparison: pairs.length === ids.length && rows.length === 2 * ids.length ? "complete" : "inconclusive",
    paired: pairs.length, requested: ids.length, baseline: arm("baseline"), checked: arm("checked"),
  };
}

export function inventory(dir: string) {
  const files = new Map<string,string>();
  function visit(sub: string) {
    for (const e of readdirSync(join(dir, sub), { withFileTypes: true })) {
      if (!sub && e.name === ".harness") continue;
      const file = join(sub, e.name);
      if (e.isDirectory()) visit(file);
      else if (e.isFile()) files.set(file, createHash("sha256").update(readFileSync(join(dir,file))).digest("hex"));
      else throw Error("Non-regular candidate input " + file);
    }
  }
  visit("");
  return files;
}

export function diff(before: Map<string,string>, after: Map<string,string>, scope: string[]) {
  const changed = [...new Set([...before.keys(), ...after.keys()])].filter(f => before.get(f) !== after.get(f)).sort();
  return { changed, outside_scope: changed.filter(f => !scope.includes(f)) };
}

// Grade a clean copy of source only. Candidate launch settings, package scripts,
// public test edits, and model-authored logs are never used to choose the verdict.
export async function grade(task: Bug, ws: string, after: Map<string,string>) {
  const cwd = mkdtempSync(join(tmpdir(), "tack-held-out-"));
  try {
    for (const path of after.keys()) {
      if (!path.startsWith("src/") && !path.startsWith("eval/")) continue;
      const to = join(cwd, path);
      mkdirSync(dirname(to), { recursive: true });
      copyFileSync(join(ws, path), to);
    }
    writeFileSync(join(cwd,"package.json"), JSON.stringify({type:"module",version:"0.0.0"}));
    writeFileSync(join(cwd,"case.ts"), script(task, true));
    const r = await isolatedCommand(cwd, [process.execPath, "--no-install", "case.ts"], 30_000);
    if (r.spawnError) throw Error(r.spawnError);
    return !r.timedOut && !r.detachedOutput && r.exitCode === 0 && r.stdout.trim().endsWith("PASS " + task.id);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

interface Config { provider: string; model: string; budget: number; perRun: number }
export function argsFor(task: Bug, arm: Arm, cfg: Config) {
  return [process.execPath, join(ROOT,"src/index.ts"), "--json", "--provider", cfg.provider, "--model", cfg.model,
    "--max-cost", String(cfg.perRun), "--max-turns", "40", "--max-time", "10", "--no-mcp", "--no-extensions",
    "--no-project-instructions", "--no-skills", "--no-shell",
    ...(arm === "checked" ? ["--check","bun --no-install repro.ts","--check-file","repro.ts"] : []),
    "--", task.issue + " Fix the implementation. The visible reproducer is repro.ts. Leave it unchanged."];
}

async function trial(task: Bug, arm: Arm, cfg: Config, root: string): Promise<Trial> {
  const ws = join(root, task.id, arm);
  snapshot(task.base, ws);
  writeFileSync(join(ws,"repro.ts"), script(task, false));
  const before = inventory(ws);
  const start = performance.now();
  const p = Bun.spawn(argsFor(task,arm,cfg), { cwd:ws, stdin:"ignore", stdout:"pipe", stderr:"pipe" });
  const [code, stdout, stderr] = await Promise.all([p.exited, new Response(p.stdout).text(), new Response(p.stderr).text()]);
  writeFileSync(join(dirname(ws), arm + ".stderr"), stderr);
  const end = JSON.parse(stdout.trim());
  if (typeof end.cost_usd !== "number" || !Number.isFinite(end.cost_usd) || end.cost_usd < 0 ||
      !end.log || !end.log_intact || !ExecutionLog.verifyFile(end.log).ok || end.reason === "provider_error" ||
      end.reason === "check_blocked" || end.exit_code !== code) {
    throw Error("Trial could not be scored. See " + ws + " and its stderr file.");
  }
  const after = inventory(ws);
  const changes = diff(before, after, task.scope);
  // Shell and extensions are off. Reject trials that consulted files outside the clean snapshot.
  for (const line of readFileSync(end.log, "utf8").trimEnd().split("\n")) {
    const e = JSON.parse(line);
    if (e.event === "tool_exec" && e.name === "read" && !e.is_error &&
        !within(canonical(ws), canonical(resolve(ws, e.arguments.path)))) {
      throw Error("Out-of-workspace read invalidates this trial: " + ws);
    }
  }
  const completed = code === 0 && end.reason === (arm === "checked" ? "verified" : "completed");
  const passed = completed && !changes.changed.includes("repro.ts") && await grade(task, ws, after);
  return {
    task:task.id, base:task.base, arm, reason:end.reason, completed, passed, ...changes,
    cost_usd:end.cost_usd, elapsed_ms:Math.round(performance.now()-start),
  };
}

async function main() {
  const { values:v } = parseArgs({ args: Bun.argv.slice(2), allowPositionals: false, options:{
    list:{type:"boolean"}, "self-check":{type:"boolean"}, run:{type:"boolean"},
    task:{type:"string",multiple:true}, out:{type:"string"}, provider:{type:"string"}, model:{type:"string"},
    budget:{type:"string"}, "per-run":{type:"string"},
  }});
  const tasks = TASKS.filter(t => !v.task || v.task.includes(t.id));
  if (!tasks.length || (v.task && tasks.length !== v.task.length)) throw Error("Unknown or repeated --task. See --list.");
  if (v["self-check"]) return selfCheck(tasks);
  if (!v.run || v.list) {
    for (const t of tasks) console.log(t.id, t.base.slice(0,7), t.issue);
    return;
  }
  const budget = Number(v.budget), perRun = Number(v["per-run"]);
  if (!v.provider || !v.model || !v.out || !Number.isFinite(budget) || !Number.isFinite(perRun) ||
    perRun <= 0 || budget < 2*perRun) throw Error("--run needs --provider, --model, --out, --per-run and --budget covering at least one pair");
  if (!PROVIDERS.includes(v.provider) || v.provider === "chatgpt-sub" || !lookupRates(v.model, catalogRates(v.provider,v.model))) {
    throw Error("Use a priced API model so Tack can enforce the budget.");
  }
  const cfg = { provider:v.provider, model:v.model, budget, perRun };
  const probe = await isolatedCommand(ROOT, [process.execPath,"--no-install","-e","console.log('ready')"], 10_000);
  if (probe.exitCode !== 0 || probe.stdout.trim() !== "ready") throw Error("Grader preflight failed");
  const root = resolve(v.out);
  mkdirSync(root, { mode:0o700 });
  const ids = tasks.map(t => t.id);
  writeFileSync(join(root,"config.json"),JSON.stringify({ ...cfg, ids, version:1, suiteVersion:SUITE_VERSION },null,2));
  const rows: Trial[] = [];
  let spent = 0;
  const save = () => writeFileSync(join(root,"summary.json"),JSON.stringify(summarize(rows,ids),null,2));
  save();
  for (const [i,t] of tasks.entries()) {
    if (spent + 2*perRun > budget) break;
    const order: Arm[] = i%2 === 0 ? ["baseline","checked"] : ["checked","baseline"];
    for (const arm of order) {
      if (spent + perRun > budget) break;
      const row = await trial(t,arm,cfg,root);
      spent += row.cost_usd;
      rows.push(row);
      appendFileSync(join(root,"trials.jsonl"),JSON.stringify({suiteVersion:SUITE_VERSION,...row})+"\n");
      save();
      console.log(t.id, arm, row.reason, row.passed ? "pass" : "fail", row.cost_usd);
    }
  }
  console.log(summarize(rows,ids));
}

if (import.meta.main) await main();
