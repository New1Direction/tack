/** Gemini (native API) and the Anthropic-format catalog providers: OpenRouter, Fireworks, MiniMax, Vercel. */
import { serveMock } from "./mock-transport.ts";
import { afterAll, expect, test } from "bun:test";
import { CATALOG, catalogModel } from "../src/providers/catalog.ts";
import { applyGeminiChunk, geminiResponse, toGeminiContents } from "../src/providers/gemini.ts";
import { AnthropicProvider } from "../src/providers/anthropic.ts";
import { ChatCompletionsProvider } from "../src/providers/chat-completions.ts";
import { GeminiProvider } from "../src/providers/gemini.ts";
import { createProvider, defaultModel } from "../src/providers/index.ts";
import { anthropicServer, chatServer } from "./mock-apis.ts";
import { fixtureSandbox } from "./host.ts";
import { readLog, runCli, tmpWorkspace, outcomeOf } from "./helpers.ts";

const stops: (() => void)[] = [];
afterAll(() => stops.forEach((s) => s()));
type Json = Record<string, any>;

test("the new providers are in the catalog with the right wire format, key and a default model", () => {
  const want: Record<string, [string, string]> = {
    gemini: ["GEMINI_API_KEY", "gemini"], openrouter: ["OPENROUTER_API_KEY", "chat"], fireworks: ["FIREWORKS_API_KEY", "chat"],
    minimax: ["MINIMAX_API_KEY", "anthropic"], "vercel-ai-gateway": ["AI_GATEWAY_API_KEY", "anthropic"],
  };
  for (const [id, [key, wire]] of Object.entries(want)) {
    const p = CATALOG[id]!;
    expect(p.keyEnv).toBe(key);
    expect(p.baseUrl).toStartWith("https://");
    if (p.anthropicBaseUrl) expect(p.anthropicBaseUrl).toStartWith("https://");
    const model = defaultModel(id)!;
    expect(catalogModel(id, model)).toBeDefined();
    expect(String(catalogModel(id, model)!.wire ?? "chat")).toBe(wire);
  }
  expect(defaultModel("gemini")).toBe("gemini-3.1-pro-preview");
});

test("each catalog model gets the provider class of its wire format", () => {
  const env = { GEMINI_API_KEY: "k", FIREWORKS_API_KEY: "k", MINIMAX_API_KEY: "k" };
  const saved = { ...process.env };
  Object.assign(process.env, env);
  try {
    const opts = { maxTokens: 1000, onRetry: () => {}, runId: "test" };
    expect(createProvider("gemini", "gemini-3.1-pro-preview", opts)).toBeInstanceOf(GeminiProvider);
    expect(createProvider("minimax", "MiniMax-M3", opts)).toBeInstanceOf(AnthropicProvider);
    expect(createProvider("minimax", "MiniMax-M3", opts).name).toBe("minimax");
    expect(createProvider("fireworks", "accounts/fireworks/models/glm-5p3", opts)).toBeInstanceOf(ChatCompletionsProvider);
    expect(createProvider("fireworks", "accounts/fireworks/models/gpt-oss-120b", opts)).toBeInstanceOf(AnthropicProvider);
  } finally {
    for (const k of Object.keys(env)) if (saved[k] === undefined) delete process.env[k];
  }
});

test("gemini: tool results go in one user turn; a signed model turn is replayed exactly as received", () => {
  const signed = [{ text: "Checking." }, { functionCall: { name: "bash", args: { command: "ls" } }, thoughtSignature: "SIG1" }];
  const contents = toGeminiContents([
    { role: "user", content: [{ type: "text", text: "list files" }] },
    { role: "assistant", content: [{ type: "text", text: "Checking." }], toolCalls: [{ id: "g1", name: "bash", arguments: { command: "ls" } }],
      providerOutput: [{ type: "gemini_model_parts", parts: signed }] },
    { role: "user", content: [], toolResults: [
      { tool_call_id: "g1", name: "bash", content: "a.txt", is_error: false },
      { tool_call_id: "g2", name: "read", content: "nope", is_error: true }] },
  ]) as Json[];
  expect(contents.map((c) => c.role)).toEqual(["user", "model", "user"]);
  expect(contents[1]!.parts).toEqual(signed);
  expect(contents[2]!.parts).toEqual([
    { functionResponse: { name: "bash", response: { output: "a.txt" } } },
    { functionResponse: { name: "read", response: { error: "nope" } } },
  ]);
  // Without stored parts (reasoning dropped) the call is rebuilt without a signature.
  const plain = toGeminiContents([{ role: "assistant", content: [], toolCalls: [{ id: "x", name: "read", arguments: { path: "a" } }] }]) as Json[];
  expect(plain[0]!.parts).toEqual([{ functionCall: { name: "read", args: { path: "a" } } }]);
});

test("gemini: streamed text joins, signatures and thoughts are kept apart from the answer, usage and stop reasons map", () => {
  const s = { parts: [] as any[], finish: null as string | null, usage: null as Json | null };
  applyGeminiChunk(s, { candidates: [{ content: { parts: [{ text: "thinking", thought: true, thoughtSignature: "T" }] } }] });
  applyGeminiChunk(s, { candidates: [{ content: { parts: [{ text: "Hel" }] } }] });
  applyGeminiChunk(s, { candidates: [{ content: { parts: [{ text: "lo" }] }, finishReason: "STOP" }],
    usageMetadata: { promptTokenCount: 1000, cachedContentTokenCount: 600, candidatesTokenCount: 30, thoughtsTokenCount: 20 } });
  const r = geminiResponse(s);
  expect(r.text).toBe("Hello");
  expect(r.usage).toEqual({ inputTokens: 400, cacheReadTokens: 600, cacheWriteTokens: 0, outputTokens: 50 });
  expect(r.stopReason).toBe("end");
  expect(r.providerOutput?.[0]?.parts).toHaveLength(2);
  expect(geminiResponse({ ...s, finish: "MAX_TOKENS" }).stopReason).toBe("max_tokens");
  expect(geminiResponse({ ...s, finish: "SAFETY" }).stopReason).toBe("refusal");
});

