import { afterEach, expect, test } from "bun:test";
import { ResponsesProvider } from "../src/providers/responses.ts";
import type { Message } from "../src/types.ts";

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

/** Replaces fetch with a mock Responses endpoint that records every request body. */
function mockResponses(): Array<Record<string, unknown>> {
  const bodies: Array<Record<string, unknown>> = [];
  const completed = { type: "response.completed", response: { status: "completed", output: [], usage: { input_tokens: 10, output_tokens: 1 } } };
  globalThis.fetch = (async (_url: string, init: RequestInit) => {
    bodies.push(JSON.parse(String(init.body)));
    return new Response(`event: response.completed\ndata: ${JSON.stringify(completed)}\n\n`, { headers: { "content-type": "text/event-stream" } });
  }) as typeof fetch;
  return bodies;
}

const messages: Message[] = [{ role: "user", content: [{ type: "text", text: "hi" }] }];
const provider = (cacheKey: string) =>
  new ResponsesProvider("chatgpt-sub", "gpt-test", { token: async () => "t" }, { cacheKey }, "http://mock.invalid/v1");

test("every request in one run sends the same prompt_cache_key; two runs send different keys", async () => {
  // Arrange
  const bodies = mockResponses();
  const runA = provider("run-a"), runB = provider("run-b");

  // Act
  for (let turn = 0; turn < 3; turn++) await runA.call("system", messages, []);
  for (let turn = 0; turn < 2; turn++) await runB.call("system", messages, []);

  // Assert
  const keys = bodies.map((b) => b.prompt_cache_key);
  expect(keys).toEqual(["run-a", "run-a", "run-a", "run-b", "run-b"]);
});
