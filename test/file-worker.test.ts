import { afterAll, expect, test } from "bun:test";
import { mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FileTools } from "../src/file-tools.ts";
import { ExecutionLog } from "../src/log.ts";
import { CLI, outcomeOf, readLog, runCli, TEST_CONFIG, tmpWorkspace } from "./helpers.ts";
import { fixtureSandbox, hasSandbox } from "./host.ts";
import { anthropicServer } from "./mock-apis.ts";

const stops: Array<() => void> = [];
const dirs: string[] = [];
afterAll(() => {
  for (const s of stops) s();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function tempWs(prefix = "tack-fw-"): string {
  const ws = tmpWorkspace(prefix);
  dirs.push(ws);
  return ws;
}

test("__file-worker handles concurrent read/search, tool errors, and serialized edits over NDJSON", async () => {
  const ws = tempWs();
  writeFileSync(join(ws, "a.txt"), "alpha\nbeta\n");
  writeFileSync(join(ws, "b.txt"), "needle here\n");
  const proc = Bun.spawn([process.execPath, CLI, "__file-worker", "20000"], {
    cwd: ws,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });

  const requests = [
    { id: 1, name: "read", arguments: { path: "a.txt" } },
    { id: 2, name: "search", arguments: { pattern: "needle" } },
    { id: 3, name: "read", arguments: { path: "missing.txt" } },
    { id: 4, name: "edit", arguments: { path: "c.txt", new_text: "first\n" } },
    { id: 5, name: "edit", arguments: { path: "c.txt", old_text: "first", new_text: "second" } },
  ];
  for (const r of requests) proc.stdin.write(JSON.stringify(r) + "\n");
  proc.stdin.flush();
  proc.stdin.end();

  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  expect(code).toBe(0);
  expect(stderr).toBe("");

  const replies = new Map<number, { id: number; ok: boolean; output?: string; error?: string }>();
  for (const line of stdout.trim().split("\n")) {
    const parsed = JSON.parse(line) as { id: number; ok: boolean; output?: string; error?: string };
    replies.set(parsed.id, parsed);
  }
  expect(replies.size).toBe(5);
  expect(replies.get(1)?.ok).toBe(true);
  expect(replies.get(1)?.output).toContain("1| alpha\n2| beta");
  expect(replies.get(2)?.ok).toBe(true);
  expect(replies.get(2)?.output).toContain("b.txt:1:needle here");
  expect(replies.get(3)?.ok).toBe(false);
  expect(replies.get(3)?.error).toContain("Not found");
  expect(replies.get(4)?.ok).toBe(true);
  expect(replies.get(5)?.ok).toBe(true);
  expect(readFileSync(join(ws, "c.txt"), "utf8")).toBe("second\n");
});

test.skipIf(!hasSandbox)("ToolRuntime reuses sandboxed fileWorker across calls and stops it cleanly", async () => {
  const ws = tempWs();
  writeFileSync(join(ws, "one.txt"), "hello\n");
  writeFileSync(join(ws, "two.txt"), "world\n");
  const script = `
    import { expect } from "bun:test";
    import { join } from "node:path";
    import { ExecutionLog } from ${JSON.stringify(join(import.meta.dir, "../src/log.ts"))};
    import { detectSandboxKind } from ${JSON.stringify(join(import.meta.dir, "../src/sandbox.ts"))};
    import { ToolRuntime } from ${JSON.stringify(join(import.meta.dir, "../src/tools.ts"))};

    const ws = ${JSON.stringify(ws)};
    const log = new ExecutionLog(join(ws, ".harness", "runs", "r1", "log"));
    const rt = new ToolRuntime({
      workspace: ws,
      log,
      sandbox: { mode: "workspace", kind: detectSandboxKind(), workspace: ws, logDir: log.dir, network: false },
      bashTimeoutMs: 10_000,
      maxResultChars: 20_000,
      maxCaptureBytes: 1 << 20,
    });
    try {
      expect(rt.fileWorkerPid).toBeUndefined();
      const r1 = await rt.execute({ id: "c1", name: "read", arguments: { path: "one.txt" } });
      expect(r1.is_error).toBe(false);
      const pid = rt.fileWorkerPid;
      expect(typeof pid).toBe("number");

      const [r2, r3, missing, edited] = await Promise.all([
        rt.execute({ id: "c2", name: "read", arguments: { path: "two.txt" } }),
        rt.execute({ id: "c3", name: "search", arguments: { pattern: "world" } }),
        rt.execute({ id: "c4", name: "read", arguments: { path: "nope.txt" } }),
        rt.execute({ id: "c5", name: "edit", arguments: { path: "three.txt", new_text: "created\\n" } }),
      ]);
      expect(r2.content).toContain("world");
      expect(r3.content).toContain("two.txt:1:world");
      expect(missing.is_error).toBe(true);
      expect(edited.is_error).toBe(false);
      expect(rt.fileWorkerPid).toBe(pid);

      rt.setSandbox(false);
      expect(rt.fileWorkerPid).toBeUndefined();
      rt.setSandbox(true);
      const r4 = await rt.execute({ id: "c6", name: "read", arguments: { path: "three.txt" } });
      expect(r4.content).toContain("created");
      expect(typeof rt.fileWorkerPid).toBe("number");
      expect(rt.fileWorkerPid).not.toBe(pid);

      expect(rt.cleanup()).toBe(0);
      expect(rt.fileWorkerPid).toBeUndefined();
    } finally {
      rt.cleanup();
    }
  `;
  const proc = Bun.spawn([process.execPath, "-e", script], { cwd: ws, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  expect(stderr, stdout).toBe("");
  expect(code).toBe(0);
});

test("glob search prunes node_modules, .git, .harness, and dotfiles unless explicitly matched", async () => {
  const ws = tempWs();
  for (const rel of [
    "src/a.ts",
    ".harness/x.ts",
    ".git/y.ts",
    ".github/ci.yml",
    "node_modules/pkg/index.ts",
  ]) {
    const full = join(ws, rel);
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, "export const v = 1;\n");
  }
  const ft = new FileTools(ws, 20_000);

  const allTs = await ft.fileCall("search", { mode: "glob", pattern: "**/*.ts" });
  expect(allTs).toContain("1 files in ");
  expect(allTs).toContain("src/a.ts");
  expect(allTs).not.toContain("node_modules");
  expect(allTs).not.toContain(".harness");
  expect(allTs).not.toContain(".git");

  const nmTs = await ft.fileCall("search", { mode: "glob", pattern: "node_modules/**/*.ts" });
  expect(nmTs).toContain("node_modules/pkg/index.ts");

  const dotYml = await ft.fileCall("search", { mode: "glob", pattern: ".github/**/*.yml" });
  expect(dotYml).toContain(".github/ci.yml");
});

test("bwrap scan ignores node_modules and .harness runs while locking real nested repos", async () => {
  const ws = realpathSync(tempWs());
  const runs = join(ws, ".harness", "runs");
  const old = join(runs, "old-run");
  const current = join(runs, "current-run");
  mkdirSync(join(ws, "subrepo", ".git"), { recursive: true });
  mkdirSync(join(ws, "node_modules", "pkg", ".git"), { recursive: true });
  mkdirSync(join(old, ".git"), { recursive: true });
  const log = new ExecutionLog(join(current, "log"));
  writeFileSync(join(current, "transcript.md"), "current\n");
  const script = `
    import { expect } from "bun:test";
    import { join } from "node:path";
    import { wrapCommand } from ${JSON.stringify(join(import.meta.dir, "../src/sandbox.ts"))};

    const ws = ${JSON.stringify(ws)};
    const runs = ${JSON.stringify(runs)};
    const old = ${JSON.stringify(old)};
    const current = ${JSON.stringify(current)};
    const argv = wrapCommand({
      mode: "workspace",
      kind: "bwrap",
      workspace: ws,
      logDir: ${JSON.stringify(log.dir)},
      network: false,
    }, ["true"]);
    const mount = (flag: string, path: string) =>
      argv.findIndex((a, i) => a === flag && argv[i + 1] === path && argv[i + 2] === path);

    expect(mount("--ro-bind", join(ws, "subrepo", ".git"))).toBeGreaterThan(-1);
    expect(mount("--ro-bind", join(ws, "node_modules", "pkg", ".git"))).toBe(-1);
    expect(mount("--ro-bind", join(old, ".git"))).toBe(-1);

    const runsRo = mount("--ro-bind", runs);
    const currentRo = mount("--ro-bind", current);
    const scratchRw = mount("--bind", join(current, "tmp"));
    const requestsRw = mount("--bind", join(current, "requests"));
    const logRo = mount("--ro-bind", join(current, "log"));
    expect(runsRo).toBeGreaterThan(-1);
    expect(currentRo).toBeGreaterThan(runsRo);
    expect(scratchRw).toBeGreaterThan(currentRo);
    expect(requestsRw).toBeGreaterThan(currentRo);
    expect(logRo).toBeGreaterThan(Math.max(scratchRw, requestsRw));
  `;
  const proc = Bun.spawn([process.execPath, "-e", script], { cwd: ws, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  expect(stderr, stdout).toBe("");
  expect(code).toBe(0);
});

test("parallel pure batch in run() logs and appends transcript entries in exact call order", async () => {
  const ws = tempWs("tack-parallel-");
  writeFileSync(join(ws, "f1.txt"), "one\n");
  writeFileSync(join(ws, "f2.txt"), "two\n");
  writeFileSync(join(ws, "f3.txt"), "three\n");

  const api = anthropicServer((turn, body) => {
    const msgs = body.messages as Array<Record<string, any>>;
    if (turn === 1) {
      return {
        stop_reason: "tool_use",
        content: [
          { type: "tool_use", id: "p0", name: "read", input: { path: "f1.txt" } },
          { type: "tool_use", id: "p1", name: "read", input: { path: "f2.txt" } },
          { type: "tool_use", id: "p2", name: "search", input: { mode: "glob", pattern: "*.txt" } },
          { type: "tool_use", id: "p3", name: "read", input: { path: "f3.txt" } },
        ],
      };
    }
    const last = msgs[msgs.length - 1]!;
    const results = (last.content as Array<Record<string, any>>).filter((b) => b.type === "tool_result");
    if (results.map((r) => r.tool_use_id).join(",") !== "p0,p1,p2,p3") {
      throw new Error(`unexpected tool_result order: ${JSON.stringify(results)}`);
    }
    return {
      stop_reason: "end_turn",
      content: [{ type: "text", text: "Read all files." }],
    };
  });
  stops.push(api.stop);

  const res = await runCli([
    "--json",
    "--provider", "claude-api",
    "--model", "claude-sonnet-5-5",
    "-w", ws,
    "--no-mcp",
    "--no-extensions",
    "--no-project-instructions",
    "--no-skills",
    ...fixtureSandbox,
    "--", "Read files in parallel.",
  ], {
    ANTHROPIC_API_KEY: "test-key",
    ANTHROPIC_BASE_URL: api.url,
  }, ws);

  const out = outcomeOf(res);
  expect(res.code).toBe(0);
  expect(out.reason).toBe("completed");
  expect(out.status).toBe("unverified");
  expect(ExecutionLog.verifyFile(out.log, { store: join(TEST_CONFIG, "receipts") }).ok).toBe(true);

  const execs = readLog(out.log).filter((e) => e.event === "tool_exec");
  expect(execs.map((e) => [e.op, e.id, e.name])).toEqual([
    ["t1.c0", "p0", "read"],
    ["t1.c1", "p1", "read"],
    ["t1.c2", "p2", "search"],
    ["t1.c3", "p3", "read"],
  ]);
  const transcript = readFileSync(out.transcript, "utf8");
  const idx0 = transcript.indexOf("id=p0");
  const idx1 = transcript.indexOf("id=p1");
  const idx2 = transcript.indexOf("id=p2");
  const idx3 = transcript.indexOf("id=p3");
  expect(idx0).toBeGreaterThan(-1);
  expect(idx1).toBeGreaterThan(idx0);
  expect(idx2).toBeGreaterThan(idx1);
  expect(idx3).toBeGreaterThan(idx2);
});

test("lazy CLI dispatcher handles __file-tool, cut --help, and --version", async () => {
  const ws = tempWs();
  writeFileSync(join(ws, "hello.txt"), "hi there\n");

  const fileTool = Bun.spawn([process.execPath, CLI, "__file-tool"], {
    cwd: ws,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  fileTool.stdin.write(JSON.stringify({ name: "read", arguments: { path: "hello.txt" }, pageLimit: 20000 }));
  fileTool.stdin.end();
  expect(await new Response(fileTool.stdout).text()).toContain("1| hi there");
  expect(await fileTool.exited).toBe(0);

  const cutHelp = await runCli(["cut", "--help"], {}, ws);
  expect(cutHelp.code).toBe(0);
  expect(cutHelp.stdout).toContain("tack cut");

  const ver = await runCli(["--version"], {}, ws);
  expect(ver.code).toBe(0);
  expect(ver.stdout.trim()).toMatch(/^\d+\.\d+\.\d+/);
});
