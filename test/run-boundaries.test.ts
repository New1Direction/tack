/** Real CLI and journal, with fixed in-process provider replies. Requires neither TCP nor credentials. */
import { expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CLI, readLog, tmpWorkspace } from "./helpers.ts";
import { parseResponse } from "../src/providers/responses.ts";
import { applyChunk, finishResponse } from "../src/providers/chat-completions.ts";

const root = tmpWorkspace("tack-boundary-");
const mock = join(root, "mock.mjs");
writeFileSync(mock, `
const replies = JSON.parse(process.env.REPLIES);
globalThis.fetch = async () => {
  const reply = replies.shift();
  if (!reply) return new Response("unexpected request", { status: 400 });
  return Response.json({ usage: {input_tokens:1000}, ...reply });
};
`);

const tool = (name: string, input: object, id = "call") =>
  ({ stop_reason: "tool_use", content: [{ type: "tool_use", name, input, id }] });
const end = { stop_reason: "end_turn", content: [{ type: "text", text: "done" }] };
const recover = ["recover", "last", "--recover-unsandboxed"];

function cli(cwd: string, args: string[], replies: object[], crash = "", preload = mock) {
  const p = Bun.spawnSync([process.execPath, "--preload", preload, CLI, "--json", "--no-mcp", "--no-extensions",
    "--no-skills", "--sandbox", "none", "--network", "--price", "2,10", ...args], {
    cwd, stdin: "ignore", stdout: "pipe", stderr: "pipe",
    env: { PATH: process.env.PATH, HOME: root, TACK_CONFIG_DIR: join(root, "config"),
      ANTHROPIC_API_KEY: "test", ANTHROPIC_BASE_URL: "https://example.invalid",
      TACK_CRASH_AT: crash, REPLIES: JSON.stringify(replies) },
  });
  if (crash) expect(p.signalCode).toBe("SIGKILL");
  return { code: p.exitCode, err: p.stderr.toString(), outcome: () => JSON.parse(p.stdout.toString()) };
}

test("--json waits for a pending stdout write on both success and failure", () => {
  const delayed = join(root, "delayed.mjs");
  // Defer the pipe write by one event-loop turn without depending on the host's pipe capacity.
  writeFileSync(delayed, `
    import "./mock.mjs";
    const write = process.stdout.write.bind(process.stdout);
    process.stdout.write = (...args) => {
      setImmediate(() => write(...args));
      return false;
    };
  `);
  const ok = cli(tmpWorkspace(), ["answer"], [end], "", delayed);
  expect(ok.code).toBe(0);
  expect(ok.outcome()).toMatchObject({ reason: "completed", result: "done", exit_code: 0 });
  const bad = cli(tmpWorkspace(), ["--max-turns", "invalid", "answer"], [], "", delayed);
  expect(bad.code).toBe(1);
  expect(bad.outcome()).toMatchObject({ reason: "fatal", exit_code: 1 });
});

test("--json still prints the outcome when the stdout stream reports a write error", () => {
  const broken = join(root, "broken.mjs");
  writeFileSync(broken, `
    import "./mock.mjs";
    process.stdout.write = (chunk, done) => {
      setImmediate(() => done(Object.assign(new Error("resource temporarily unavailable"), { code: "EAGAIN" })));
      return false;
    };
  `);
  const ok = cli(tmpWorkspace(), ["answer"], [end], "", broken);
  expect(ok.outcome()).toMatchObject({ reason: "completed", result: "done", exit_code: 0 });
  expect(ok.code).toBe(0);
});

test("--json says why when nothing is left to read the outcome", () => {
  // A real pipe whose reader has gone: the run waits for the marker the reader leaves on its way out.
  const dir = tmpWorkspace(), gone = join(dir, "gone"), late = join(root, "late.mjs");
  writeFileSync(late, `
    import "./mock.mjs";
    import { existsSync } from "node:fs";
    const reply = globalThis.fetch;
    globalThis.fetch = async (...args) => {
      while (!existsSync(${JSON.stringify(gone)})) await Bun.sleep(5);
      await Bun.sleep(50);
      return reply(...args);
    };
  `);
  const p = Bun.spawnSync(["bash", "-c", `set -o pipefail; "$@" | { exec 0<&-; : > '${gone}'; }`, "bash",
    process.execPath, "--preload", late, CLI, "--json", "--no-mcp", "--no-extensions", "--no-skills",
    "--sandbox", "none", "--network", "--price", "2,10", "answer"], {
    cwd: dir, stdin: "ignore", stdout: "pipe", stderr: "pipe",
    env: { PATH: process.env.PATH, HOME: root, TACK_CONFIG_DIR: join(root, "config"),
      ANTHROPIC_API_KEY: "test", ANTHROPIC_BASE_URL: "https://example.invalid", REPLIES: JSON.stringify([end]) },
  });
  expect(p.stderr.toString()).toContain("could not write the result");
  expect(p.exitCode).toBe(1);
}, 20_000);

