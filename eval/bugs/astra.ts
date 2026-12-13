import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { AccountModels, type AccountModel } from "../../src/providers/account-models.ts";
import { effortLevels } from "../../src/providers/effort.ts";
import { isolatedCommand } from "../../src/check.ts";
import { ExecutionLog } from "../../src/log.ts";
import { canonical, configDir, within } from "../../src/paths.ts";
import { CALLS, LIMIT } from "./astra-limit.ts";
import { ROOT, snapshot } from "./fixtures.ts";
import { diff, grade, inventory } from "./run.ts";
import { prompt } from "./compare.ts";
import { tackProgress } from "./progress.ts";
import { SUITE_VERSION, TASKS, script, type Bug } from "./tasks.ts";

const provider = "chatgpt-sub", model = "gpt-6.3-astra", effort = "high";
const minutes = 10, targetFixes = 19;
class Blocked extends Error {}

export function selectAstra(catalog?: AccountModel[]) {
  if (!catalog) throw new Blocked("Tack needs a ChatGPT sign-in. Run tack login chatgpt.");
  const entry = catalog.find(m => m.model === model);
  if (!entry) throw new Blocked("The signed-in account did not list GPT-6.3 Astra. No fallback model was used.");
  if (!(entry.levels ?? effortLevels(provider,model)).includes(effort)) {
    throw new Blocked("High reasoning effort was not offered for Astra.");
  }
  return entry;
}

export async function lookupAstra(account = new AccountModels(false)) {
  // A refresh can take up to 60s. The interactive picker's short deadline
  // can expire before the subscription catalog request even starts.
  const catalog = await account.list(provider, true, 75_000).catch((error: unknown) => {
    if (error instanceof Error && error.name === "TimeoutError") {
      throw new Blocked("Subscription lookup timed out. No inference requests were made.");
    }
    throw new Blocked("Could not retrieve the subscription model catalog. Check connectivity and Tack sign-in.");
  });
  return selectAstra(catalog);
}

async function preflight() {
  if (process.env.OPENAI_BASE_URL || process.env.MH_CHATGPT_AUTH_BASE) {
    throw new Blocked("Remove custom OpenAI endpoints before using this benchmark.");
  }
  const result = await isolatedCommand(ROOT,[process.execPath,"--no-install","-e","console.log(1)"],10000)
    .catch(() => null);
  if (result?.exitCode !== 0 || result.stdout.trim() !== "1") throw new Blocked("The native check sandbox is unavailable.");
  console.log("Sandbox ready. Checking ChatGPT sign-in and model access…");
  const entry = await lookupAstra();
  console.log("Sandbox ready. Account lists " + model + (entry.levels ? " with high effort." : ". Requesting high effort."));
  return entry;
}

export function astraArgs(task: Bug, ws: string, window?: number, selfReview = false) {
  return [process.execPath,"--no-install","--preload",join(import.meta.dir,"astra-limit.ts"),join(ROOT,"src/index.ts"),
    "--json","--provider",provider,"--model",model,"--effort",effort,"--max-turns",String(CALLS),
    "--max-time",String(minutes),"--sandbox","workspace","--no-shell","--no-cut","--no-network",
    "--no-mcp","--no-extensions","--no-skills","--no-project-instructions",
    "--check","bun --no-install repro.ts","--check-file","repro.ts","--check-after-edit",
    ...(selfReview ? ["--self-review"] : []),
    ...(window ? ["--context-window",String(window)] : []),"--",prompt(task,ws,CALLS)];
}

interface Result {
  task: string; status: "pass" | "fail" | "unavailable"; completed: boolean; timedOut: boolean;
  reviewed: boolean;
  calls: number; seconds: number; input: number; cached: number; output: number;
  changed: number; outsideScope: number; progress: ReturnType<typeof tackProgress>;
}

export function summarizeAstra(rows: Result[], selfReview = false) {
  if (new Set(rows.map(r=>r.task)).size !== rows.length ||
      rows.some(r=>(r.reviewed && !selfReview) || (selfReview && r.completed && !r.reviewed)) ||
      rows.some(r=>!TASKS.some(t=>t.id === r.task) || !Number.isInteger(r.calls) || r.calls < 0 || r.calls > CALLS)) {
    throw new Error("Unexpected benchmark measurement");
  }
  const total = (f:(r:Result)=>number) => rows.reduce((sum,r)=>sum+f(r),0);
  const scored = rows.filter(r=>r.status !== "unavailable");
  const passed = scored.filter(r=>r.status==="pass").length;
  const complete = scored.length === TASKS.length;
  return {suiteVersion:SUITE_VERSION,selfReview,reviewed:rows.filter(r=>r.reviewed).length,
    provider,model,effort,callsPerTask:CALLS,minutesPerTask:minutes,requested:TASKS.length,
    complete, attempted:rows.length, scored:scored.length, passed, targetFixes, targetMet:complete ? passed >= targetFixes : null,
    falseCompletions:scored.filter(r=>r.completed && r.status==="fail").length,
    timedOut:rows.filter(r=>r.timedOut).length, calls:total(r=>r.calls), seconds:total(r=>r.seconds),
    input:total(r=>r.input), cached:total(r=>r.cached), output:total(r=>r.output),
    rejectedEdits:total(r=>r.progress?.rejected ?? 0), unchangedEdits:total(r=>r.progress?.unchanged ?? 0), rows};
}

