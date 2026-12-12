import { expect, test } from "bun:test";
import { join } from "node:path";
import { existsSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { acceptance, checkFeedback, runCheck, statusFor } from "../src/check.ts";
import { CLI, ROOT, readLog, tmpWorkspace } from "./helpers.ts";
import { hasSandbox } from "./host.ts";

test("check criteria stay pinned across edits, deletions and links", async () => {
  const ws = tmpWorkspace(), file = join(ws, "suite.ts");
  writeFileSync(file, "original");
  const plan = acceptance(ws, "bun test suite.ts", ["suite.ts"])!;
  expect(() => acceptance(ws, " ")).toThrow();
  expect(() => acceptance(ws, undefined, ["suite.ts"])).toThrow();
  expect(() => acceptance(ws, "true", ["../outside"])).toThrow();
  let calls = 0;
  const execute = async () => {
    calls++;
    writeFileSync(file, "changed");
    return { exitCode: 0, timedOut: false, signal: null, detachedOutput: false,
      stdout: "", stderr: "", stdoutBytes: 0, stderrBytes: 0, durationMs: 1 };
  };
  expect((await runCheck(ws, plan, 100, undefined, execute)).passed).toBe(false);
  expect((await runCheck(ws, plan, 100, undefined, execute)).passed).toBe(false);
  rmSync(file);
  expect((await runCheck(ws, plan, 100, undefined, execute)).passed).toBe(false);
  writeFileSync(join(ws, "other"), "original");
  symlinkSync("other", file);
  expect((await runCheck(ws, plan, 100, undefined, execute)).passed).toBe(false);
  expect(calls).toBe(1);
});

test("timeouts, detached output, signals and nonzero exits all fail, diagnostics are scrubbed and bounded", async () => {
  const ws = tmpWorkspace(), plan = acceptance(ws, "run")!;
  const secret = "sk-ant-" + "A".repeat(40);
  const ok = { exitCode: 0, timedOut: false, signal: null, detachedOutput: false,
    stdout: "x".repeat(10000), stderr: secret, stdoutBytes: 10000, stderrBytes: secret.length, durationMs: 1 };
  for (const fault of [{ timedOut: true }, { detachedOutput: true }, { signal: "SIGKILL" }, { exitCode: 1 }]) {
    const result = await runCheck(ws, plan, 100, undefined, async () => ({ ...ok, ...fault }));
    expect(result.passed).toBe(false);
    expect(result.output).not.toContain(secret);
    expect(checkFeedback(result, 100).length).toBeLessThan(300);
  }
  expect(statusFor("completed")).toBe("unverified");
  expect(statusFor("refusal")).toBe("blocked");
});

// A process-local stub supplies only scripted model replies and check results. No tool
// or checker subprocess is run in these loop tests. The native test below uses the real runner.
const home = tmpWorkspace(), preload = join(home, "provider.mjs");
writeFileSync(preload, `
import { mock } from "bun:test";
const script = JSON.parse(process.env.SCRIPT);
if (script.checks) {
  const sandbox = ${JSON.stringify(join(ROOT, "src/sandbox.ts"))};
  const check = ${JSON.stringify(join(ROOT, "src/check.ts"))};
  const realSandbox = { ...await import(sandbox) };
  const realCheck = { ...await import(check) };
  mock.module(sandbox, () => ({...realSandbox, probeSandbox: () => null }));
  mock.module(check, () => ({...realCheck, runCheck: async (_, plan) => {
    if (plan.command !== "pinned") throw Error("changed plan");
    const code = script.checks.shift();
    if (code === undefined) throw Error("unexpected check");
    return { passed: code === 0, exit_code: code, output: "missing parser case", duration_ms: 5 };
  }}));
}
globalThis.fetch = async (_, init) => {
  const text = script.answers.shift();
  if (!text || (text === "repaired" && !init.body.includes("missing parser case"))) throw Error("unexpected request");
  return Response.json({ content: [{type: "text", text}], stop_reason: "end_turn", usage: {input_tokens: 1000} });
};
`);

function cli(ws: string, args: string[], answers: string[], checks?: number[], crash = "") {
  const p = Bun.spawnSync([process.execPath, "--preload", preload, CLI, "--json", "--no-shell",
    "--no-mcp", "--no-skills", "--no-extensions", "--price", "2,10", ...args], {
    cwd: ws, env: { HOME: home, PATH: process.env.PATH, TACK_CONFIG_DIR: join(home, "config"),
      ANTHROPIC_API_KEY: "mock", ANTHROPIC_BASE_URL: "https://example.invalid",
      SCRIPT: JSON.stringify({ checks, answers }), TACK_CRASH_AT: crash }, stdout: "pipe", stderr: "pipe",
  });
  if (crash) {
    expect(p.signalCode).toBe("SIGKILL");
    return;
  }
  return JSON.parse(p.stdout.toString());
}

const task = ["--check", "pinned", "fix"];
test("a premature answer is withheld, failure reaches the model, only the verified answer escapes", () => {
  const r = cli(tmpWorkspace(), task, ["premature", "repaired"], [1, 0]);
  expect(r).toMatchObject({ reason: "verified", status: "verified", turns: 2, exit_code: 0, result: "repaired" });
  const events = readLog(r.log);
  expect(events.filter(e => e.event === "check").map(e => e.exit_code)).toEqual([1, 0]);
  expect(events.at(-1)).toMatchObject({ status: "verified", check: { passed: true } });
});

test("a failed check at a limit never passes or spends another turn", () => {
  const r = cli(tmpWorkspace(), ["--max-turns", "1", ...task], ["done"], [1]);
  expect(r).toMatchObject({ reason: "check_failed", status: "failed", exit_code: 1, result: null });
  const capped = cli(tmpWorkspace(), ["--max-cost", "0.001", ...task], ["done"], [1]);
  expect(capped).toMatchObject({ reason: "max_cost", status: "budget_exhausted", exit_code: 2, turns: 1 });
});

test("recovery rechecks an interrupted verdict and preserves a committed verdict during sealing", () => {
  const ws = tmpWorkspace();
  cli(ws, ["--max-turns", "1", ...task], ["done"], [0], "check.after-result");
  expect(cli(ws, ["recover", "last", "--check", "true"], [], [])).toMatchObject({ exit_code: 1 });
  expect(cli(ws, ["recover", "last"], [], [1])).toMatchObject({ reason: "check_failed", exit_code: 1 });
  cli(ws, task, ["done"], [0], "finish.before-run-end");
  const r = cli(ws, ["recover", "last"], [], []);
  expect(r).toMatchObject({ status: "verified", result: "done", exit_code: 0 });
  expect(readLog(r.log).filter(e => e.event === "check")).toHaveLength(1);
});

test("a check never falls back to an unsandboxed command", () => {
  const ws = tmpWorkspace();
  const command = ["--check", "touch marker", "test"];
  expect(cli(ws, ["--sandbox", "none", "--network", ...command], [])).toMatchObject({ exit_code: 1 });
  if (!hasSandbox) expect(cli(ws, command, ["done"]).exit_code).toBe(1);
  expect(existsSync(join(ws, "marker"))).toBe(false);
});

test.skipIf(!hasSandbox)("real checker sees the workspace read-only, scratch writable and no inherited credentials", () => {
  const ws = tmpWorkspace(), shared = tmpWorkspace(), other = tmpWorkspace();
  writeFileSync(join(ws, "input"), "ok");
  for (const dir of [shared, other]) writeFileSync(join(dir, "data"), "ok");
  const command = `test "$(cat input)" = ok && test -z "$ANTHROPIC_API_KEY" && ! touch changed && touch "$TMPDIR/ok" &&
    cat "${shared}/data" && ! touch "${shared}/new" && ! cat "${other}/data"`;
  const r = cli(ws, ["--allow-read", shared, "--max-turns", "1", "--check", command, "--check-file", "input", "Check the workspace."], ["done"]);
  expect(r).toMatchObject({ reason: "verified", status: "verified", exit_code: 0 });
  expect(readLog(r.log)).toContainEqual(expect.objectContaining({ event: "check", passed: true, exit_code: 0 }));
  expect(existsSync(join(ws, "changed"))).toBe(false);
  expect(readFileSync(join(ws, "input"), "utf8")).toBe("ok");
}, 30_000);
