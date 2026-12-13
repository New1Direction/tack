import { expect, test } from "bun:test";
import { applyCuts, cutQueuePath, queuedCuts } from "../src/cut.ts";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { ExecutionLog } from "../src/log.ts";
import { detectSandboxKind, probeSandbox, wrapCommand, type SandboxMode, type SandboxSpec } from "../src/sandbox.ts";
import { ToolRuntime, type EscapeRequest, type ToolRuntimeOptions } from "../src/tools.ts";
import { Transcript } from "../src/transcript.ts";
import { hasLoopback, hasSandbox } from "./host.ts";
import { PNG_1X1, tmpWorkspace } from "./helpers.ts";

function setup(mode: SandboxMode = "none", network = true, approveEscape?: ToolRuntimeOptions["approveEscape"]) {
  const ws = tmpWorkspace();
  const log = new ExecutionLog(join(ws, ".harness", "run", "log"));
  const spec: SandboxSpec = { mode, kind: mode === "none" ? null : detectSandboxKind(), workspace: ws, logDir: log.dir, network };
  const rt = new ToolRuntime({ workspace: ws, log, sandbox: spec, bashTimeoutMs: 10_000, maxResultChars: 2000, maxCaptureBytes: 1 << 20, approveEscape });
  let n = 0;
  const call = (name: string, args: Record<string, unknown>) => rt.execute({ id: `c${++n}`, name, arguments: args });
  return { ws, log, rt, call, spec };
}

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw error;
  }
}

async function expectChildGone(ws: string) {
  const pid = Number(readFileSync(join(ws, "child.pid"), "utf8"));
  expect(Number.isSafeInteger(pid) && pid > 1).toBe(true);
  for (let i = 0; i < 50 && isRunning(pid); i++) await Bun.sleep(20);
  expect(isRunning(pid)).toBe(false);
}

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
  let r = await call("edit", { path: "src/x.ts", old_text: "", new_text: "a = 1\nb = 1\n" });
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

test("edit suggests a unique exact retry without changing whitespace or adjacent lines", async () => {
  const { ws, call } = setup();
  const file = join(ws, "sample");
  const original = "private context\r\n\tone\r\n  two\r\nlast\r\n";
  writeFileSync(file, original);
  const patch = (old_text: string) => call("edit", { path: "sample", old_text, new_text: "done" });
  const miss = await patch("  one\ntwo");
  expect(miss.is_error).toBe(true);
  expect(miss.content).toContain("line 2");
  expect(miss.content).toContain('old_text="\\tone\\r\\n  two"');
  expect(miss.content).not.toContain("private context");
  expect((await patch("2| \tone\n3|   two")).content).toContain("Remove the N|");
  expect((await patch("  one\nother")).content).not.toContain("old_text=");
  expect(readFileSync(file,"utf8")).toBe(original);
  expect((await patch("\tone\r\n  two")).is_error).toBe(false);
  expect(readFileSync(file,"utf8")).toBe("private context\r\ndone\r\nlast\r\n");
});

