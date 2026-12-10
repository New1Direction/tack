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

const model = "gpt-6.2-sol", arms = ["off", "on", "nudge"] as const;
type Arm = typeof arms[number];
const tasks: Task[] = ["incidents", "migration"];
const trials = 5;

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

async function worker(ws: string, task: Task, trial: number, arm: Arm) {
  mkdirSync(ws);
  const f = fixture(task, trial);
  for (const [path, data] of f.files) writeFileSync(join(ws, path), data);
  let stage = 0, turn = 0, transcript = "", logPath = "", activeTool = "", passedStages = 0;
  let marks = new Set<string>();
  const cutTurns: number[] = [];
  const silent = () => {};
  const code = await run({ workspace: ws, provider: "chatgpt-sub", model, "no-cut": arm === "off", "cut-nudge": arm === "nudge",
    "max-time": "90", "max-turns": "180" }, f.requests[0]!, {
    activity: silent, meter: silent, reply: silent, close: silent,
    event: e => { if (e.type === "Thinking") turn++; },
    toolCall: c => { activeTool = c.name; },
    toolResult: () => {
      if (activeTool !== "bash") return;
      const next = cutBlocks(readTranscript(transcript));
      if ([...next].some(k => !marks.has(k))) cutTurns.push(turn);
      marks = next;
    },
    read: async () => {
      const answer = f.answers[stage]!;
      if (grade(join(ws, answer.path), answer.expected)) passedStages++;
      return f.requests[++stage] ?? null;
    },
  }, async (history, runtime, log) => {
    transcript = history.path; logPath = log.path;
    const calls = f.evidencePaths.map((path, i) => ({ id: "handoff_" + i, name: "read", arguments: { path } }));
    const edit = { id: "handoff_index", name: "edit", arguments: { path: "trace-index.txt", new_text: f.index } };
    const all = [...calls, edit];
    history.appendAssistant("Collected the diagnostic shards and indexed their trace IDs for the investigation.", all);
    const results = [];
    for (const c of all) {
      const r = await runtime.execute(c);
      if (r.is_error) throw Error("Unable to seed evidence: " + r.content);
      results.push(r);
    }
    history.appendResults(results, "Evidence collection complete.");
    log.append({ event: "eval_handoff", blocks: all.length, task, trial, arm });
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
  return { task, trial, arm, pass: code === 0 && passedStages === f.answers.length && passedChecks === f.checks.length,
    passedStages, stages: f.answers.length, passedChecks, checks: f.checks.length, turns: turns.length,
    peak_context: Math.max(...turns.map(e => e.context_tokens)), cut_turns: cutTurns, nudge_turn: events.find(e => e.event === "cut_nudge")?.turn ?? null,
    reported_cache_turns: turns.filter(e => e.reported_cache?.cached_tokens != null).length,
    cache_read_tokens: end.totals.cacheReadTokens, cache_write_tokens: end.totals.cacheWriteTokens, cost_usd: end.cost_usd as number, journal: logPath };
}

type Row = Awaited<ReturnType<typeof worker>>;
function spread(xs: number[]) {
  const v = xs.toSorted((a, b) => a - b);
  const quantile = (p: number) => {
    const i = (v.length - 1) * p, lo = Math.floor(i);
    return v[lo]! + (i - lo) * (v[Math.ceil(i)]! - v[lo]!);
  };
  return { median: quantile(.5), q1: quantile(.25), q3: quantile(.75), min: v[0], max: v.at(-1) };
}

async function main() {
  if (Bun.argv[2] === "--worker") {
    const [, , , ws, task, trial, arm, result] = Bun.argv;
    const row = await worker(ws!, task as Task, Number(trial), arm as Arm);
    writeFileSync(result!, JSON.stringify(row) + "\n", { flag: "wx" });
    return;
  }
  const { values } = parseArgs({ args: Bun.argv.slice(2), options: { resume: { type: "string" } } });
  const root = values.resume ? resolve(values.resume) : mkdtempSync(join(tmpdir(), "tack-eval-"));
  console.log(JSON.stringify({ model, root, tasks, trials, arms, runs: tasks.length * trials * arms.length }));
  const probe = join(root, "probe"), logDir = join(probe, "log");
  mkdirSync(logDir, { recursive: true });
  const problem = probeSandbox({ workspace: root, mode: "workspace", kind: detectSandboxKind(), network: false, logDir }, probe);
  if (problem) throw Error("No runs started: " + problem);
  const rows: Row[] = [];
  for (let trial = 1; trial <= trials; trial++) for (const [j, task] of tasks.entries()) {
    for (let k = 0; k < arms.length; k++) {
      const arm = arms[(k + trial + j) % arms.length]!, name = [task, trial, arm].join("-");
      const result = join(root, name + ".json");
      if (!existsSync(result)) {
        const dir = mkdtempSync(join(root, name + "-"));
        const p = Bun.spawn([process.execPath, import.meta.path, "--worker", join(dir, "workspace"), task, String(trial), arm, result], {
          stdin: "ignore", stdout: "inherit", stderr: "inherit", env: { ...process.env, TACK_ANIM: "off" },
        });
        if (await p.exited) throw Error("Resume using: bun eval/cut.ts --resume " + root);
      }
      const row: Row = JSON.parse(readFileSync(result, "utf8"));
      rows.push(row); console.log(JSON.stringify(row));
    }
  }
  for (const task of tasks) for (const arm of arms) {
    const group = rows.filter(r => r.task === task && r.arm === arm);
    console.log(JSON.stringify({ task, arm, runs: group.length, pass_rate: group.filter(r => r.pass).length / group.length,
      runs_with_cuts: group.filter(r => r.cut_turns.length).length, runs_over_60k: group.filter(r => r.peak_context >= 60000).length,
      runs_over_30_turns: group.filter(r => r.turns >= 30).length, api_equivalent_usd: spread(group.map(r => r.cost_usd)),
      peak_context: spread(group.map(r => r.peak_context)), turns: spread(group.map(r => r.turns)) }));
  }
}

if (import.meta.main) await main().catch(e => { console.error(e.message); process.exitCode = 1; });
