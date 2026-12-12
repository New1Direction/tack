import { expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { McpBridge } from "../src/providers/gemini-cli-bridge.ts";
import { checkpointText, cliSettings, GeminiCliProvider } from "../src/providers/gemini-cli.ts";
import type { Message, ToolDefinition } from "../src/types.ts";
import { outcomeOf, readLog, ROOT, runCli, tmpWorkspace } from "./helpers.ts";
import { hasLoopback, hasSandbox } from "./host.ts";

const bridgeTest = test.skipIf(!hasLoopback);
const FAKE = join(ROOT, "test", "fixtures", "fake-gemini");
const READ_TOOL: ToolDefinition = { name: "read", description: "Read a file.", input_schema: { type: "object", properties: { path: { type: "string" } } } };
const user = (text: string): Message => ({ role: "user", content: [{ type: "text", text }] });

/** A provider driving the fake CLI, and the record of every process it started. */
function setup() {
  const log = join(tmpWorkspace("gemini-log-"), "starts.jsonl");
  writeFileSync(log, "");
  process.env.FAKE_GEMINI_LOG = log;
  const provider = new GeminiCliProvider("auto", { runId: `t${Math.random().toString(36).slice(2)}`, executable: FAKE });
  const starts = () => readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
  return { provider, starts };
}

test("the CLI gets no tools of its own, no hooks, extensions, skills or discovery, and only Tack's MCP server", () => {
  const s = cliSettings("http://127.0.0.1:1/mcp", "tok") as any;
  expect(s.tools).toEqual({ core: [], discoveryCommand: "", callCommand: "" });
  expect(s.hooksConfig.enabled).toBe(false);
  expect(s.admin).toEqual({ extensions: { enabled: false }, skills: { enabled: false } });
  expect(s.mcp.allowed).toEqual(["tack"]);
  expect(Object.keys(s.mcpServers)).toEqual(["tack"]);
  expect(s.mcpServers.tack.headers.Authorization).toBe("Bearer tok");
});

bridgeTest("the MCP server refuses requests without its token", async () => {
  const bridge = new McpBridge([READ_TOOL], () => {});
  try {
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    expect((await fetch(bridge.url, { method: "POST", body })).status).toBe(401);
    const wrong = await fetch(bridge.url, { method: "POST", body, headers: { authorization: "Bearer nope" } });
    expect(wrong.status).toBe(401);
    const ok = await fetch(bridge.url, { method: "POST", body, headers: { authorization: `Bearer ${bridge.token}` } });
    expect(((await ok.json()) as any).result.tools.map((t: { name: string }) => t.name)).toEqual(["read"]);
  } finally {
    bridge.close();
  }
});

bridgeTest("a tool call returns to Tack, and its result continues the same CLI process", async () => {
  const { provider, starts } = setup();
  process.env.GEMINI_API_KEY = "should-not-reach-the-cli";
  try {
    const first = [user("READ:notes.txt")];
    const asked = await provider.call("SYSTEM PROMPT", first, [READ_TOOL]);
    expect(asked.toolCalls).toEqual([{ id: "gemini-1", name: "read", arguments: { path: "notes.txt" } }]);
    const next: Message[] = [
      ...first,
      { role: "assistant", content: [], toolCalls: asked.toolCalls },
      { role: "user", content: [], toolResults: [{ tool_call_id: "gemini-1", name: "read", content: "1| hello from the file", is_error: false }] },
    ];
    const done = await provider.call("SYSTEM PROMPT", next, [READ_TOOL]);
    expect(done.text).toBe("got: hello from the file");
    expect(done.toolCalls).toEqual([]);
    expect(done.usage).toEqual({ inputTokens: 400, cacheReadTokens: 800, cacheWriteTokens: 0, outputTokens: 100 });
    const s = starts();
    expect(s).toHaveLength(1);
    expect(s[0].apiKeys).toEqual([]);
    expect(s[0].system).toBe("SYSTEM PROMPT");
    expect(s[0].cwd).toContain(join("gemini-sub", ""));
    expect(s[0].argv).toEqual(["--output-format", "stream-json", "--approval-mode", "yolo", "--prompt", ""]);
  } finally {
    delete process.env.GEMINI_API_KEY;
    provider.stop();
  }
});

bridgeTest("tool calls the model makes together come back as one turn", async () => {
  const { provider } = setup();
  try {
    const asked = await provider.call("S", [user("TWICE:a.txt,b.txt")], [READ_TOOL]);
    expect(asked.toolCalls.map((c) => c.arguments.path).sort()).toEqual(["a.txt", "b.txt"]);
  } finally {
    provider.stop();
  }
});

bridgeTest("a new chat message resumes the CLI session; a rewritten history starts over from a checkpoint", async () => {
  const { provider, starts } = setup();
  try {
    const first = [user("hi")];
    const a = await provider.call("S", first, [READ_TOOL]);
    expect(a.text).toBe("echo: hi (tools: read)");
    const chat = [...first, { role: "assistant" as const, content: [{ type: "text" as const, text: a.text }] }, user("and again")];
    expect((await provider.call("S", chat, [READ_TOOL])).text).toBe("echo: and again (tools: read)");
    const rewritten = [user("hi (cut)"), ...chat.slice(1)];
    await provider.call("S", rewritten, [READ_TOOL]);
    const [one, two, three] = starts();
    expect(one.resume).toBeUndefined();
    expect(two.resume).toMatch(/^s-\d+$/);
    expect(two.prompt).toBe("and again");
    expect(three.resume).toBeUndefined();
    expect(three.prompt).toContain("<conversation-checkpoint>");
    expect(three.prompt).toContain("hi (cut)");
  } finally {
    provider.stop();
  }
});

bridgeTest("a CLI that exits without answering says why and how to sign in", async () => {
  const { provider } = setup();
  await expect(provider.call("S", [user("FAIL")], [READ_TOOL])).rejects.toThrow(/exited \(code 41\)[\s\S]*Please sign in[\s\S]*npm install -g @google\/gemini-cli/);
});

test("a missing CLI reports how to install it and sign in", async () => {
  const missing = new GeminiCliProvider("auto", { runId: "x", executable: "" });
  const saved = process.env.PATH;
  process.env.PATH = "/nonexistent";
  try {
    await expect(missing.call("S", [user("hi")], [READ_TOOL])).rejects.toThrow(/not found[\s\S]*sign in/);
  } finally {
    process.env.PATH = saved;
  }
});

test("a checkpoint carries tool calls and results in order", () => {
  const text = checkpointText([
    user("fix it"),
    { role: "assistant", content: [{ type: "text", text: "looking" }], toolCalls: [{ id: "c1", name: "read", arguments: { path: "a" } }] },
    { role: "user", content: [], toolResults: [{ tool_call_id: "c1", name: "read", content: "A", is_error: false }] },
  ]);
  expect(text.indexOf("fix it")).toBeLessThan(text.indexOf('"id":"c1"'));
  expect(text.indexOf('"id":"c1"')).toBeLessThan(text.indexOf('<tool-result id="c1" name="read">'));
  expect(checkpointText([user("just this")])).toBe("just this");
});

test.skipIf(!hasLoopback || !hasSandbox)("tack --provider gemini-sub runs Tack's own read tool through the CLI and seals the log", async () => {
  const ws = tmpWorkspace();
  writeFileSync(join(ws, "notes.txt"), "the answer is 42\n");
  const log = join(tmpWorkspace("gemini-log-"), "starts.jsonl");
  writeFileSync(log, "");
  const r = await runCli(["--provider", "gemini-sub", "--json", "-w", ws, "READ:notes.txt"], { TACK_GEMINI_CLI: FAKE, FAKE_GEMINI_LOG: log }, ws);
  const outcome = outcomeOf(r);
  expect(outcome.reason).toBe("completed");
  expect(outcome.result).toBe("got: the answer is 42");
  const events = readLog(outcome.log);
  expect(events.some((e: any) => e.event === "tool_exec" && e.name === "read")).toBe(true);
  const verify = await runCli(["verify", outcome.log], {}, ws);
  expect(verify.code).toBe(0);
  const start = JSON.parse(readFileSync(log, "utf8").trim().split("\n")[0]!);
  expect(start.cwd.startsWith(ws)).toBe(false);
});
