import { expect, test } from "bun:test";
import { join } from "node:path";
import { cacheCosts } from "../src/cache-policy.ts";
import { decideDropThinking, reasoningChars } from "../src/thinking.ts";
import { Transcript } from "../src/transcript.ts";
import { tmpWorkspace } from "./helpers.ts";

const thinking = (chars: number) => [{ type: "thinking", thinking: "t".repeat(chars), signature: "s" }, { type: "text", text: "visible" }];
const opus = cacheCosts("claude-opus-5-5", "5m");

function transcriptWithReasoning(chars: number, tailChars: number) {
  // Arrange: one earlier tool turn whose reasoning is stored, then a large result and a new user message.
  const ws = tmpWorkspace();
  const t = new Transcript(join(ws, "transcript.md"), "the task", ws);
  t.load();
  t.appendAssistant("", [{ id: "a", name: "bash", arguments: { command: "ls" } }], thinking(chars));
  t.appendResults([{ tool_call_id: "a", name: "bash", content: "x".repeat(tailChars), is_error: false }], "used");
  t.appendUser("next task");
  return t;
}

test("reasoningChars counts only reasoning items", () => {
  expect(reasoningChars([{ type: "text", text: "hello" }])).toBe(0);
  expect(reasoningChars(thinking(100))).toBeGreaterThan(100);
  expect(reasoningChars([{ type: "reasoning", encrypted_content: "e".repeat(50) }])).toBeGreaterThan(50);
});

test("dropping stored reasoning removes it from every later request and never brings it back", () => {
  const t = transcriptWithReasoning(4000, 100);
  expect(t.load().messages.some((m) => m.providerOutput)).toBe(true);
  expect(t.storedReasoningChars()).toBeGreaterThan(4000);
  expect(t.dropStoredReasoning()).toBeGreaterThan(4000);
  expect(t.load().messages.some((m) => m.providerOutput)).toBe(false);
  expect(t.storedReasoningChars()).toBe(0);
});

test("auto drops old thinking when it pays: much reasoning, little after it", () => {
  const t = transcriptWithReasoning(40_000, 400);
  const d = decideDropThinking(t.load().messages, t.storedReasoningChars(), { timing: "auto", idleMs: 0, turnsLeft: 10, costs: opus });
  expect(d.apply).toEqual(["thinking"]);
  expect(d.reason).toBe("pays_now");
});

test("auto keeps old thinking when the rewrite after it costs more than it saves", () => {
  const t = transcriptWithReasoning(400, 400_000);
  const d = decideDropThinking(t.load().messages, t.storedReasoningChars(), { timing: "auto", idleMs: 0, turnsLeft: 10, costs: opus });
  expect(d.apply).toEqual([]);
  expect(d.afterTokens).toBeGreaterThan(d.removedTokens * 100);
});

test("an expired cache makes dropping free; deferred waits for it; immediate always drops", () => {
  const t = transcriptWithReasoning(400, 400_000);
  const args = (timing: "auto" | "deferred" | "immediate", idleMs: number) =>
    decideDropThinking(t.load().messages, t.storedReasoningChars(), { timing, idleMs, turnsLeft: 10, costs: opus });
  expect(args("auto", opus.ttlMs).reason).toBe("cache_expired");
  expect(args("deferred", 0).apply).toEqual([]);
  expect(args("deferred", opus.ttlMs).apply).toEqual(["thinking"]);
  expect(args("immediate", 0).apply).toEqual(["thinking"]);
});
