import { afterAll, expect, test } from "bun:test";
import { AnthropicProvider } from "../src/providers/anthropic.ts";
import { anthropicEvents, anthropicServer } from "./mock-apis.ts";

const stops: Array<() => void> = [];
afterAll(() => stops.forEach((s) => s()));

function provider(script: Parameters<typeof anthropicServer>[0]) {
  const api = anthropicServer(script);
  stops.push(api.stop);
  const retries: string[] = [];
  const p = new AnthropicProvider("claude-sonnet-5-5", "test-key", 1000, { onRetry: (i) => retries.push(i.reason) }, api.url);
  return { p, api, retries };
}

const user = [{ role: "user" as const, content: [{ type: "text" as const, text: "hi" }] }];

test("streams text as it arrives, and builds tool calls, thinking and usage from the events", async () => {
  const { p, api } = provider(() => ({
    stop_reason: "tool_use",
    usage: { input_tokens: 120, output_tokens: 33, cache_read_input_tokens: 80, cache_creation_input_tokens: 5 },
    content: [
      { type: "thinking", thinking: "Let me check the file first.", signature: "sig-abc" },
      { type: "text", text: "Reading the file now." },
      { type: "tool_use", id: "t1", name: "read", input: { path: "src/a.ts", lines: [1, 20] } },
    ],
  }));
  const deltas: string[] = [];
  let tokens = 0;
  const r = await p.call("system", user, [], undefined, { onText: (d) => deltas.push(d), onTokens: (n) => { tokens += n; } });

  expect(api.rec.bodies[0]!.stream).toBe(true);
  expect(deltas.length).toBeGreaterThan(2);
  expect(deltas.join("")).toBe("Reading the file now.");
  expect(r.text).toBe("Reading the file now.");
  expect(r.toolCalls).toEqual([{ id: "t1", name: "read", arguments: { path: "src/a.ts", lines: [1, 20] } }]);
  expect(r.usage).toEqual({ inputTokens: 120, cacheReadTokens: 80, cacheWriteTokens: 5, outputTokens: 33 });
  expect(r.stopReason).toBe("end");
  expect(tokens).toBeGreaterThan(0);
  // Thinking is kept, signature included, so it can be sent back on the next turn.
  expect(r.providerOutput?.[0]).toMatchObject({ type: "thinking", thinking: "Let me check the file first.", signature: "sig-abc" });
});

test("a dropped stream is retried from the start, and the partial text is reset", async () => {
  const { p, retries } = provider((turn) => ({ stop_reason: "end_turn", content: [{ type: "text", text: "complete answer" }], ...(turn === 1 ? { drop_after: 4 } : {}) }));
  const seen: string[] = [];
  const r = await p.call("system", user, [], undefined, { onText: (d) => seen.push(d), onRestart: () => seen.push("<restart>") });
  expect(r.text).toBe("complete answer");
  expect(retries).toEqual(["stream ended early"]);
  expect(seen.join("").split("<restart>").at(-1)).toBe("complete answer");
  expect(seen).toContain("<restart>");
});

test("an error event mid-stream is retried; three failures give up", async () => {
  const overloaded = (msg: Record<string, unknown>) => [...anthropicEvents(msg).slice(0, 3), { type: "error", error: { type: "overloaded_error", message: "Overloaded" } }];
  const once = provider((turn, body) => {
    const msg = { model: body.model, stop_reason: "end_turn", content: [{ type: "text", text: "ok" }], usage: {} };
    return turn === 1 ? { ...msg, stream_events: overloaded(msg) } : msg;
  });
  expect((await once.p.call("system", user, [])).text).toBe("ok");

  const always = provider((_, body) => {
    const msg = { model: body.model, stop_reason: "end_turn", content: [{ type: "text", text: "ok" }], usage: {} };
    return { ...msg, stream_events: overloaded(msg) };
  });
  await expect(always.p.call("system", user, [])).rejects.toThrow("stream ended without message_stop (3 attempts)");
}, 15_000);

test("a server that ignores stream and answers with JSON still works", async () => {
  const { p } = provider(() => ({ no_stream: true, stop_reason: "end_turn", content: [{ type: "text", text: "whole" }] }));
  expect((await p.call("system", user, [])).text).toBe("whole");
});
