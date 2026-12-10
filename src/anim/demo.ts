import { writeSync } from "node:fs";
import { frameClock } from "./clock.ts";
import { config } from "./config.ts";
import { SceneDisplay, Status, terminalColor } from "./display.ts";
import { packet, synchronized, TextDiff } from "./pixels.ts";
import { atTime, initialState, reduce, type AnimEvent, type Scene } from "./state.ts";

const script: [number, AnimEvent, string?][] = [
  [1800, { type: "Thinking" }],
  [1200, { type: "ToolStart", name: "read_file", args_short: "src/auth.rs" }],
  [2400, { type: "Streaming", tokens_delta: 0 }, "writing patch"],
  [1000, { type: "ToolStart", name: "edit", args_short: "src/auth.rs" }],
  [1200, { type: "Failed", msg: "cargo test - 1 failed" }],
  [1300, { type: "ToolStart", name: "cargo", args_short: "test" }],
  [2000, { type: "Streaming", tokens_delta: 0 }, "writing reply"],
  [3400, { type: "Done" }],
];

export async function demo(name: string = "tack"): Promise<number> {
  if (!["tack", "fire", "status"].includes(name)) throw new Error("Use tack --demo tack|fire|status");
  const scene = name as Scene, settings = config(), { stdin, stdout } = process;
  const color = terminalColor(), sync = synchronized(process.env);
  const motion = !settings.reducedMotion && settings.mode !== "off" && color !== "plain";
  const display = new SceneDisplay();
  let status = new Status(color);
  let start = performance.now(), s = initialState("Fix the failing test", start);
  let idx = 0, boundary = start + script[0]![0], lastSample = start;
  let layout = "", lastPlain = "";
  let heading = new TextDiff(), footer = new TextDiff();
  const tick = () => {
    const now = performance.now();
    while (now >= boundary) {
      idx = (idx + 1) % script.length;
      if (!idx) {
        start = boundary; s = initialState(s.prompt, start); status = new Status(color); layout = "";
      }
      s = reduce(s, script[idx]![1], boundary);
      lastSample = boundary;
      boundary += script[idx]![0];
    }
    if (s.phase === "Streaming" && now - lastSample >= 120) {
      s = reduce(s, { type: "Streaming", tokens_delta: 6 }, now);
      lastSample = now;
    }
    const state = atTime(s, now), label = script[idx]![2] ?? s.label;
    const w = stdout.columns || 80, h = stdout.rows || 24;
    const full = !!stdout.isTTY && color !== "plain" && w >= 60 && h >= 20 && settings.mode === "full" && scene !== "status";
    const header = !!stdout.isTTY && color !== "plain" && w >= 60 && h >= 20;
    const row = full ? h : header ? 2 : 1;
    const key = [w, h, full, header].join("/");
    let out = "";
    if (layout !== key) {
      layout = key; display.clear(); heading = new TextDiff(); footer = new TextDiff(); lastPlain = "";
      if (stdout.isTTY) out += "\x1b[2J";
    }
    if (header) {
      const title = (`tack  ${s.phase}  ${label}    ${s.phase === "Streaming" ? Math.round(s.tok_per_sec) + " tok/s  " : ""}${(state.elapsed / 1000).toFixed(1)}s`).slice(0, w);
      out += heading.draw(title, w, 1);
    }
    if (full) out += display.draw(scene, state, now, w, h - 2, 2, color, !motion, true);
    const line = status.draw(state, Math.floor((now - start) * .03), !motion || !header);
    if (stdout.isTTY) out += footer.draw(line, w, row);
    else if (lastPlain !== line) { lastPlain = line; out += line + "\n"; }
    if (out) stdout.write(packet(out,sync && !!stdout.isTTY));
  };

  return await new Promise<number>((resolve, reject) => {
    const raw = stdin.isRaw;
    let closed = false, stopClock: (() => void) | undefined;
    function cleanup() {
      if (closed) return;
      closed = true;
      stopClock?.();
      stdin.off("data", input); stdin.pause();
      if (stdin.isTTY) stdin.setRawMode(!!raw);
      process.off("exit", cleanup); process.off("SIGINT", interrupt); process.off("SIGTERM", terminate);
      stdout.off("error", outputError);
      stdout.off("resize",paint);
      if (stdout.isTTY) writeSync(1, "\x1b[0m\x1b[?25h\x1b[?7h\x1b[?1049l");
    }
    function finish(code: number) { cleanup(); resolve(code); }
    function interrupt() { finish(130); }
    function terminate() { finish(143); }
    function outputError(e: NodeJS.ErrnoException) { cleanup(); if (e.code === "EPIPE") resolve(0); else reject(e); }
    function input(data: Buffer) {
      if (data.includes(3)) interrupt();
      else if (data.includes(113) || data.includes(27)) finish(0);
    }
    function paint() { try { tick(); } catch (e) { cleanup(); reject(e); } }
    process.once("exit", cleanup); process.once("SIGINT", interrupt); process.once("SIGTERM", terminate);
    stdout.on("error", outputError);
    stdout.on("resize",paint);
    if (stdout.isTTY) stdout.write("\x1b[?1049h\x1b[?7l\x1b[?25l");
    if (stdin.isTTY) stdin.setRawMode(true);
    stdin.on("data", input); stdin.resume();
    stopClock = frameClock(paint); paint();
  });
}
