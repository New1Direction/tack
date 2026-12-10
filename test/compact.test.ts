import { expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { compactTranscript, splitForCompaction } from "../src/compact.ts";
import { keepRecentTokens } from "../src/compact.ts";
import { tmpWorkspace } from "./helpers.ts";

const PIN = "=== PINNED TASK ===\nDo the task.\n=== END PINNED TASK ===\n\n";
/** One model turn: a call, its result and the meter that closes the round. */
const round = (id: string, output: string) =>
  `=== TOOL_CALL [id=${id} name=read] ===\n{"path":"${id}.txt"}\n\n` +
  `=== TOOL_RESULT [id=${id} name=read error=false seq=1] ===\n${output}\n\n` +
  `=== METER ===\nturn ${id}\n\n`;

test("keeps whole recent rounds within the budget and summarizes everything before them", () => {
  // Arrange
  const old = round("a", "x".repeat(500)) + round("b", "y".repeat(500));
  const recent = round("c", "z".repeat(100));
  const text = PIN + old + recent;

  // Act
  const split = splitForCompaction(text, 400);

  // Assert
  expect(split).toEqual({ pinned: PIN, head: old, tail: recent, note: "" });
});

test("never splits a call from its result: the tail always starts at a turn", () => {
  const text = PIN + round("a", "x".repeat(300)) + round("b", "y".repeat(300)) + round("c", "z".repeat(300));
  const split = splitForCompaction(text, 50)!;
  expect(split.tail).toBe(round("c", "z".repeat(300)));
  expect(split.tail.startsWith("=== TOOL_CALL")).toBe(true);
});

test("a run note is never a round by itself, and the latest one survives compaction word for word", async () => {
  const note = (id: string) => `=== METER ===\nnote: run ${id}: execution log /r/${id}/log/execution.log.jsonl; transcript /r/${id}/transcript.md\n\n`;
  // Only a note and one round: nothing to summarize.
  expect(splitForCompaction(PIN + note("one") + round("a", "x".repeat(1000)), 10)).toBeNull();

  // A resumed run: the parent's note and rounds, then this run's note and rounds.
  const path = join(tmpWorkspace(), "transcript.md");
  writeFileSync(path, PIN + note("parent") + round("a", "x".repeat(500)) + note("child") + round("b", "y".repeat(500)) + round("c", "z"));
  await compactTranscript(path, 60, async () => "SUMMARY");
  const after = readFileSync(path, "utf8");
  expect(after).toContain(note("child"));
  expect(after).not.toContain("run parent:");
  expect(after.indexOf("SUMMARY")).toBeLessThan(after.indexOf("run child:"));
});

test("nothing to compact with a single round", () => {
  expect(splitForCompaction(PIN + round("a", "x".repeat(1000)), 10)).toBeNull();
});

test("compaction replaces the old rounds with one summary block and keeps the pinned task and recent rounds", async () => {
  // Arrange
  const path = join(tmpWorkspace(), "transcript.md");
  const old = round("a", "secret-ish detail 42");
  const recent = round("b", "recent output");
  writeFileSync(path, PIN + old + recent);
  let summarized = "";

  // Act
  const result = await compactTranscript(path, 40, async (head) => { summarized = head; return "Read a.txt; it holds detail 42."; });

  // Assert
  expect(summarized).toBe(old);
  expect(result).toEqual({ removedChars: old.length, keptChars: recent.length, summary: "Read a.txt; it holds detail 42." });
  expect(readFileSync(path, "utf8")).toBe(PIN +
    "=== USER ===\n[runtime] Earlier work in this run was summarized to save room:\nRead a.txt; it holds detail 42.\n\n" + recent);
});

test("compaction is abandoned if the transcript changed while the summary was written", async () => {
  const path = join(tmpWorkspace(), "transcript.md");
  const original = PIN + round("a", "one") + round("b", "two");
  writeFileSync(path, original);
  const result = await compactTranscript(path, 10, async () => {
    writeFileSync(path, original + "=== USER ===\nnew note\n\n");
    return "summary";
  });
  expect(result).toBeNull();
  expect(readFileSync(path, "utf8")).toContain("new note");
});

test("at a low threshold, summarizing keeps a quarter so it does not fire again at once", () => {
  expect(keepRecentTokens(40_000)).toBe(10_000);
  expect(keepRecentTokens(200_000)).toBe(20_000);
});
