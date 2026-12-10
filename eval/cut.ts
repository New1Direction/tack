// Matched, live-model evaluation. Each arm gets a fresh copy of the same files.
// Prompts describe only the deliverable. The grader never executes model-written code.
import { mkdtempSync, mkdirSync, openSync, closeSync, constants, fstatSync, readFileSync, writeFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { detectSandboxKind, probeSandbox } from "../src/sandbox.ts";
import { ExecutionLog } from "../src/log.ts";

const root = mkdtempSync(join(tmpdir(), "tack-eval-"));
const cli = join(import.meta.dir, "../src/index.ts");
const provider = "chatgpt-sub", model = "gpt-6.2-sol";
const cases = [
  { name: "config", prompt: "Migrate settings.json to an answer.json object with an integer timeout_ms and a boolean retry. Use the values from the old configuration.", files: { "settings.json": '{"timeout_s":3,"retry":"off"}' }, expected: { timeout_ms: 3000, retry: false } },
  { name: "failures", prompt: "Triage the CI shards. Write answer.json mapping each failing test to its error code. Ignore retries that ultimately pass.", ...shards() },
  { name: "migration", prompt: "Generate answer.json as the new enabled-route manifest. Use routes.json as the base and apply overrides.json in order. Produce a JSON array of enabled route names, sorted alphabetically.", ...routes() },
];

function shards() {
  const files: Record<string, string> = {};
  for (let shard = 0; shard < 3; shard++) {
    const lines = Array.from({ length: 380 }, (_, n) => `test=case_${shard}_${n} attempt=1 status=pass duration_ms=${n + 9}`);
    lines.splice(73 + shard, 0, "test=transient attempt=1 status=fail code=ETEMP");
    lines.push("test=transient attempt=2 status=pass");
    if (shard !== 1) lines.splice(142 + shard, 0, `test=case_${shard}_final attempt=1 status=fail code=E${shard + 10}`);
    files[`shard-${shard}.log`] = lines.join("\n");
  }
  return { files, expected: { case_0_final: "E10", case_2_final: "E12" } };
}

function routes() {
  const base = Array.from({ length: 670 }, (_, i) => ({ name: `route-${i}`, enabled: i % 4 === 0 }));
  const changes = Array.from({ length: 270 }, (_, i) => ({ name: `route-${i % 170}`, enabled: i % 9 === 0 }));
  const enabled = new Map(base.map(r => [r.name, r.enabled]));
  for (const r of changes) enabled.set(r.name, r.enabled);
  return { files: { "routes.json": JSON.stringify(base, null, 2), "overrides.json": JSON.stringify(changes, null, 2) },
    expected: [...enabled].filter(([, on]) => on).map(([name]) => name).sort() };
}

function grade(path: string, expected: unknown): boolean {
  try {
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const st = fstatSync(fd);
      return st.isFile() && st.size < 1_000_000 && isDeepStrictEqual(JSON.parse(readFileSync(fd, "utf8")), expected);
    } finally { closeSync(fd); }
  } catch { return false; }
}

async function main() {
  console.log(JSON.stringify({ provider, model, root, tasks: cases.length, arms: ["on", "off"] }));
  const probeDir = join(root, "probe"), logDir = join(probeDir, "log");
  mkdirSync(logDir, { recursive: true });
  const problem = probeSandbox({ workspace: root, mode: "workspace", kind: detectSandboxKind(), network: false, logDir }, probeDir);
  if (problem) throw new Error("No runs started: " + problem);
  const rows = [];
  for (const [i, task] of cases.entries()) {
    for (const cut of (i % 2 ? ["off", "on"] : ["on", "off"])) {
      const ws = join(root, task.name + "-" + cut);
      mkdirSync(ws);
      for (const [file, data] of Object.entries(task.files)) writeFileSync(join(ws, file), data);
      const proc = Bun.spawn([process.execPath, cli, "-w", ws, "--provider", provider, "--model", model,
        "--max-time", "6", "--max-turns", "16", ...(cut === "off" ? ["--no-cut"] : []), task.prompt], {
        cwd: ws, env: { ...process.env, TACK_ANIM: "off" }, stdin: "ignore", stdout: "ignore", stderr: "inherit",
      });
      const exit = await proc.exited;
      const runs = join(ws, ".harness/runs");
      const dir = join(runs, readdirSync(runs)[0]!);
      const log = join(dir, "log/execution.log.jsonl");
      if (!ExecutionLog.verifyFile(log).ok) throw new Error("Run did not produce a verified log: " + ws);
      const entries = readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line));
      const end = entries.at(-1);
      if (end.reason === "provider_error") throw new Error("Live provider unavailable; partial results only");
      const cuts = entries.filter(e => e.event === "tool_exec" && e.name === "bash" &&
        /\bcut\b/.test(e.arguments.command) && /^cut [1-9]\d* block\(s\)$/m.test(e.output)).length;
      const row = { task: task.name, cut, pass: exit === 0 && grade(join(ws, "answer.json"), task.expected),
        cuts, api_equivalent_usd: end.cost_usd, tokens: end.totals };
      rows.push(row);
      console.log(JSON.stringify(row));
    }
  }
  for (const cut of ["on", "off"]) {
    const arm = rows.filter(r => r.cut === cut);
    console.log(JSON.stringify({ cut, runs: arm.length, passed: arm.filter(r => r.pass).length,
      pass_rate: arm.filter(r => r.pass).length / arm.length, runs_with_cuts: arm.filter(r => r.cuts > 0).length,
      cut_batches: arm.reduce((n, r) => n + r.cuts, 0), total_api_equivalent_usd: arm.reduce((n, r) => n + r.api_equivalent_usd, 0) }));
  }
}

await main().catch(error => { console.error(error.message); process.exitCode = 1; });
