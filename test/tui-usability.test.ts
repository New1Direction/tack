import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { stripTerminalSequences as plain, TuiAltScreen, visibleWidth, type Terminal } from "@earendil-works/pi-tui";
import { TuiChat } from "../src/tui/chat.ts";
import { copyText } from "../src/tui/clipboard.ts";
import { projectRows, rememberProject } from "../src/tui/projects.ts";
import { LiveActivity } from "../src/tui/activity.ts";
import { defaultChatWorkspace } from "../src/chat-workspace.ts";

function fixture() {
  let send!: (data: string) => void;
  const writes: string[] = [], copied: string[] = [];
  const terminal = new Proxy({ columns: 80, rows: 24, kittyProtocolActive: false,
    start(fn: typeof send) { send = fn; }, write(s: string) { writes.push(s); },
  }, { get: (t, key) => Reflect.get(t, key) ?? (() => {}) }) as unknown as Terminal;
  const old = process.env.TACK_MOUSE;
  process.env.TACK_MOUSE = "on";
  try {
    const home = realpathSync(process.env.HOME!);
    const chat = new TuiChat(defaultChatWorkspace(home), "test", undefined, terminal, async (_, text) => {
      copied.push(text); return true;
    });
    chat.setModel({provider:"chatgpt-sub",model:"test"});
    return { chat, send, copied, writes, home };
  } finally {
    if (old === undefined) delete process.env.TACK_MOUSE;
    else process.env.TACK_MOUSE = old;
  }
}

test("mouse drag, Cmd+C and Ctrl+C copy the selection; single click still edits", async () => {
  const { chat, send, copied } = fixture();
  try {
    void chat.read();
    const screen = chat["tui"] as TuiAltScreen;
    screen.setCopyOnSelect(true);
    chat["editor"].setText("hello world");
    await Bun.sleep(75);
    send("\x1b[<0;2;22M"); send("\x1b[<32;6;22M"); send("\x1b[<0;6;22m");
    expect(copied).toEqual(["hello"]);
    send("\x1b[99;9u"); send("\x03");
    expect(copied).toEqual(["hello", "hello", "hello"]);
    send("\x1b[<0;7;22M"); send("\x1b[<0;7;22m"); send("!");
    expect(chat["editor"].getText()).toBe("hello! world");
    send("\x1b[99;9u");
    expect(chat["editor"].getText()).toBe("hello! world");
    chat.reply("safe\x1b[2J");
    await chat.local("copy", "");
    expect(copied.at(-1)).toBe("safe");
  } finally { chat.close(); }
});

test("clipboard prefers native copy and reports OSC requests honestly", async () => {
  const writes: string[] = [];
  const terminal = { write(s: string) { writes.push(s); } };
  expect(await copyText(terminal, "λ", async text => text === "λ")).toBe(true);
  expect(writes).toHaveLength(0);
  expect(await copyText(terminal, "λ", async () => { throw Error(); })).toContain("OSC 52");
  expect(writes).toEqual(["\x1b]52;c;zrs=\x07"]);
});

test("scratch picker filters, navigates and selects without submitting paths as prompts", async () => {
  const { chat, home, send } = fixture();
  const project = mkdtempSync(join(home, "Example Project"));
  try {
    void chat.read();
    expect(plain(chat["sceneLines"](80).join(""))).toContain("Scratch");
    for (const w of [32, 46, 80, 120]) expect(visibleWidth(chat["footer"](w))).toBeLessThanOrEqual(w);
    chat["submit"]("/cd");
    const pick = chat.chooseWorkspace();
    send("\r");
    chat["editor"].setText("Example Project");
    send("\r");
    expect(plain(chat["sceneLines"](80).join(""))).toContain("Open this folder");
    send("\r");
    expect(await pick).toBe(project);
    expect(chat["editor"].getText()).toBe("");
    expect(chat["conversation"].render(80).join("")).not.toContain(project);
    const nested = join(project, "nested");
    mkdirSync(nested); mkdirSync(join(project, ".hidden")); symlinkSync(nested, join(project, "link"));
    expect(projectRows(project, project).map(r => r.label)).toEqual(["Open this folder", "..", "nested/"]);
    rememberProject(project); rememberProject(project);
    expect(projectRows(defaultChatWorkspace(home)).filter(r => r.folder === project)).toHaveLength(1);
    rmSync(project, {recursive:true});
    expect(projectRows(defaultChatWorkspace(home)).some(r => r.folder === project)).toBe(false);
  } finally { chat.close(); rmSync(project, {recursive:true, force:true}); }
});

test("provider wait, backoff, silence and resumed output are distinct", () => {
  const live = new LiveActivity();
  live.progress(true, 0);
  expect(live.label(500, "test")).toContain("Waiting for test");
  live.backoff({attempt:2,waitMs:60000,reason:"HTTP 429"}, 1000);
  expect(live.label(59500)).toBe("Retry 2 in 2s · HTTP 429");
  expect(live.label(62000)).toContain("Retry 2 · Waiting");
  expect(live.label(91500)).toContain("No updates for 30s");
  live.progress(false, 92000);
  expect(live.label(92001)).toBe("");
});