test("edit reports ambiguous locations and leaves repeated or unchanged text intact", async () => {
  const { ws, call } = setup();
  const file = join(ws, "sample");
  const original = "x\ny\nx\ny\n  x\ny\n";
  writeFileSync(file, original);
  const patch = (old_text: string, new_text = "z") => call("edit", { path:"sample", old_text, new_text });
  expect((await patch("x\ny")).content).toContain("lines 1, 3, 5");
  expect((await patch("\tx\ny")).content).not.toContain("old_text=");
  expect((await patch("  x", "  x")).content).toContain("Unchanged");
  expect((await patch("",original)).content).toContain("Unchanged");
  expect(readFileSync(file,"utf8")).toBe(original);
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

test("bash: every provider's key variable is removed from the model's commands", async () => {
  const { CATALOG, OPENAI_COMPATIBLE_KEY_ENV } = await import("../src/providers/catalog.ts");
  const names = [...new Set([...Object.values(CATALOG).map((p) => p.keyEnv), OPENAI_COMPATIBLE_KEY_ENV, "OPENAI_API_KEY"])];
  expect(names).toContain("DEEPSEEK_API_KEY");
  for (const n of names) process.env[n] = `secret-${n}`;
  try {
    const { call } = setup();
    const r = await call("bash", { command: "env" });
    for (const n of names) expect(r.content).not.toContain(`secret-${n}`);
  } finally {
    for (const n of names) delete process.env[n];
  }
});

test("bash: timeout kills the whole process group, including children holding the pipe", async () => {
  const { call, ws } = setup();
  const t0 = performance.now();
  const r = await call("bash", { command: "sleep 30 & echo $! > child.pid; wait; echo never", timeout_ms: 1500 });
  expect(performance.now() - t0).toBeLessThan(6000);
  expect(r.is_error).toBe(true);
  expect(r.content).toContain("TIMEOUT");
  await expectChildGone(ws);
});

test("bash: a background child holding stdout does not hang the call; cleanup kills it", async () => {
  const { call, rt, ws } = setup();
  try {
    const t0 = performance.now();
    const r = await call("bash", { command: "sleep 42 & echo $! > child.pid; echo started" });
    expect(performance.now() - t0).toBeLessThan(3000);
    expect(r.content).toContain("started");
    expect(r.content).toContain("background process");
    const pid = Number(readFileSync(join(ws, "child.pid"), "utf8"));
    expect(Number.isSafeInteger(pid) && pid > 1).toBe(true);
    expect(isRunning(pid)).toBe(true);
  } finally {
    rt.cleanup();
  }
  await expectChildGone(ws);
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
  expect(probeSandbox(spec)).toBeNull();
  const r = await call("bash", { command: `echo forged >> '${log.path}'; chmod 644 '${log.path}'; echo forged >> '${log.path}'; rm -f '${log.path}'; echo rc=$?` });
  expect(r.content).toMatch(/Read-only file system|Operation not permitted|Permission denied/);
  // The log records the command text itself, so check that no raw "forged" line got in.
  expect(readFileSync(log.path, "utf8").split("\n")).not.toContain("forged");
  expect(ExecutionLog.verifyFile(log.path, { chainOnly: true }).ok).toBe(true);
  log.append({ event: "after" });
  expect(log.tamperCount).toBe(0);
  expect(existsSync(log.path)).toBe(true);
});

test.skipIf(!hasSandbox)("sandbox workspace mode: writes outside the workspace fail, inside succeed", async () => {
  const { call, ws, spec } = setup("workspace");
  expect(probeSandbox(spec)).toBeNull();
  const outsideDir = mkdtempSync(join(process.env.HOME!, ".tack-test-"));
  try {
    const outside = join(outsideDir, "outside.txt");
    const quoted = "'" + outside.replaceAll("'", "'\\''") + "'";
    const r = await call("bash", { command: `touch inside.txt && echo in-ok; touch ${quoted} && echo out-ok` });
    expect(r.content).toContain("in-ok");
    expect(r.content).not.toContain("out-ok");
    expect(existsSync(join(ws, "inside.txt"))).toBe(true);
    expect(existsSync(outside)).toBe(false);
    const e = await call("edit", { path: outside, new_text: "x" });
    expect(e.content).toContain("outside the workspace");
  } finally {
    rmSync(outsideDir, { recursive: true, force: true });
  }
});

test.skipIf(!hasSandbox || !hasLoopback)("sandbox --no-network blocks a reachable loopback server", async () => {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("ok") });
  try {
    const command = `exec 3<>/dev/tcp/127.0.0.1/${server.port}`;
    const allowed = await setup("log", true).call("bash", { command });
    expect(allowed.content).toStartWith("exit_code: 0");
    const blocked = await setup("log", false).call("bash", { command });
    expect(blocked.content).toMatch(/^exit_code: [1-9]\d*/);
    expect(blocked.content).toMatch(/not permitted|permission denied|unreachable|refused/i);
  } finally {
    server.stop(true);
  }
});

