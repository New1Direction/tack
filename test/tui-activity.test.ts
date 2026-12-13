import { expect, test } from "bun:test";
import { stripTerminalSequences as plain, visibleWidth, type Terminal } from "@earendil-works/pi-tui";
import { TuiChat } from "../src/tui/chat.ts";
import { ToolEntry } from "../src/tui/tool-entry.ts";
import { summarize } from "../src/tui/tool-format.ts";
import { activityLine } from "../src/tui/activity.ts";
import { initialState } from "../src/anim/state.ts";

const read = { id: "r", name: "read", arguments: { path: "/workspace/" + "長い名前/".repeat(12) + "session.ts" } };
const result = { tool_call_id: "r", name: "read", is_error: false, content: "File: session.ts (lines 5-6 of 90)\n5| hello\n6| world" };

for (const width of [40, 80, 120]) test(`file activity and results fit ${width} columns`, () => {
  let expanded = false;
  const entry = new ToolEntry(read, "/workspace", () => expanded);
  const state = initialState("task", 0);
  const activity = activityLine(state, entry, width, true);
  expect(plain(activity)).toContain("● Reading");
  expect(plain(activity)).toContain("session.ts");
  expect(plain(activity)).not.toContain("/workspace/");
  const before = entry.render(width);
  entry.finish(result, true);
  const after = entry.render(width);
  for (const row of [activity, ...before, ...after]) expect(visibleWidth(row)).toBeLessThanOrEqual(width);
  expect(plain(before.join(""))).toContain("Reading");
  const summary = plain(after.join(""));
  expect(summary).toContain("✓ Read");
  expect(summary).toContain("session.ts");
  expect(summary).toContain("lines 5–6");
  expect(summary).not.toContain("hello");
  expanded = true;
  expect(entry.render(width).join("\n")).toContain("hello");
});

test("tool summaries use reported facts and make unsuccessful commands visible", () => {
  expect(summarize("read", "Directory: src (12 entries)\nindex.ts", false)).toBe("12 entries");
  expect(summarize("search", "8 matches in src\nfile.ts", false)).toBe("8 matches");
  expect(summarize("edit", "Updated src/a.ts: 1 replacement(s), first at line 11", false)).toBe("line 11");
  expect(summarize("bash", "exit_code: 0\n--- stdout ---\n 3 pass\n 0 fail", false)).toBe("3 passed, 0 failed");
  const entry = new ToolEntry({ id: "b", name: "bash", arguments: { command: "bun test" } }, ".", () => false);
  entry.finish({ name: "bash", tool_call_id: "b", is_error: false, content: "exit_code: 1\n--- stderr ---\nerror" }, false);
  const row = plain(entry.render(80).join(""));
  expect(row).toContain("✗");
  expect(row).toContain("exit 1 · error");
  const dir = new ToolEntry({ id: "d", name: "read", arguments: { path: "src/" } }, ".", () => false);
  expect(plain(dir.render(40).join(""))).toContain("Exploring");
  dir.finish({ ...result, tool_call_id: "d", content: "Directory: src (12 entries)\nindex.ts" }, true);
  expect(plain(dir.render(40).join(""))).toContain("Listed");
});

test("queue, steering, interruption and grouped inspections stay distinct", async () => {
  const terminal = new Proxy({ columns: 80, rows: 24, kittyProtocolActive: false }, {
    get: (t, key) => Reflect.get(t, key) ?? (() => {}),
  }) as unknown as Terminal;
  const chat = new TuiChat("/workspace", "model", "high", terminal);
  const messages: unknown[] = [];
  let stopped = 0;
  try {
    const prompt = chat.read();
    chat["submit"]("go");
    await prompt;
    chat.controls({runId:"test", enqueue: m => messages.push(m), interrupt: () => stopped++, changes: () => ""});
    chat.event({type:"Thinking"});
    for (const text of ["next", "/steer first", "/undo --yes a.ts"]) {
      chat["editor"].setText(text);
      chat["onInput"]("\r");
    }
    expect(messages).toEqual([{text:"next",steer:false},{text:"first",steer:true}]);
    for (let i = 0; i < 4; i++) { chat.toolCall(read); chat.toolResult(result); }
    const transcript = () => plain(chat["conversation"].render(80).join("\n"));
    expect(transcript()).toContain("Explored 4 reads");
    chat["onInput"]("\x0f");
    expect(transcript()).toContain("session.ts");
    chat["onInput"]("\x1b"); chat["onInput"]("\x1b");
    expect(stopped).toBe(1);
    expect(plain(chat["sceneLines"](80).join("\n"))).toContain("Stopping");
  } finally { chat.close(); }
});

test("chat separates thinking, visible streaming, tools, approval and readiness", async () => {
  const terminal = new Proxy({ columns: 80, rows: 24, kittyProtocolActive: false }, {
    get: (t, key) => Reflect.get(t, key) ?? (() => {}),
  }) as unknown as Terminal;
  const chat = new TuiChat("/workspace", "model", "high", terminal);
  const band = () => plain(chat["sceneLines"](80).join("\n"));
  const editor = () => plain(chat["editor"].render(80).join("\n"));
  try {
    const prompt = chat.read();
    expect(editor()).toContain("Ask Tack anything");
    expect(chat["editor"].getText()).toBe("");
    chat["submit"]("go");
    expect(await prompt).toBe("go");
    chat.event({ type: "Streaming", tokens_delta: 7 });
    expect(band()).toContain("Thinking");
    expect(editor()).not.toContain("Ask Tack");
    chat.replyDelta("Testing");
    expect(band()).toContain("Writing response");
    chat.replyReset();
    expect(band()).toContain("Thinking");
    chat.event({ type: "ToolStart", name: "read", args_short: "session.ts" });
    chat.toolCall(read);
    expect(band()).toContain("session.ts");
    const approved = chat.approve({ command: "cmd", reason: "test", cwd: "." });
    expect(band()).toBe("");
    expect(chat["period"]).toBe(0);
    chat["approval"]!.done(false);
    expect(await approved).toBe(false);
    expect(band()).toContain("Reading");
    chat.event({ type: "ToolEnd", ok: true });
    chat.toolResult(result);
    expect(band()).toContain("Thinking");
    chat.event({ type: "Done" });
    chat.reply("Finished");
    void chat.read();
    expect(band()).toContain("Worked for");
    expect(chat["period"]).toBe(0);
    expect(editor()).toContain("Ask a follow-up");
    chat["submit"]("again");
    chat.event({ type: "Failed", msg: "oops\x1b[2J" });
    expect(band()).toContain("Request failed · oops");
    expect(chat["period"]).toBe(0);
  } finally {
    chat.close();
  }
});
