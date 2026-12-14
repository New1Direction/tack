import { afterEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { cacheCosts, CACHE_TTLS, cutPaysNow, decideCuts, type CacheCosts, cacheTtlsFor } from "../src/cache-policy.ts";
import { applyCuts, cutCommand, cutQueuePath, queuedCuts, setQueue } from "../src/cut.ts";
import { ExecutionLog } from "../src/log.ts";
import { estimateCostUsd } from "../src/pricing.ts";
import { AnthropicProvider } from "../src/providers/anthropic.ts";
import { ResponsesProvider } from "../src/providers/responses.ts";
import { Transcript } from "../src/transcript.ts";
import type { Message } from "../src/types.ts";
import { tmpWorkspace } from "./helpers.ts";

const near = (got: CacheCosts, want: CacheCosts) => {
  expect(got.read).toBeCloseTo(want.read, 10);
  expect(got.write).toBeCloseTo(want.write, 10);
  expect(got.ttlMs).toBe(want.ttlMs);
};

test("cache prices are per model, as multiples of each model's input price", () => {
  near(cacheCosts("claude-opus-5-5", "5m"), { read: 0.05, write: 1.25, ttlMs: 300_000 });
  near(cacheCosts("claude-sonnet-5-5", "1h"), { read: 0.05, write: 2, ttlMs: 3_600_000 });
  near(cacheCosts("claude-fable-5-2", "5m"), { read: 0.025, write: 1.25, ttlMs: 300_000 });
  near(cacheCosts("claude-haiku-5-5", "5m"), { read: 0.1, write: 1.25, ttlMs: 300_000 });
  near(cacheCosts("gpt-6.2-sol", "30m"), { read: 0.05, write: 1.25, ttlMs: 1_800_000 });
  near(cacheCosts("gpt-6.2-sol", "12h"), { read: 0.05, write: 2.5, ttlMs: 43_200_000 });
  near(cacheCosts("gpt-6-sol", "30m"), { read: 0.1, write: 1.25, ttlMs: 1_800_000 });
});

test("a model without a price falls back to the standard multipliers for its TTL", () => {
  expect(cacheCosts("some-new-model", "5m")).toEqual({ read: 0.1, write: 1.25, ttlMs: 300_000 });
  expect(cacheCosts("some-new-model", "1h")).toEqual({ read: 0.1, write: 2, ttlMs: 3_600_000 });
});

test("each provider offers its own TTLs, default first", () => {
  expect(CACHE_TTLS["claude-api"]).toEqual(["5m", "1h"]);
  expect(CACHE_TTLS["claude-sub"]).toEqual(["auto"]);
  expect(CACHE_TTLS["openai-api"]).toEqual(["30m", "12h"]);
  expect(CACHE_TTLS["chatgpt-sub"]).toEqual(["30m"]);
});

test("1-hour and 12-hour cache writes are priced at their own rate", () => {
  const usage = { inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 100_000, outputTokens: 0 };
  expect(estimateCostUsd("claude-opus-5-5", usage)).toBeCloseTo(0.5, 10);
  expect(estimateCostUsd("claude-opus-5-5", usage, undefined, true)).toBeCloseTo(0.8, 10);
  expect(estimateCostUsd("gpt-6.2-sol", usage, undefined, true)).toBeCloseTo(0.5, 10);
});

const opus: CacheCosts = cacheCosts("claude-opus-5-5", "5m");

test("a cut pays now when removed x turns left x read beats rewriting what follows it", () => {
  // Tail cut: 10k removed, 2k after it. 10k x 10 x 0.05 = 5,000 > 2k x 1.2 = 2,400.
  expect(cutPaysNow({ removedTokens: 10_000, afterTokens: 2_000, turnsLeft: 10 }, opus)).toBe(true);
  // Deep cut: 10k removed, 100k after it. 5,000 < 120,000.
  expect(cutPaysNow({ removedTokens: 10_000, afterTokens: 100_000, turnsLeft: 10 }, opus)).toBe(false);
  // OpenAI is not free: the rewritten part costs 1.25x there too.
  expect(cutPaysNow({ removedTokens: 10_000, afterTokens: 100_000, turnsLeft: 10 }, cacheCosts("gpt-6.2-sol", "30m"))).toBe(false);
});

test("auto applies the cuts that pay now and keeps the rest until a new task or an expired cache", () => {
  const pending = [
    { id: "r9", removedTokens: 10_000, afterTokens: 2_000 },
    { id: "r2", removedTokens: 10_000, afterTokens: 100_000 },
  ];
  const at = (timing: "auto" | "immediate" | "deferred", taskStart = false, idleMs = 1_000) =>
    decideCuts(pending, { timing, taskStart, idleMs, turnsLeft: 10, costs: opus });
  expect(at("auto")).toEqual({ apply: ["r9"], wait: ["r2"], reason: "pays_now" });
  expect(at("auto", true)).toEqual({ apply: ["r9", "r2"], wait: [], reason: "task_start" });
  expect(at("auto", false, 300_000)).toEqual({ apply: ["r9", "r2"], wait: [], reason: "cache_expired" });
  expect(at("immediate")).toEqual({ apply: ["r9", "r2"], wait: [], reason: "immediate" });
  expect(at("deferred")).toEqual({ apply: [], wait: ["r9", "r2"], reason: "waiting" });
});

function fixture() {
  const ws = tmpWorkspace("tack cut queue ");
  const log = new ExecutionLog(join(ws, "run", "log"));
  const path = join(dirname(log.dir), "transcript.md");
  const t = new Transcript(path, "keep pinned", ws);
  t.appendAssistant("", [{ id: "a", name: "read", arguments: { path: "x" } }]);
  t.appendResults([{ tool_call_id: "a", name: "read", content: "y".repeat(8000), is_error: false, log_seq: 7 }], "used");
  const queue = cutQueuePath(log.dir);
  return { path, queue, env: { TACK_TRANSCRIPT: path, TACK_CUT_QUEUE: queue } };
}

test("inside a run, cut only records the request; the harness applies it", () => {
  const { path, queue, env } = fixture();
  const before = readFileSync(path, "utf8");
  expect(cutCommand(["r7"], env)).toContain("requested 1 cut(s)");
  expect(readFileSync(path, "utf8")).toBe(before);
  expect(() => cutCommand(["r99"], env)).toThrow("Unknown block ID");
  const [pending] = queuedCuts(queue, path);
  expect(pending!.id).toBe("r7");
  expect(pending!.removedTokens).toBeGreaterThan(1_900);
  expect(pending!.afterTokens).toBeGreaterThan(0);
  expect(applyCuts(path, ["r7"])).toEqual(["r7"]);
  expect(readFileSync(path, "utf8")).toContain("[cut: 8000 chars; full output at log seq=7]");
  setQueue(queue, []);
  expect(queuedCuts(queue, path)).toEqual([]);
});

test("queued IDs that are already cut are dropped from the queue", () => {
  const { path, queue, env } = fixture();
  cutCommand(["r7"], env);
  cutCommand(["r7"], { TACK_TRANSCRIPT: path });
  expect(queuedCuts(queue, path)).toEqual([]);
});

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });
const messages: Message[] = [{ role: "user", content: [{ type: "text", text: "hi" }] }];