test.skipIf(!hasSandbox)("workspace policy protects install directories, Git metadata and private Tack state", async () => {
  const ws = tmpWorkspace();
  // Put the synthetic home *inside* the workspace so the explicit exceptions are exercised.
  const home = join(ws, "fixture-home");
  const config = join(home, ".config", "tack");
  const paths = [".local/bin", ".cargo", ".bun"].map(p => join(home, p, "fixture"));
  paths.push(join(ws, ".git", "hooks", "fixture"), join(ws, ".git", "config"));
  const credential = join(config, "chatgpt.json");
  for (const path of [...paths, credential]) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, "private-fixture");
  }
  const oldHome = process.env.HOME, oldConfig = process.env.TACK_CONFIG_DIR;
  try {
    process.env.HOME = home;
    process.env.TACK_CONFIG_DIR = config;
    const log = new ExecutionLog(join(ws, "run", "log"));
    const sandbox: SandboxSpec = { workspace: ws, logDir: log.dir, mode: "workspace", kind: detectSandboxKind(), network: false };
    const runtime = new ToolRuntime({ workspace: ws, sandbox, log, bashTimeoutMs: 5000, maxResultChars: 4096, maxCaptureBytes: 16384 });
    const call = (name: string, args: Record<string, unknown>) => runtime.execute({ id: "fixture", name, arguments: args });
    for (const path of paths) {
      expect((await call("edit", { path, new_text: "changed" })).is_error, path).toBe(true);
      expect((await call("bash", { command: `printf changed > '${path}'` })).content).toMatch(/^exit_code: [1-9]/);
      expect(readFileSync(path, "utf8")).toBe("private-fixture");
    }
    expect((await call("read", { path: credential })).is_error).toBe(true);
    expect((await call("bash", { command: `cat '${credential}'` })).content).toMatch(/^exit_code: [1-9]/);
    expect((await call("search", { path: home, pattern: "private-fixture", glob: "chatgpt.json" })).content).not.toContain("1:private-fixture");
  } finally {
    if (oldHome === undefined) delete process.env.HOME; else process.env.HOME = oldHome;
    if (oldConfig === undefined) delete process.env.TACK_CONFIG_DIR; else process.env.TACK_CONFIG_DIR = oldConfig;
  }
});

/** A workspace laid out like a real run: an earlier sealed run and the current one under .harness/runs. */
function setupRuns(mode: SandboxMode) {
  const ws = tmpWorkspace();
  const runs = join(ws, ".harness", "runs");
  const old = join(runs, "old-run");
  mkdirSync(join(old, "log"), { recursive: true });
  writeFileSync(join(old, "log", "execution.log.jsonl"), "{\"seq\":1}\n");
  writeFileSync(join(old, "transcript.md"), "old\n");
  const current = join(runs, "current-run");
  const log = new ExecutionLog(join(current, "log"));
  writeFileSync(join(current, "transcript.md"), "current\n");
  const spec: SandboxSpec = { mode, kind: mode === "none" ? null : detectSandboxKind(), workspace: ws, logDir: log.dir, network: mode === "none" };
  const rt = new ToolRuntime({ workspace: ws, log, sandbox: spec, bashTimeoutMs: 10_000, maxResultChars: 2000, maxCaptureBytes: 1 << 20 });
  let n = 0;
  const call = (name: string, args: Record<string, unknown>) => rt.execute({ id: `c${++n}`, name, arguments: args });
  return { ws, runs, old, current, call, spec };
}

test.skipIf(!hasSandbox)("sandbox: bash cannot write earlier runs, the sealed log or the current transcript; scratch and requests stay writable", async () => {
  // Arrange
  const { runs, old, current, call, spec } = setupRuns("workspace");
  expect(probeSandbox(spec)).toBeNull();
  const oldLog = join(old, "log", "execution.log.jsonl");
  const transcript = join(current, "transcript.md");

  // Act
  const r = await call("bash", { command: [
    `echo forged >> '${oldLog}' && echo log-written`,
    `echo forged >> '${join(old, "transcript.md")}' && echo transcript-written`,
    `touch '${join(runs, "fake-run")}' && echo run-created`,
    `rm -rf '${old}' && echo old-removed`,
    `echo forged >> '${transcript}' && echo current-transcript-written`,
    `cp /dev/null '${transcript}' && echo current-transcript-truncated`,
    `mv '${transcript}' '${transcript}.x' && echo current-transcript-moved`,
    `echo forged >> '${join(current, "log", "execution.log.jsonl")}' && echo current-log-written`,
    `touch '${join(current, "log", "new.jsonl")}' && echo current-log-created`,
    `echo ok > "$TMPDIR/scratch" && echo scratch-ok`,
    `echo r1 >> "$TACK_CUT_QUEUE" && echo request-ok`,
  ].join("; ") });
  const e = await call("edit", { path: join(old, "transcript.md"), new_text: "x" });

  // Assert
  expect(r.content).toContain("scratch-ok");
  expect(r.content).toContain("request-ok");
  for (const forbidden of ["log-written", "transcript-written", "run-created", "old-removed", "current-transcript-written",
    "current-transcript-truncated", "current-transcript-moved", "current-log-written", "current-log-created"]) expect(r.content).not.toContain(forbidden);
  expect(readFileSync(oldLog, "utf8")).toBe("{\"seq\":1}\n");
  expect(readFileSync(transcript, "utf8")).toBe("current\n");
  expect(existsSync(join(runs, "fake-run"))).toBe(false);
  expect(e.is_error).toBe(true);
  expect(e.content).toContain("earlier run");
});

