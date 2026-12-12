import { afterAll, expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { CATALOG, catalogRates } from "../src/providers/catalog.ts";
import { applyChunk, ChatCompletionsProvider, finishResponse, toChatMessages } from "../src/providers/chat-completions.ts";
import { createProvider, defaultModel, PROVIDERS } from "../src/providers/index.ts";
import { chatServer } from "./mock-apis.ts";
import { fixtureSandbox } from "./host.ts";
import { readLog, runCli, tmpWorkspace, outcomeOf } from "./helpers.ts";

const stops: Array<() => void> = [];
afterAll(() => stops.forEach((s) => s()));

test("messages: system first, tool results as tool messages before the user's text, tool calls on the assistant", () => {
  const out = toChatMessages("SYS", [
    { role: "user", content: [{ type: "text", text: "do it" }] },
    { role: "assistant", content: [{ type: "text", text: "ok" }], toolCalls: [{ id: "c1", name: "bash", arguments: { command: "ls" } }] },
    { role: "user", content: [{ type: "text", text: "more" }], toolResults: [{ tool_call_id: "c1", name: "bash", content: "", is_error: false }] },
  ]);
  expect(out.map((m) => m.role)).toEqual(["system", "user", "assistant", "tool", "user"]);
  expect(out[2]).toMatchObject({ content: "ok", tool_calls: [{ id: "c1", type: "function", function: { name: "bash", arguments: '{"command":"ls"}' } }] });
  expect(out[3]).toEqual({ role: "tool", tool_call_id: "c1", content: "(no output)" });
});

test("a model that requires it gets reasoning_content on assistant messages; stored reasoning is replayed as sent", () => {
  const withFlag = toChatMessages("S", [{ role: "assistant", content: [{ type: "text", text: "a" }] }], { requiresReasoningContentOnAssistantMessages: true });
  expect(withFlag[1]!.reasoning_content).toBe("");
  const raw = { role: "assistant", content: null, reasoning_content: "thought", tool_calls: [] };
  const replayed = toChatMessages("S", [{ role: "assistant", content: [], providerOutput: [{ type: "chat_assistant_message", message: raw }] }]);
  expect(replayed[1]).toEqual(raw);
});

test("streamed tool-call pieces are joined by index; both cache-usage styles are read", () => {
  const s = { text: "", reasoning: "", calls: new Map(), finish: null, usage: null } as Parameters<typeof applyChunk>[0];
  applyChunk(s, { choices: [{ delta: { tool_calls: [{ index: 1, id: "b", function: { name: "read", arguments: '{"pa' } }] } }] });
  applyChunk(s, { choices: [{ delta: { tool_calls: [{ index: 0, id: "a", function: { name: "bash", arguments: '{"command":"ls"}' } }] } }] });
  applyChunk(s, { choices: [{ delta: { tool_calls: [{ index: 1, function: { arguments: 'th":"x"}' } }] }, finish_reason: "tool_calls" }] });
  applyChunk(s, { choices: [], usage: { prompt_tokens: 500, completion_tokens: 9, prompt_cache_hit_tokens: 300 } });
  const r = finishResponse(s);
  expect(r.toolCalls).toEqual([{ id: "a", name: "bash", arguments: { command: "ls" } }, { id: "b", name: "read", arguments: { path: "x" } }]);
  expect(r.usage).toEqual({ inputTokens: 200, cacheReadTokens: 300, cacheWriteTokens: 0, outputTokens: 9 });
  expect(r.stopReason).toBe("end");
  expect(finishResponse({ ...s, finish: "length" }).stopReason).toBe("max_tokens");
});

test("catalog: every provider has an https address, a key variable and a priced default model", () => {
  expect(Object.keys(CATALOG).length).toBeGreaterThan(10);
  for (const [id, p] of Object.entries(CATALOG)) {
    expect(p.baseUrl).toStartWith("https://");
    expect(p.keyEnv).toMatch(/^[A-Z][A-Z0-9_]+$/);
    expect(PROVIDERS).toContain(id);
    expect(defaultModel(id)).toBeDefined();
  }
  expect(PROVIDERS).toContain("openai-compatible");
});

test("catalog prices: a cache write of 0 is billed as ordinary input", () => {
  const groq = Object.entries(CATALOG.groq!.models).find(([, m]) => m.cost)!;
  const r = catalogRates("groq", groq[0])!;
  expect(r.cacheWrite).toBe(groq[1].cost!.cacheWrite || groq[1].cost!.in);
  expect(catalogRates("groq", "no-such-model")).toBeUndefined();
});

test("missing key, missing --base-url and an unknown provider are clear errors", () => {
  const opts = { maxTokens: 100, onRetry: undefined, runId: "r" };
  const old = process.env.GROQ_API_KEY;
  delete process.env.GROQ_API_KEY;
  try {
    expect(() => createProvider("groq", "x", opts)).toThrow("GROQ_API_KEY is not set");
  } finally {
    if (old !== undefined) process.env.GROQ_API_KEY = old;
  }
  expect(() => createProvider("openai-compatible", "x", opts)).toThrow("needs --base-url");
  expect(() => createProvider("nope", "x", opts)).toThrow("--provider must be one of");
});

test("max_tokens field and reasoning_effort follow the model's quirks", async () => {
  const api = chatServer(() => ({ content: "hi" }));
  stops.push(api.stop);
  const p = new ChatCompletionsProvider("x", "m", { baseUrl: api.url, apiKey: "test-key", maxTokens: 77, compat: { maxTokensField: "max_completion_tokens", supportsReasoningEffort: false } });
  const r = await p.call("S", [{ role: "user", content: [{ type: "text", text: "q" }] }], [], "high");
  expect(r.text).toBe("hi");
  expect(api.rec.bodies[0]).toMatchObject({ max_completion_tokens: 77, stream_options: { include_usage: true } });
  expect(api.rec.bodies[0]!.reasoning_effort).toBeUndefined();
});

test("a full run on a catalog provider: tool call, reasoning replayed, cost from the catalog", async () => {
  // Arrange
  const ws = tmpWorkspace("tack-chat-e2e-");
  const api = chatServer((turn) =>
    turn === 1
      ? { reasoning: "I should list files.", toolCalls: [{ id: "call_1", name: "bash", arguments: { command: "echo chat-ok" } }] }
      : { content: "Listed." });
  stops.push(api.stop);

  // Act
  const r = await runCli([...fixtureSandbox, "--provider", "deepseek", "--model", "deepseek-flash", "--base-url", api.url, "--json", "-w", ws, "list files"], { DEEPSEEK_API_KEY: "test-key" }, ws);

  // Assert
  expect(api.rec.errors).toEqual([]);
  expect(r.code).toBe(0);
  const outcome = outcomeOf(r);
  expect(outcome).toMatchObject({ reason: "completed", result: "Listed.", log_intact: true });
  expect(outcome.cost_usd).toBeGreaterThan(0);
  const second = api.rec.bodies[1]!.messages as Array<Record<string, unknown>>;
  const assistant = second.find((m) => m.role === "assistant")!;
  expect(assistant.reasoning_content).toBe("I should list files.");
  const tool = second.find((m) => m.role === "tool")!;
  expect(String(tool.content)).toContain("chat-ok");
  const events = readLog(outcome.log);
  expect(events[0]!.provider).toBe("deepseek");
  expect(events[0]!.cache.ttl).toBe("auto");
  const turns = events.filter((e) => e.event === "model_turn");
  expect(turns[0]!.usage).toMatchObject({ cacheReadTokens: 600, inputTokens: 400 });
}, 60_000);

test("tack providers lists every provider and one provider's models", async () => {
  const ws = tmpWorkspace();
  const all = await runCli(["providers"], {}, ws);
  expect(all.code).toBe(0);
  for (const id of ["claude-api", "groq", "deepseek", "openai-compatible"]) expect(all.stdout).toContain(id);
  const one = await runCli(["providers", "deepseek"], {}, ws);
  expect(one.stdout).toContain("DEEPSEEK_API_KEY");
  expect(readdirSync(ws).includes(".harness")).toBe(false);
}, 30_000);