function capture(reply: string, contentType: string): Array<Record<string, any>> {
  const sent: Array<Record<string, any>> = [];
  globalThis.fetch = (async (_url: string, init: RequestInit) => {
    sent.push(JSON.parse(String(init.body)));
    return new Response(reply, { headers: { "content-type": contentType } });
  }) as typeof fetch;
  return sent;
}

test("the 1-hour TTL is sent on both Anthropic cache breakpoints, and nothing extra by default", async () => {
  const reply = JSON.stringify({ content: [{ type: "text", text: "ok" }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } });
  for (const ttl of ["5m", "1h"] as const) {
    const sent = capture(reply, "application/json");
    await new AnthropicProvider("claude-opus-5-5", "k", 100, {}, "http://mock.invalid", ttl).call("sys", messages, []);
    const want = ttl === "1h" ? { type: "ephemeral", ttl: "1h" } : { type: "ephemeral" };
    expect(sent[0]!.system[0].cache_control).toEqual(want);
    expect(sent[0]!.messages.at(-1).content.at(-1).cache_control).toEqual(want);
  }
});

test("the 12-hour TTL is sent as prompt_cache_options on the Responses API, and nothing extra by default", async () => {
  const done = { type: "response.completed", response: { status: "completed", output: [], usage: { input_tokens: 1, output_tokens: 1 } } };
  for (const ttl of ["30m", "12h"] as const) {
    const sent = capture(`event: response.completed\ndata: ${JSON.stringify(done)}\n\n`, "text/event-stream");
    await new ResponsesProvider("openai-api", "gpt-6.2-sol", { token: async () => "t" }, { cacheKey: "k", cacheTtl: ttl }, "http://mock.invalid/v1")
      .call("sys", messages, []);
    expect(sent[0]!.prompt_cache_options).toEqual(ttl === "12h" ? { ttl: "12h" } : undefined);
  }
});

test("catalog providers cache on their own: only the auto lifetime, and an unpriced write costs plain input", () => {
  expect(cacheTtlsFor("groq")).toEqual(["auto"]);
  expect(cacheTtlsFor("openai-compatible")).toEqual(["auto"]);
  expect(cacheTtlsFor("claude-api")).toEqual(["5m", "1h"]);
  const c = cacheCosts("no-price-model", "auto");
  expect(c.write).toBe(1);
  expect(c.ttlMs).toBe(5 * 60_000);
});