for (const mode of ["none", "workspace"] as const) {
  test.skipIf(mode === "workspace" && !hasSandbox)(`file tools cannot write the transcript or the sealed log, even without the OS sandbox (${mode})`, async () => {
    const { old, current, call } = setupRuns(mode);
    const oldEdit = await call("edit", { path: join(old, "log", "execution.log.jsonl"), new_text: "x" });
    expect(oldEdit.is_error).toBe(true);
    expect(oldEdit.content).toContain("earlier run");
    const t = await call("edit", { path: join(current, "transcript.md"), new_text: "x" });
    expect(t.is_error).toBe(true);
    expect(t.content).toContain("written only by Tack");
    const l = await call("edit", { path: join(current, "log", "execution.log.jsonl"), new_text: "x" });
    expect(l.is_error).toBe(true);
    expect(l.content).toContain("read-only execution log");
    expect(readFileSync(join(current, "transcript.md"), "utf8")).toBe("current\n");
    const ok = await call("edit", { path: join(current, "tmp", "notes.md"), new_text: "x" });
    expect(ok.is_error).toBe(false);
  });
}

test("bwrap policy mounts earlier runs and the current run read-only, then scratch and requests writable, then the log read-only", () => {
  const { spec, ...paths } = setupRuns("workspace");
  const runs = realpathSync(paths.runs), current = realpathSync(paths.current);
  const argv = wrapCommand({ ...spec, kind: "bwrap" }, ["true"]);
  const mount = (flag: string, path: string) => argv.findIndex((a, i) => a === flag && argv[i + 1] === path && argv[i + 2] === path);
  const runsRo = mount("--ro-bind", runs), currentRo = mount("--ro-bind", current);
  const scratchRw = mount("--bind", join(current, "tmp")), requestsRw = mount("--bind", join(current, "requests"));
  const logRo = mount("--ro-bind", join(current, "log"));
  expect(runsRo).toBeGreaterThan(-1);
  expect(currentRo).toBeGreaterThan(runsRo);
  expect(mount("--bind", current)).toBe(-1);
  expect(scratchRw).toBeGreaterThan(currentRo);
  expect(requestsRw).toBeGreaterThan(currentRo);
  expect(logRo).toBeGreaterThan(Math.max(scratchRw, requestsRw));
});

const entriesOf = (log: ExecutionLog) => readFileSync(log.path, "utf8").trim().split("\n").map(l => JSON.parse(l));

test("bash_outside_sandbox is offered only while the sandbox is on", () => {
  expect(setup("none").rt.definitions.map(d => d.name)).not.toContain("bash_outside_sandbox");
  expect(setup("workspace").rt.definitions.map(d => d.name)).toContain("bash_outside_sandbox");
});

test("a denied request runs nothing, and the log records the request and who denied it", async () => {
  // Arrange
  const asked: EscapeRequest[] = [];
  const { call, ws, log } = setup("workspace", false, async (r) => { asked.push(r); return { approved: false, by: "user" }; });

  // Act
  const r = await call("bash_outside_sandbox", { command: "touch marker", reason: "need it" });

  // Assert
  expect(asked).toEqual([{ command: "touch marker", reason: "need it", cwd: realpathSync(ws) }]);
  expect(existsSync(join(ws, "marker"))).toBe(false);
  expect(r.is_error).toBe(true);
  expect(r.content).toContain("denied");
  expect(r.content).toContain("sandbox stays on");
  const escape = entriesOf(log).find(e => e.event === "sandbox_escape");
  expect(escape).toMatchObject({ command: "touch marker", reason: "need it", decision: "denied", decided_by: "user" });
});

test("with nobody to ask, the answer is no", async () => {
  const { call, ws, log } = setup("workspace", false);
  const r = await call("bash_outside_sandbox", { command: "touch marker", reason: "need it" });
  expect(existsSync(join(ws, "marker"))).toBe(false);
  expect(r.content).toContain("--approve-unsandboxed");
  expect(entriesOf(log).find(e => e.event === "sandbox_escape")).toMatchObject({ decision: "denied", decided_by: "unattended" });
});

test("a request without a reason is refused before anyone is asked", async () => {
  let asked = 0;
  const { call } = setup("workspace", false, async () => { asked++; return { approved: true, by: "user" }; });
  const r = await call("bash_outside_sandbox", { command: "true", reason: "  " });
  expect(r.is_error).toBe(true);
  expect(r.content).toContain("reason");
  expect(asked).toBe(0);
});

