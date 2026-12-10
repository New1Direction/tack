import { expect, test } from "bun:test";
import { cutNudge, shouldNudge } from "../src/nudge.ts";

// blockTurns: the turn each tool block came from. The nudge runs at the end of `turn`.
const due = (contextNow: number, turn: number, firedAt: number[] = [], blockTurns = [1]) =>
  shouldNudge({ contextNow, turn, firedAt, blockTurns });

test("first nudge needs 40k of context and a block at least 3 turns old", () => {
  expect(due(39_999, 9)).toBe(false);
  expect(due(40_000, 3)).toBe(false); // block from turn 1 is only 2 turns old
  expect(due(40_000, 4)).toBe(true);
  expect(due(90_000, 4, [], [2, 3, 4])).toBe(false); // nothing old enough yet
});

test("later nudges each need 30k more context than the previous one, at most 3 in all", () => {
  expect(due(69_999, 9, [40_000])).toBe(false);
  expect(due(70_000, 9, [40_000])).toBe(true);
  expect(due(80_000, 9, [50_000])).toBe(true);
  expect(due(500_000, 9, [40_000, 70_000, 100_000])).toBe(false);
});

test("the nudge says nothing is lost and gives the exact command", () => {
  const text = cutNudge(52_300, [{ id: "r12", tool: "read", chars: 48_210 }, { id: "r9", tool: "bash", chars: 9_001 }]);
  expect(text).toBe(
    "Context is 52k tokens. Largest blocks you have already seen: r12 (read, 48,210 chars), r9 (bash, 9,001 chars). " +
    "Nothing is lost by cutting: a cut block becomes a one-line pointer and its full output stays in the execution log " +
    '(jq on "$TACK_LOG" gets it back). To cut these 2: "$TACK_BIN" cut r12 r9');
  expect(text).not.toContain("free");
});

test("without a shell, the nudge names the cut tool instead of a command", () => {
  const text = cutNudge(52_000, [{ id: "r12", tool: "read", chars: 48_210 }], false);
  expect(text).toContain('call cut with {"blocks": ["r12"]}');
  expect(text).toContain("read tool");
  expect(text).not.toContain("$TACK_BIN");
});
