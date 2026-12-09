import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ExecutionLog } from "../src/log.ts";
import { detectSandboxKind, probeSandbox, type SandboxMode, type SandboxSpec } from "../src/sandbox.ts";
import { ToolRuntime } from "../src/tools.ts";
import { PNG_1X1, tmpWorkspace } from "./helpers.ts";

function setup(mode: SandboxMode = "none", network = true) {
  const ws = tmpWorkspace();
  const log = new ExecutionLog(join(ws, ".harness", "run", "log"));
  const spec: SandboxSpec = { mode, kind: mode === "none" ? null : detectSandboxKind(), workspace: ws, logDir: log.dir, network };
  const rt = new ToolRuntime({ workspace: ws, log, sandbox: spec, bashTimeoutMs: 10_000, maxResultChars: 2000, maxCaptureBytes: 1 << 20 });
  let n = 0;
  const call = (name: string, args: Record<string, unknown>) => rt.execute({ id: `c${++n}`, name, arguments: args });
  return { ws, log, rt, call, spec };
}

const hasSandbox = detectSandboxKind() !== null;

test("read: numbered lines, paging, directories, binary refusal, image hint", async () => {
  const { ws, call } = setup();
  writeFileSync(join(ws, "a.txt"), "one\ntwo\nthree\n");
  let r = await call("read", { path: "a.txt", offset: 2, limit: 1 });
  expect(r.content).toBe(`File: ${join(ws, "a.txt")} (lines 2-2 of 3)\n2| two`);
  r = await call("read", { path: "." });
  expect(r.content).toContain("a.txt");
  writeFileSync(join(ws, "b.bin"), Buffer.from([1, 0, 2]));
  r = await call("read", { path: "b.bin" });
  expect(r.is_error).toBe(true);
  writeFileSync(join(ws, "p.png"), PNG_1X1);
  r = await call("read", { path: "p.png" });
  expect(r.content).toContain('<image path="');
});

test("edit: create, unique patch, ambiguity error, literal $ patterns", async () => {
  const { ws, call } = setup();
  let r = await call("edit", { path: "src/x.ts", new_text: "a = 1\nb = 1\n" });
  expect(r.is_error).toBe(false);
  r = await call("edit", { path: "src/x.ts", old_text: "= 1", new_text: "= 2" });
  expect(r.is_error).toBe(true);
  expect(r.content).toContain("occurs 2 times");
  r = await call("edit", { path: "src/x.ts", old_text: "b = 1", new_text: "b = '$&$1'" });
  expect(r.content).toContain("line 2");
  expect(readFileSync(join(ws, "src/x.ts"), "utf8")).toBe("a = 1\nb = '$&$1'\n");
  r = await call("edit", { path: "src/x.ts", old_text: "= 1", new_text: "= 9", replace_all: true });
  expect(readFileSync(join(ws, "src/x.ts"), "utf8")).toBe("a = 9\nb = '$&$1'\n");
});

test("edit refuses the log directory", async () => {
  const { log, call } = setup();
  const r = await call("edit", { path: log.path, new_text: "x" });
  expect(r.is_error).toBe(true);
  expect(r.content).toContain("read-only execution log");
});

test("search: grep and glob, skipping .harness", async () => {
  const { ws, call } = setup();
  mkdirSync(join(ws, "src"));
  writeFileSync(join(ws, "src", "a.ts"), "export const needle = 1;\n");
  writeFileSync(join(ws, "src", "b.md"), "needle in docs\n");
  let r = await call("search", { pattern: "needle", glob: "*.ts" });
  expect(r.content).toContain("src/a.ts:1:export const needle");
  expect(r.content).not.toContain("b.md");
  r = await call("search", { pattern: "**/*.md", mode: "glob" });
  expect(r.content).toContain("src/b.md");
  r = await call("search", { pattern: "tool_exec" });
  expect(r.content).toContain("No matches");
});