test.skipIf(!hasSandbox)("an approved command really runs outside the sandbox, logged before it runs", async () => {
  // Arrange
  const { call, log } = setup("workspace", false, async () => ({ approved: true, by: "user" }));
  const outsideDir = mkdtempSync(join(process.env.HOME!, ".tack-test-"));
  const outside = join(outsideDir, "outside.txt");
  try {
    // The same write is blocked inside the sandbox.
    const blocked = await call("bash", { command: `touch '${outside}' && echo wrote` });
    expect(blocked.content).not.toContain("wrote");

    // Act
    const r = await call("bash_outside_sandbox", { command: `touch '${outside}' && echo wrote`, reason: "write the shared config" });

    // Assert
    expect(r.content).toContain("wrote");
    expect(existsSync(outside)).toBe(true);
    const entries = entriesOf(log);
    const escape = entries.find(e => e.event === "sandbox_escape")!;
    const exec = entries.find(e => e.event === "tool_exec" && e.name === "bash_outside_sandbox")!;
    expect(escape).toMatchObject({ decision: "approved", decided_by: "user", reason: "write the shared config" });
    expect(escape.seq).toBeLessThan(exec.seq);
    expect(exec.sandbox).toBe("none");
  } finally {
    rmSync(outsideDir, { recursive: true, force: true });
  }
});

test.skipIf(!hasSandbox)("the person can switch the sandbox off and back on; the tool list never changes", async () => {
  // Arrange
  const { call, rt } = setup("workspace", false);
  const tools = rt.definitions.map(d => d.name);
  const outsideDir = mkdtempSync(join(process.env.HOME!, ".tack-test-"));
  const outside = join(outsideDir, "outside.txt");
  const write = () => call("bash", { command: `touch '${outside}' && echo wrote` });
  try {
    // Act + Assert
    expect((await write()).content).not.toContain("wrote");
    expect(rt.setSandbox(false)).toBe(true);
    expect(rt.setSandbox(false)).toBe(false);
    expect(rt.sandboxOn).toBe(false);
    expect((await write()).content).toContain("wrote");
    expect((await call("bash_outside_sandbox", { command: "true", reason: "x" })).content).toContain("sandbox is off");
    rmSync(outside);
    expect(rt.setSandbox(true)).toBe(true);
    expect((await write()).content).not.toContain("wrote");
    expect(rt.definitions.map(d => d.name)).toEqual(tools);
  } finally {
    rmSync(outsideDir, { recursive: true, force: true });
  }
});

test("a run started without a sandbox cannot switch one on", () => {
  const { rt } = setup("none");
  expect(rt.sandboxOn).toBe(false);
  expect(() => rt.setSandbox(true)).toThrow(/started without a sandbox/);
});

test("--no-shell leaves read, edit and cut; bash and search are refused", async () => {
  // Arrange
  const ws = tmpWorkspace();
  const make = (cutEnabled: boolean) => {
    const log = new ExecutionLog(join(ws, ".harness", "runs", cutEnabled ? "r1" : "r2", "log"));
    const spec: SandboxSpec = { mode: "none", kind: null, workspace: ws, logDir: log.dir, network: true };
    return new ToolRuntime({ workspace: ws, log, sandbox: spec, bashTimeoutMs: 10_000, maxResultChars: 2000, maxCaptureBytes: 1 << 20, shell: false, cutEnabled });
  };

  // Act
  const rt = make(true);
  const bash = await rt.execute({ id: "b", name: "bash", arguments: { command: "echo hi" } });
  const search = await rt.execute({ id: "s", name: "search", arguments: { pattern: "x" } });

  // Assert
  expect(rt.definitions.map(d => d.name)).toEqual(["read", "edit", "cut"]);
  expect(make(false).definitions.map(d => d.name)).toEqual(["read", "edit"]);
  expect(bash.is_error).toBe(true);
  expect(bash.content).toContain('Unknown tool "bash"');
  expect(search.content).toContain('Unknown tool "search"');
});

