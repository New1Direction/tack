import { afterEach, expect, test } from "bun:test";
import { ResponsesProvider } from "../src/providers/responses.ts";
import type { Message } from "../src/types.ts";

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

interface Sent { body: Record<string, unknown>; headers: Headers }

/** Replaces fetch with a mock Responses endpoint that records every request. */
function mockResponses(): Sent[] {
  const sent: Sent[] = [];
  const completed = { type: "response.completed", response: { status: "completed", output: [], usage: { input_tokens: 10, output_tokens: 1 } } };
  globalThis.fetch = (async (_url: string, init: RequestInit) => {
    sent.push({ body: JSON.parse(String(init.body)), headers: new Headers(init.headers) });
    return new Response(`event: response.completed\ndata: ${JSON.stringify(completed)}\n\n`, { headers: { "content-type": "text/event-stream" } });
  }) as typeof fetch;
  return sent;
}

const messages: Message[] = [{ role: "user", content: [{ type: "text", text: "hi" }] }];
const provider = (cacheKey: string) =>
  new ResponsesProvider("chatgpt-sub", "gpt-test", { token: async () => "t" }, { cacheKey }, "http://mock.invalid/v1");

test("every request in one run sends the same cache key in the body and both affinity headers; two runs differ", async () => {
  // Arrange
  const sent = mockResponses();
  const runA = provider("run-a"), runB = provider("run-b");

  // Act
  for (let turn = 0; turn < 3; turn++) await runA.call("system", messages, []);
  for (let turn = 0; turn < 2; turn++) await runB.call("system", messages, []);

  // Assert
  const expected = ["run-a", "run-a", "run-a", "run-b", "run-b"];
  expect(sent.map((s) => s.body.prompt_cache_key)).toEqual(expected);
  expect(sent.map((s) => s.headers.get("session-id"))).toEqual(expected);
  expect(sent.map((s) => s.headers.get("x-client-request-id"))).toEqual(expected);
});
