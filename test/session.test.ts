import { afterAll, expect, test } from "bun:test";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cutAtTurn, parseBranchPoint, resolveRun } from "../src/session.ts";
import { anthropicServer } from "./mock-apis.ts";
import { fixtureSandbox } from "./host.ts";
import { readLog, runCli, tmpWorkspace, outcomeOf } from "./helpers.ts";

const stops: Array<() => void> = [];
afterAll(() => stops.forEach((s) => s()));
const ENV = { ANTHROPIC_API_KEY: "test-key" };

const BODY = [
  "=== TOOL_CALL [id=a; name=bash] ===", '{"command":"ls"}', "",
  "=== TOOL_CALL [id=b; name=bash] ===", '{"command":"pwd"}', "",
  "=== TOOL_RESULT [id=a; name=bash; seq=3] ===", "x", "",
  "=== TOOL_RESULT [id=b; name=bash; seq=4] ===", "y", "",
  "=== METER ===", "turn 1", "",
  "=== ASSISTANT ===", "next", "",
  "=== TOOL_CALL [id=c; name=bash] ===", '{"command":"date"}', "",
  "=== TOOL_RESULT [id=c; name=bash; seq=7] ===", "z", "", "",
].join("\n");

test("a branch keeps the whole turn of the named call, so no call is left without its result", () => {
  const kept = cutAtTurn(BODY, 3);
  expect(kept).toContain("seq=4");
  expect(kept).toContain("=== METER ===");
  expect(kept).not.toContain("=== ASSISTANT ===");
  expect(cutAtTurn(BODY, 7)).toBe(BODY);
  expect(() => cutAtTurn(BODY, 5)).toThrow("No tool result r5");
});

test("branch points are c12, r12 or 12", () => {
  expect(parseBranchPoint("c12")).toBe(12);
  expect(parseBranchPoint("r12")).toBe(12);
  expect(parseBranchPoint("12")).toBe(12);
  for (const bad of ["x1", "c0", "", "c1 2"]) expect(() => parseBranchPoint(bad)).toThrow("--at must be");
});

test("runs are found by last, a prefix, the end of an ID or a path inside the workspace", () => {
  const ws = tmpWorkspace();
  const runs = join(ws, ".harness", "runs");
  for (const id of ["2026-01-01T00-00-00-000Z-aaaa1111", "2026-01-02T00-00-00-000Z-bbbb2222"]) {
    mkdirSync(join(runs, id, "log"), { recursive: true });
    writeFileSync(join(runs, id, "log", "execution.log.jsonl"), "");
  }
  expect(resolveRun(ws, "last")).toEndWith("bbbb2222");
  expect(resolveRun(ws, "aaaa1111")).toEndWith("aaaa1111");
  expect(resolveRun(ws, "2026-01-02")).toEndWith("bbbb2222");
  expect(resolveRun(ws, join(runs, "2026-01-01T00-00-00-000Z-aaaa1111"))).toEndWith("aaaa1111");
  expect(() => resolveRun(ws, "2026")).toThrow("matches 2 runs");
  expect(() => resolveRun(ws, "/tmp")).toThrow("is not a run folder");
  expect(() => resolveRun(tmpWorkspace(), "last")).toThrow("No runs");
});

/** A model that runs one command per entry, then answers "done". Records each request body. */
function scripted(commands: string[]) {
  const api = anthropicServer((turn) =>
    turn <= commands.length
      ? { stop_reason: "tool_use", content: [{ type: "tool_use", id: `t${turn}`, name: "bash", input: { command: commands[turn - 1] } }] }
      : { stop_reason: "end_turn", content: [{ type: "text", text: "done" }] });
  stops.push(api.stop);
  return api;
}

const lastUserText = (body: Record<string, any>) => {
  const content = body.messages.at(-1).content;
  return content.filter((c: Record<string, string>) => c.type === "text").map((c: Record<string, string>) => c.text).join("\n");
};