async function trial(task: Bug, root: string, selfReview: boolean, window?: number): Promise<Result> {
  const dir = join(root,task.id), ws = join(dir,"work"), attempts = join(dir,"attempts");
  mkdirSync(dir,{mode:0o700});
  snapshot(task.base,ws);
  writeFileSync(join(ws,"repro.ts"),script(task,false));
  const before = inventory(ws);
  const start = Date.now();
  const child = Bun.spawn(astraArgs(task,ws,window,selfReview),{
    cwd:ws,stdin:"ignore",stdout:"pipe",stderr:"ignore",
    env:{HOME:process.env.HOME,TMPDIR:process.env.TMPDIR,LANG:"C",TACK_CONFIG_DIR:configDir(),
      PATH:dirname(process.execPath)+":/usr/bin:/bin",TACK_BENCH_ATTEMPTS:attempts},
  });
  let timedOut = false;
  const timer = setTimeout(()=>{timedOut=true; child.kill("SIGINT");},minutes*60000);
  const [code,stdout] = await Promise.all([child.exited,new Response(child.stdout).text()]).finally(()=>clearTimeout(timer));
  const seconds = Math.round((Date.now()-start)/1000);
  const calls = existsSync(attempts) ? readFileSync(attempts).length : 0;
  const end = JSON.parse(stdout.trim());
  if (!end.log || !within(ws,canonical(end.log)) || !end.log_intact || code !== end.exit_code ||
      !ExecutionLog.verifyFile(end.log).ok) throw new Blocked("Missing or invalid completion receipt for " + task.id);
  const events = readFileSync(end.log,"utf8").trim().split("\n").map(s=>JSON.parse(s));
  const first = events[0], last = events.at(-1);
  const reviews = events.filter(e=>e.event==="model_turn" && e.self_review);
  if (first.provider !== provider || first.model !== model || first.effort !== effort ||
      first.self_review !== selfReview || reviews.length > 1 ||
      last.event !== "run_end" || last.reason !== end.reason || last.log_tamper_events ||
      events.some(e=>e.event === "tool_exec" && e.name==="read" && !e.is_error &&
        !within(ws,canonical(resolve(ws,e.arguments.path))))) {
    throw new Blocked("Trial isolation or model identity could not be verified for " + task.id);
  }
  const usage = last.totals;
  const progress = tackProgress(ws,start);
  const after = inventory(ws), changes = diff(before,after,task.scope);
  const limited = end.reason === "provider_error" && calls === CALLS && String(end.error).includes(LIMIT);
  const available = !!progress && calls > 0 && events.some(e=>e.event==="model_turn") &&
    (timedOut || limited || ["verified","max_turns","max_time","context_limit","refusal","check_failed"].includes(end.reason));
  const passed = available && changes.changed.length > 0 && !changes.changed.includes("repro.ts") &&
    await grade(task,ws,after);
  return {task:task.id,status:!available ? "unavailable" : passed ? "pass" : "fail",
    completed:code===0 && end.reason==="verified",reviewed:reviews.length===1,timedOut:timedOut || end.reason==="max_time",
    calls,seconds,input:usage.inputTokens+usage.cacheReadTokens+usage.cacheWriteTokens,cached:usage.cacheReadTokens,
    output:usage.outputTokens,changed:changes.changed.length,outsideScope:changes.outside_scope.length,progress};
}

export function astraOptions(args: string[]) {
  const [mode,out,flag] = args;
  if (mode==="--preflight" && args.length===1) return {out:undefined,selfReview:false};
  if (mode!=="--run" || !out || out.startsWith("-") || args.length>3 || (flag!==undefined && flag!=="--self-review")) {
    throw new Blocked("Use --preflight or --run <new private directory outside the checkout> [--self-review].");
  }
  return {out,selfReview:flag==="--self-review"};
}

async function main() {
  const {out,selfReview} = astraOptions(Bun.argv.slice(2));
  const entry = await preflight();
  if (!out) return;
  const target = canonical(out);
  if (within(canonical(ROOT),target) || existsSync(target)) throw new Blocked("Use a new output directory outside the checkout.");
  mkdirSync(target,{mode:0o700});
  const root = realpathSync(target);
  const rows: Result[] = [];
  const save = () => {
    const summary = summarizeAstra(rows,selfReview);
    const staging = join(root,"summary.tmp");
    writeFileSync(staging,JSON.stringify(summary,null,2)+"\n",{mode:0o600});
    renameSync(staging,join(root,"summary.json"));
    return summary;
  };
  save();
  console.log(`Suite v${SUITE_VERSION} · self-review ${selfReview ? "on" : "off"}`);
  console.log("Private results in " + root);
  for (const task of TASKS) {
    console.log("Running " + (rows.length+1) + "/" + TASKS.length + "  " + task.id);
    const row = await trial(task,root,selfReview,entry.contextWindow);
    rows.push(row);
    const s = save();
    console.log("  " + row.status + "  " + row.calls + " calls  " + row.seconds + "s  " +
      (row.input + row.output) + " tokens  " + (row.progress?.rejected ?? 0) + " rejected edits");
    if (row.status==="unavailable") throw new Blocked("Trial unavailable. Stopping without counting an infrastructure failure as a failed patch. See " + root);
    console.log("  " + s.passed + " verified fixes across " + s.scored + " scored tasks");
  }
  console.log("Done. Private summary saved in " + join(root,"summary.json"));
}

if (import.meta.main) main().catch(e=>{
  console.error(e instanceof Blocked ? e.message : "Evaluation interrupted. Check disk space, local history and the native sandbox.");
  process.exitCode = 1;
});