/** A Gemini API mock: checks the key header and the request shape, streams scripted parts as SSE. */
function geminiServer(script: (turn: number, body: Json) => Json[]) {
  const rec = { bodies: [] as Json[], errors: [] as string[], paths: [] as string[] };
  const server = serveMock({
    async fetch(req) {
      const url = new URL(req.url);
      rec.paths.push(url.pathname + url.search);
      if (req.headers.get("x-goog-api-key") !== "test-key") return new Response("bad key", { status: 401 });
      const body = (await req.json()) as Json;
      rec.bodies.push(body);
      if (!body.systemInstruction?.parts?.[0]?.text) rec.errors.push("no systemInstruction");
      if (body.contents?.[0]?.role !== "user") rec.errors.push("contents must start with a user turn");
      for (const t of body.tools?.[0]?.functionDeclarations ?? []) if (!t.parametersJsonSchema) rec.errors.push(`${t.name}: no parametersJsonSchema`);
      const parts = script(rec.bodies.length, body);
      const chunks = parts.map((p, i) => ({ candidates: [{ content: { role: "model", parts: [p] }, ...(i === parts.length - 1 ? { finishReason: "STOP" } : {}) }],
        ...(i === parts.length - 1 ? { usageMetadata: { promptTokenCount: 1000, cachedContentTokenCount: 600, candidatesTokenCount: 40 } } : {}) }));
      return new Response(chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
    },
  });
  return { url: server.url, rec, stop: server.stop };
}

test("gemini: a full run with a tool call, the thought signature echoed back, and cost from the catalog", async () => {
  const ws = tmpWorkspace("tack-gemini-");
  const api = geminiServer((turn, body) => {
    if (turn === 1) return [{ text: "Running it." }, { functionCall: { name: "bash", args: { command: "echo gemini-ok" } }, thoughtSignature: "SIG-123" }];
    const model = body.contents.find((c: Json) => c.role === "model");
    if (model?.parts?.[1]?.thoughtSignature !== "SIG-123") throw new Error("signature not echoed");
    return [{ text: "Done." }];
  });
  stops.push(api.stop);
  const r = await runCli([...fixtureSandbox, "--provider", "gemini", "--base-url", api.url, "--json", "-w", ws, "say hi"], { GEMINI_API_KEY: "test-key" }, ws);
  expect(api.rec.errors).toEqual([]);
  expect(r.code).toBe(0);
  const outcome = outcomeOf(r);
  expect(outcome).toMatchObject({ reason: "completed", result: "Done.", log_intact: true });
  expect(outcome.cost_usd).toBeGreaterThan(0);
  expect(api.rec.paths[0]).toBe("/models/gemini-3.1-pro-preview:streamGenerateContent?alt=sse");
  const second = api.rec.bodies[1]!;
  expect(second.contents.at(-1).parts[0].functionResponse.response.output).toContain("gemini-ok");
  const turns = readLog(outcome.log).filter((e) => e.event === "model_turn");
  expect(turns[0]!.usage).toMatchObject({ inputTokens: 400, cacheReadTokens: 600 });
}, 60_000);

test("an Anthropic-format model on OpenRouter runs through the Messages API with the provider's key", async () => {
  const ws = tmpWorkspace("tack-openrouter-");
  const api = anthropicServer((turn) => turn === 1
    ? { stop_reason: "tool_use", content: [{ type: "tool_use", id: "t1", name: "bash", input: { command: "echo or-ok" } }] }
    : { stop_reason: "end_turn", content: [{ type: "text", text: "Finished." }] });
  stops.push(api.stop);
  const r = await runCli([...fixtureSandbox, "--provider", "openrouter", "--model", "anthropic/claude-fable-5", "--base-url", api.url, "--json", "-w", ws, "go"],
    { OPENROUTER_API_KEY: "test-key" }, ws);
  expect(api.rec.errors).toEqual([]);
  expect(r.code).toBe(0);
  const outcome = outcomeOf(r);
  expect(outcome).toMatchObject({ reason: "completed", result: "Finished." });
  expect(outcome.cost_usd).toBeGreaterThan(0);
  expect(readLog(outcome.log)[0]!.provider).toBe("openrouter");
}, 60_000);

test("a Chat Completions model on OpenRouter still goes to /chat/completions", async () => {
  const ws = tmpWorkspace("tack-openrouter-chat-");
  const api = chatServer(() => ({ content: "Chat ok." }));
  stops.push(api.stop);
  const r = await runCli([...fixtureSandbox, "--provider", "openrouter", "--base-url", api.url, "--json", "-w", ws, "go"], { OPENROUTER_API_KEY: "test-key" }, ws);
  expect(api.rec.errors).toEqual([]);
  expect(outcomeOf(r).result).toBe("Chat ok.");
  expect(api.rec.bodies[0]!.model).toBe("~anthropic/claude-sonnet-latest");
}, 60_000);