test("resume continues a run in a new run, records its parent and never changes the parent", async () => {
  // Arrange: a finished parent run
  const ws = tmpWorkspace("tack-resume-");
  const first = scripted(["echo parent-step"]);
  const parent = outcomeOf(await runCli([...fixtureSandbox, "--provider", "claude-api", "--json", "-w", ws, "original task"], { ...ENV, ANTHROPIC_BASE_URL: first.url }, ws));
  const parentBytes = readFileSync(parent.log, "utf8");

  // Act
  const second = scripted([]);
  const r = await runCli([...fixtureSandbox, "--provider", "claude-api", "--json", "--resume", "last", "-w", ws, "follow-up question"], { ...ENV, ANTHROPIC_BASE_URL: second.url }, ws);

  // Assert
  expect(r.code).toBe(0);
  const child = outcomeOf(r);
  const sent = JSON.stringify(second.rec.bodies[0]!.messages);
  expect(sent).toContain("original task");
  expect(sent).toContain("parent-step");
  expect(lastUserText(second.rec.bodies[0]!)).toContain("follow-up question");
  const start = readLog(child.log)[0]!;
  expect(start).toMatchObject({ task: "original task", message: "follow-up question", parent: { run_id: parent.run_id, at: null } });
  expect(start.parent.log_hash).toBe(readLog(parent.log).at(-1)!.hash);
  expect(readFileSync(parent.log, "utf8")).toBe(parentBytes);

  const verify = await runCli(["verify", child.log], {}, ws);
  expect(verify.code).toBe(0);
  expect(verify.stdout).toContain(`parent ${parent.run_id}: OK`);

  const runs = await runCli(["runs", "-w", ws], {}, ws);
  expect(runs.stdout).toContain(parent.run_id.slice(-16));
  expect(runs.stdout).toContain("follow-up question");
}, 60_000);

test("a branch copies the transcript only up to the named turn", async () => {
  const ws = tmpWorkspace("tack-branch-");
  const first = scripted(["echo turn-one", "echo turn-two"]);
  const parent = outcomeOf(await runCli([...fixtureSandbox, "--provider", "claude-api", "--json", "-w", ws, "two steps"], { ...ENV, ANTHROPIC_BASE_URL: first.url }, ws));
  const seqs = readLog(parent.log).filter((e) => e.event === "tool_exec").map((e) => e.seq as number);

  const second = scripted([]);
  const r = await runCli([...fixtureSandbox, "--provider", "claude-api", "--json", "--branch", parent.run_id.slice(-8), "--at", `c${seqs[0]}`, "-w", ws, "try another way"],
    { ...ENV, ANTHROPIC_BASE_URL: second.url }, ws);

  expect(r.code).toBe(0);
  const sent = JSON.stringify(second.rec.bodies[0]!.messages);
  expect(sent).toContain("turn-one");
  expect(sent).not.toContain("turn-two");
  expect(second.rec.errors).toEqual([]);
  expect(readLog(outcomeOf(r).log)[0]!.parent.at).toBe(seqs[0]);
}, 60_000);

test("a changed parent log is caught: resume refuses it and verify fails through the child", async () => {
  const ws = tmpWorkspace("tack-tamper-");
  const first = scripted(["echo honest"]);
  const parent = outcomeOf(await runCli([...fixtureSandbox, "--provider", "claude-api", "--json", "-w", ws, "task"], { ...ENV, ANTHROPIC_BASE_URL: first.url }, ws));
  const second = scripted([]);
  const child = outcomeOf(await runCli([...fixtureSandbox, "--provider", "claude-api", "--json", "--resume", "last", "-w", ws, "more"], { ...ENV, ANTHROPIC_BASE_URL: second.url }, ws));

  chmodSync(parent.log, 0o644);
  writeFileSync(parent.log, readFileSync(parent.log, "utf8").replace("honest", "edited"));

  const verify = await runCli(["verify", child.log], {}, ws);
  expect(verify.code).toBe(1);
  expect(verify.stdout).toMatch(new RegExp(`parent ${parent.run_id}: FAIL`));

  const third = scripted([]);
  const refused = await runCli([...fixtureSandbox, "--provider", "claude-api", "--resume", parent.run_id, "-w", ws, "again"], { ...ENV, ANTHROPIC_BASE_URL: third.url }, ws);
  expect(refused.code).toBe(1);
  expect(refused.stderr).toContain("its log does not verify");
  expect(third.rec.bodies).toHaveLength(0);
}, 60_000);

test("flag mistakes are clear errors", async () => {
  const ws = tmpWorkspace();
  for (const [args, msg] of [
    [["--resume", "last", "--branch", "last", "--at", "1", "x"], "not both"],
    [["--branch", "last", "x"], "--branch needs --at"],
    [["--at", "3", "x"], "--at goes with --branch"],
    [["--resume", "last", "x"], "No runs"],
  ] as const) {
    const r = await runCli([...args, "-w", ws], ENV, ws);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain(msg);
  }
}, 60_000);