test("the cut tool lists and cuts blocks of the run's transcript", async () => {
  // Arrange: a run directory with a transcript holding one large result.
  const ws = tmpWorkspace();
  const run = join(ws, ".harness", "runs", "r1");
  const log = new ExecutionLog(join(run, "log"));
  const spec: SandboxSpec = { mode: "none", kind: null, workspace: ws, logDir: log.dir, network: true };
  const rt = new ToolRuntime({ workspace: ws, log, sandbox: spec, bashTimeoutMs: 10_000, maxResultChars: 50_000, maxCaptureBytes: 1 << 20, shell: false });
  writeFileSync(join(ws, "big.txt"), Array.from({ length: 300 }, (_, i) => `line ${i} ${"x".repeat(30)}`).join("\n") + "\n");
  const read = await rt.execute({ id: "t1", name: "read", arguments: { path: "big.txt" } });
  const transcript = new Transcript(join(run, "transcript.md"), "the task", ws);
  transcript.appendAssistant("", [{ id: "t1", name: "read", arguments: { path: "big.txt" } }]);
  transcript.appendResults([read], "meter");
  const before = readFileSync(transcript.path, "utf8").length;

  // Act
  const listed = await rt.execute({ id: "l", name: "cut", arguments: { list: true } });
  const cut = await rt.execute({ id: "c", name: "cut", arguments: { blocks: [`r${read.log_seq}`] } });

  // Assert
  expect(listed.content).toContain(`r${read.log_seq}`);
  // The model cannot use the host-side cut tool to select another file.
  const other = new Transcript(join(tmpWorkspace(), "other.md"), "synthetic", ws);
  const redirected = await rt.execute({ id: "x", name: "cut", arguments: { blocks: ["--transcript", other.path, "--list"] } });
  expect(redirected.content).toContain("Unknown block ID");
  expect(cut.content).toContain("requested 1 cut(s)");
  expect(applyCuts(transcript.path, queuedCuts(cutQueuePath(log.dir), transcript.path).map(c => c.id))).toEqual([`r${read.log_seq}`]);
  expect(readFileSync(transcript.path, "utf8").length).toBeLessThan(before - 8000);
  expect(readFileSync(transcript.path, "utf8")).toContain(`log seq=${read.log_seq}`);
});

/** Plants credential files in the (temporary) home, as a person's real ~/.ssh and ~/.aws would be. */
function plantCredentials() {
  const home = process.env.HOME!;
  mkdirSync(join(home, ".ssh"), { recursive: true });
  mkdirSync(join(home, ".aws"), { recursive: true });
  writeFileSync(join(home, ".ssh", "id_ed25519"), "SSH-PRIVATE-KEY-PLANTED");
  writeFileSync(join(home, ".aws", "credentials"), "AWS-CREDENTIALS-PLANTED");
  writeFileSync(join(home, ".netrc"), "NETRC-PLANTED");
  return home;
}

test.skipIf(!hasSandbox)("sandbox: unrelated home files are private even when they do not look like credentials", async () => {
  const home = plantCredentials();
  writeFileSync(join(home, "ordinary.txt"), "ORDINARY-READABLE");
  const files = [".ssh/id_ed25519", ".aws/credentials", ".netrc", "ordinary.txt"];
  for (const name of [".claude/projects/fixture", ".codex/sessions", "Documents"]) {
    mkdirSync(join(home, name), { recursive: true });
    writeFileSync(join(home, name, "example"), "PLANTED");
    files.push(`${name}/example`);
  }
  for (const mode of ["workspace", "log"] as const) {
    const { call } = setup(mode, false);
    const paths = files.map(file => JSON.stringify(join(home, file))).join(" ");
    const r = await call("bash", { command: `cat ${paths} 2>&1; echo checked` });
    expect(r.content).toContain("checked");
    expect(r.content).not.toContain("PLANTED");
    expect(r.content).not.toContain("ORDINARY-READABLE");
  }
});

test("file tools refuse credential files, even with --sandbox none", async () => {
  const home = plantCredentials();
  const { call } = setup("none");
  for (const path of [join(home, ".ssh", "id_ed25519"), join(home, ".aws", "credentials"), join(home, ".netrc")]) {
    const r = await call("read", { path });
    expect(r.is_error).toBe(true);
    expect(r.content).not.toContain("PLANTED");
  }
});

test.skipIf(!hasSandbox)("sandbox: package caches go to the run's scratch folder, where they can be written", async () => {
  const { call, spec } = setup("workspace", false);
  const r = await call("bash", { command: 'mkdir -p "$npm_config_cache" "$PIP_CACHE_DIR" && touch "$npm_config_cache/x" && echo "cache=$npm_config_cache"' });
  expect(r.content).toContain(`cache=${join(dirname(spec.logDir), "tmp", "cache", "npm")}`);
  expect(r.content).toContain("exit_code: 0");
});