test("bash: exit code, stderr, secrets removed from env", async () => {
  process.env.ANTHROPIC_API_KEY = "sk-secret-test";
  const { call } = setup();
  const r = await call("bash", { command: 'echo out; echo err >&2; echo "key=${ANTHROPIC_API_KEY:-none}"; exit 3' });
  expect(r.content).toContain("exit_code: 3");
  expect(r.content).toContain("err");
  expect(r.content).toContain("key=none");
  expect(r.is_error).toBe(false);
});

test("bash: timeout kills the whole process group, including children holding the pipe", async () => {
  const { call } = setup();
  const t0 = performance.now();
  const r = await call("bash", { command: "sleep 30 & sleep 31; echo never", timeout_ms: 1500 });
  expect(performance.now() - t0).toBeLessThan(6000);
  expect(r.is_error).toBe(true);
  expect(r.content).toContain("TIMEOUT");
  const ps = Bun.spawnSync(["pgrep", "-f", "sleep 3[01]"]).stdout.toString().trim();
  expect(ps).toBe("");
});

test("bash: a background child holding stdout does not hang the call; cleanup kills it", async () => {
  const { call, rt } = setup();
  const t0 = performance.now();
  const r = await call("bash", { command: "(sleep 42; echo late) & echo started" });
  expect(performance.now() - t0).toBeLessThan(3000);
  expect(r.content).toContain("started");
  expect(r.content).toContain("background process");
  expect(Bun.spawnSync(["pgrep", "-f", "sleep 42"]).stdout.toString().trim()).not.toBe("");
  rt.cleanup();
  await Bun.sleep(200);
  expect(Bun.spawnSync(["pgrep", "-f", "sleep 42"]).stdout.toString().trim()).toBe("");
});

test("long output is cut in the transcript but kept in the log", async () => {
  const { call, log } = setup();
  const r = await call("bash", { command: "seq 1 5000" });
  expect(r.content.length).toBeLessThan(2400);
  expect(r.content).toContain("chars cut here");
  const entry = readFileSync(log.path, "utf8").trim().split("\n").map((l) => JSON.parse(l)).find((e) => e.event === "tool_exec");
  expect(entry.output).toContain("\n4999\n5000");
});

test.skipIf(!hasSandbox)("sandbox log mode: bash cannot write the log", async () => {
  const { call, log, spec } = setup("log");
  expect(probeSandbox(spec, spec.workspace)).toBeNull();
  const r = await call("bash", { command: `echo forged >> '${log.path}'; chmod 644 '${log.path}'; echo forged >> '${log.path}'; rm -f '${log.path}'; echo rc=$?` });
  expect(r.content).toMatch(/Read-only file system|Operation not permitted|Permission denied/);
  // The log records the command text itself, so check that no raw "forged" line got in.
  expect(readFileSync(log.path, "utf8").split("\n")).not.toContain("forged");
  expect(ExecutionLog.verifyFile(log.path).ok).toBe(true);
  log.append({ event: "after" });
  expect(log.tamperCount).toBe(0);
  expect(existsSync(log.path)).toBe(true);
});

test.skipIf(!hasSandbox)("sandbox workspace mode: writes outside the workspace fail, inside succeed", async () => {
  const { call, ws, spec } = setup("workspace");
  expect(probeSandbox(spec, spec.workspace)).toBeNull();
  const outside = `/root/.mh-test-outside-${process.pid}`;
  const r = await call("bash", { command: `touch inside.txt && echo in-ok; touch ${outside} && echo out-ok` });
  expect(r.content).toContain("in-ok");
  expect(r.content).not.toContain("out-ok");
  expect(existsSync(join(ws, "inside.txt"))).toBe(true);
  expect(existsSync(outside)).toBe(false);
  const e = await call("edit", { path: outside, new_text: "x" });
  expect(e.content).toContain("outside the workspace");
});

test.skipIf(!hasSandbox)("sandbox --no-network blocks network", async () => {
  const { call } = setup("log", false);
  const r = await call("bash", { command: "ip -o link 2>/dev/null | grep -v ' lo:' | wc -l; (exec 3<>/dev/tcp/1.1.1.1/80) 2>&1 | head -1" });
  expect(r.content).toMatch(/unreachable|Network|connect/i);
});
