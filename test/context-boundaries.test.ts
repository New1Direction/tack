import { expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { applyCuts, cutCommand, largestBlocks, queuedCuts, setQueue } from "../src/cut.ts";
import { cutNudge } from "../src/nudge.ts";
import { runNote } from "../src/run-note.ts";
import { cutAtTurn, parseBranchPoint } from "../src/session.ts";
import { FileTools } from "../src/tools.ts";
import { Transcript } from "../src/transcript.ts";
import { tmpWorkspace } from "./helpers.ts";

function result(t: Transcript, seq: number, content: string, arg = "file") {
  t.appendAssistant("", [{ id: "reused", name: "read", arguments: { path: arg } }]);
  t.appendResults([{ tool_call_id: "reused", name: "read", content, is_error: false, log_seq: seq }], "meter");
}

test("repeated provider IDs and log sequences stay distinct across inherited turns", () => {
  const ws = tmpWorkspace(), path = join(ws, "transcript.md");
  const t = new Transcript(path, "task", ws);
  for (const id of ["ancestor", "parent", basename(ws)]) {
    t.appendNotes([runNote(id, "/repo with spaces/log", "/repo with spaces/transcript")]);
    result(t, 3, id.repeat(30), id.repeat(20));
  }
  const ids = cutCommand(["--list"], { TACK_TRANSCRIPT: path }).trim().split("\n").slice(1).map(line => line.split("\t")[0]);
  expect(ids).toEqual(["c3@ancestor", "r3@ancestor", "c3@parent", "r3@parent", "c3", "r3"]);
  expect(cutNudge(50_000, largestBlocks(path, 6))).toContain("earlier run's log");
  const body = readFileSync(path, "utf8");
  const parent = cutAtTurn(body, parseBranchPoint("r3@parent"), basename(ws));
  expect(parent).toContain("parent".repeat(30));
  expect(parent).not.toContain(basename(ws).repeat(30));
  expect(cutAtTurn(body, 3, basename(ws))).toContain(basename(ws).repeat(30));
  expect(applyCuts(path, ["r3@parent", "c3"])).toEqual(["r3@parent", "c3"]);
  const after = readFileSync(path, "utf8");
  expect(after).toContain("ancestor".repeat(30));
  expect(after).toContain("seq=3@parent]");
  expect(after).not.toContain("parent".repeat(30));
  expect(after).toContain(basename(ws).repeat(30));
  expect(t.load().repairs).toEqual([]);
});

test("queue and nudge estimate the actual UTF-8 reduction and reject cuts that would grow context", () => {
  const ws = tmpWorkspace(), path = join(ws, "transcript.md"), q = join(ws, "queue");
  const t = new Transcript(path, "task", ws);
  result(t, 3, "OK");
  result(t, 4, "字".repeat(200), "é".repeat(100));
  setQueue(q, ["r3", "r4", "c4"]);
  const pending = queuedCuts(q, path);
  const suggestions = largestBlocks(path, 5);
  expect(pending.map(b => b.id)).toEqual(["c4", "r4"]);
  expect(suggestions.map(b => b.id)).toEqual(["r4", "c4"]);
  expect(applyCuts(path, ["r3"])).toEqual([]);
  for (const b of pending) {
    const before = t.bytes();
    applyCuts(path, [b.id]);
    expect(b.removedTokens).toBe(Math.ceil((before - t.bytes()) / 4));
    expect(suggestions.find(s => s.id === b.id)?.removedTokens).toBe(b.removedTokens);
  }
});

test("one-line log reads page across UTF-8 and stream boundaries without including adjacent entries", async () => {
  const ws = tmpWorkspace(), path = join(ws, "execution.log.jsonl");
  const row = JSON.stringify({ seq: 2, output: "a".repeat(15980) + "🍎雪".repeat(25000) + "end" });
  writeFileSync(path, "a".repeat(75_000) + "\n" + row + "\nnext row\n");
  const files = new FileTools(ws);
  let column = 1, joined = "";
  for (let i = 0; i < 10; i++) {
    const page = await files.fileCall("read", { path, offset: 2, limit: 1, column });
    const [header, content] = page.split("\n");
    expect(page.length).toBeLessThanOrEqual(20_000);
    expect(content).toBeDefined();
    expect(content).not.toMatch(/[\uD800-\uDBFF]$/);
    joined += content;
    const next = /next_column=(\d+)/.exec(header!);
    if (!next) break;
    column = Number(next[1]);
  }
  expect(joined === row).toBe(true);
  expect(await files.fileCall("read", { path, offset: 2, limit: 1, column: row.length + 1 })).toContain("No data");
});