test("recovery with a different cwd always edits the workspace the journal named", () => {
  for (const flag of ["implicit", "relative", "absolute"]) {
    const base = tmpWorkspace(), a = join(base, "A"), b = join(base, "B");
    for (const dir of [a, b]) {
      mkdirSync(dir);
      writeFileSync(join(dir, "note"), "old");
    }
    const args = flag === "implicit" ? [] : ["-w", flag === "relative" ? "A" : a];
    cli(flag === "implicit" ? a : base, [...args, "edit"], [tool("edit", { path: "note", new_text: "new" })], "model.after-save");
    cpSync(join(a, ".harness"), join(b, ".harness"), { recursive: true });
    const refused = cli(b, recover, [end]);
    expect(refused.code).toBe(3);
    expect(refused.err).toContain("original workspace");
    const result = cli(b, [...recover, "-w", a], [end]);
    expect(result.code).toBe(0);
    expect(readFileSync(join(a, "note"), "utf8")).toBe("new");
    expect(readFileSync(join(b, "note"), "utf8")).toBe("old");
  }
}, 30_000);

test("a background process blocks recovery even with a saved shell result and explicit resolution", () => {
  const ws = tmpWorkspace();
  cli(ws, ["wait"], [tool("bash", { command: "(sleep 8 && echo late > done) >/dev/null 2>&1 &" })], "tool.after-done");
  const blocked = cli(ws, [...recover, "--resolve", "t1.c0=skip"], [end]);
  const cleaned = cli(ws, [...recover, "--kill-orphans"], [end]);
  expect(blocked.code).toBe(3);
  expect(blocked.err).toContain("still running");
  expect(cleaned.code).toBe(0);
  const event = readLog(cleaned.outcome().log).find(e => e.event === "recovery");
  expect(event?.orphans_killed).toEqual(["t1.c0"]);
  expect(event?.reused).toEqual(["t1.c0"]);
  expect(existsSync(join(ws, "done"))).toBe(false);
}, 30_000);

test("compaction cannot make an extra request past cost or turn limits", () => {
  for (const [flag, limit, reason] of [["--max-cost", "0.003", "max_cost"], ["--max-turns", "2", "max_turns"]] as const) {
    const ws = tmpWorkspace();
    writeFileSync(join(ws, "note"), "a".repeat(200));
    const r = cli(ws, [flag, limit, "--compact-at", "100", "inspect"],
      [tool("read", { path: "note" }), tool("read", { path: "note" }, "two"), end]);
    expect(r.code).toBe(2);
    expect(r.outcome()).toMatchObject({ reason, cost_usd: 0.004 });
    expect(readLog(r.outcome().log).some(e => e.event.startsWith("compaction"))).toBe(false);
  }
});

test("a refusal is terminal for unattended runs, even alongside a proposed edit", () => {
  const ws = tmpWorkspace();
  const answer = { stop_reason: "refusal", content: [{ type: "text", text: "Declined" },
    ...tool("edit", { path: "note", new_text: "unused" }).content] };
  const r = cli(ws, ["test refusal"], [answer]);
  expect(r.code).toBe(1);
  expect(r.outcome()).toMatchObject({ reason: "refusal", result: "Declined", exit_code: 1, turns: 1 });
  expect(readLog(r.outcome().log).at(-1)?.reason).toBe("refusal");
  expect(existsSync(join(ws, "note"))).toBe(false);
  cli(ws, ["test refusal"], [answer], "model.after-save");
  const replay = cli(ws, recover, []);
  expect(replay.code).toBe(1);
  expect(replay.outcome()).toMatchObject({ reason: "refusal", result: "Declined" });
  expect(existsSync(join(ws, "note"))).toBe(false);
});

test("a refused summary is billed but leaves the original context intact", () => {
  const ws = tmpWorkspace();
  writeFileSync(join(ws, "note"), "keep this content");
  const r = cli(ws, ["--compact-at", "100", "inspect"], [
    tool("read", { path: "note" }), tool("read", { path: "note" }, "two"),
    { stop_reason: "refusal", content: [{ type: "text", text: "Declined summary" }] }, end,
  ]);
  expect(r.outcome()).toMatchObject({ reason: "completed", result: "done", cost_usd: 0.008 });
  const events = readLog(r.outcome().log);
  expect(events.some(e => e.event === "compaction_failed")).toBe(true);
  const body = readFileSync(r.outcome().transcript, "utf8");
  expect(body.match(/keep this content/g)).toHaveLength(2);
  expect(body).not.toContain("Declined summary");
});

test("Responses and Chat Completions preserve explicit refusals despite a normal finish", () => {
  const output = [{ type: "message", content: [{ type: "refusal", refusal: "Declined" }] }];
  const expected = { stopReason: "refusal", text: "Declined" };
  expect(parseResponse({ status: "completed", output })).toMatchObject(expected);
  const state = { text: "", reasoning: "", calls: new Map(), finish: null, usage: null };
  applyChunk(state, { choices: [{ delta: { refusal: "Declined" }, finish_reason: "stop" }] });
  expect(finishResponse(state)).toMatchObject(expected);
});
