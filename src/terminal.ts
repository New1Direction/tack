import { homedir } from "node:os";
import { emitKeypressEvents, type Key } from "node:readline";
import type { ToolCall, ToolResult } from "./types.ts";

const { stdin, stdout } = process;
const reset = "\x1b[0m";
const accent = "\x1b[36m";
const muted = "\x1b[2m";
const bold = "\x1b[1m";
const segments = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const logo = [
  "▀▀█▀▀  ▄▀▀▄  ▄▀▀▀  █ ▄▀",
  "  █    █▄▄█  █     █▀▄ ",
  "  ▀    ▀  ▀   ▀▀▀  ▀  ▀",
];

function plain(text: string): string {
  return Bun.stripANSI(text).replace(/\r\n?/g, "\n").replace(/\t/g, "    ").replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, "");
}

function wrap(text: string, width: number): string[] {
  return Bun.wrapAnsi(text, width, { hard: true, trim: false }).split("\n");
}

function clip(text: string, width: number, keepEnd = false): string {
  if (width <= 0) return "";
  const line = text.replace(/\n/g, " ");
  if (Bun.stringWidth(line) <= width) return line;
  const chars = Array.from(segments.segment(line), part => part.segment);
  if (keepEnd) chars.reverse();
  const kept: string[] = [];
  let used = 1;
  for (const char of chars) {
    used += Bun.stringWidth(char);
    if (used > width) break;
    kept.push(char);
  }
  return keepEnd ? "…" + kept.reverse().join("") : kept.join("") + "…";
}

type Entry = { label: string; text: string; style: string; toolCall?: boolean; output?: string };

function toolSummary(result: ToolResult, output: string): string {
  const lines = output.split("\n");
  let status = "";
  if (result.name === "bash" && lines[0]?.startsWith("exit_code: ")) {
    status = lines.shift()!.slice("exit_code: ".length);
    const counts = /^ *(\d+) pass\n(?: *\d+ (?:skip|todo)\n)* *(\d+) fail$/m.exec(output);
    if (counts) {
      const summary = `${counts[1]} passed, ${counts[2]} failed`;
      return status === "0" ? summary : `exit ${status} · ${summary}`;
    }
  }
  const detail = lines.map(line => line.trim()).find(line => line && line !== "--- stdout ---" && line !== "--- stderr ---");
  if (status) return detail ? `exit ${status} · ${detail}` : `exit ${status}`;
  return detail || (result.is_error ? "Tool failed" : "No output");
}

export class TerminalChat {
  private entries: Entry[] = [];
  private wrapped: string[] = [];
  private wrappedCount = 0;
  private wrappedWidth = 0;
  private showToolOutput = false;
  private history: string[] = [];
  private historyIndex = 0;
  private draft = "";
  private input: string[] = [];
  private cursor = 0;
  private scroll = 0;
  private pasting = false;
  private status = "Ready";
  private usage = "";
  private pending?: (text: string | null) => void;
  private closed = false;
  private frame?: ReturnType<typeof setImmediate>;
  private readonly wasRaw = stdin.isRaw;
  private readonly location: string;

  constructor(workspace: string, private readonly model: string, private readonly effort?: string) {
    const home = homedir();
    this.location = workspace === home || workspace.startsWith(home + "/") ? "~" + workspace.slice(home.length) : workspace;
    stdout.write("\x1b[?1049h\x1b[?2004h\x1b[?7l");
    emitKeypressEvents(stdin);
    stdin.setRawMode(true);
    stdin.on("keypress", this.keypress);
    stdin.once("end", this.endInput);
    stdout.on("resize", this.refresh);
    process.once("exit", this.close);
    process.once("SIGTERM", this.onSignal);
    process.once("SIGINT", this.onSignal);
    stdin.resume();
  }

  read(): Promise<string | null> {
    if (this.closed) return Promise.resolve(null);
    this.status = "Ready";
    return new Promise(resolve => {
      this.pending = resolve;
      this.refresh();
    });
  }

  activity(text: string): void {
    this.entries.push({ label: "◆ ", text: plain(text), style: muted });
    this.refresh();
  }

  toolCall(call: ToolCall): void {
    const target = call.arguments.command ?? call.arguments.pattern ?? call.arguments.path ?? "";
    this.entries.push({ label: "◆ ", text: plain(`${call.name}  ${String(target).slice(0, 140)}`), style: muted, toolCall: true });
    this.refresh();
  }

  toolResult(result: ToolResult): void {
    const output = plain(result.content);
    this.entries.push({ label: result.is_error ? "  ✗ " : "  ↳ ", text: toolSummary(result, output), style: muted, output });
    this.refresh();
  }

  reply(text: string): void {
    this.entries.push({ label: "Tack  ", text: plain(text), style: "" });
    this.refresh();
  }

  meter(tokens: string, cost: string): void {
    this.usage = tokens + " tokens" + (cost ? "  ·  " + cost : "");
    this.refresh();
  }

  private endInput = () => {
    if (this.pending) this.pending(null);
    else process.kill(process.pid, "SIGINT");
    this.close();
  };

  private onSignal = (signal: NodeJS.Signals) => {
    this.close();
    // Once the run starts, its signal handler also closes the log and tool processes.
    if (!process.listenerCount(signal)) process.exit(signal === "SIGTERM" ? 143 : 130);
  };

  close = () => {
    if (this.closed) return;
    this.closed = true;
    if (this.frame) clearImmediate(this.frame);
    stdout.off("resize", this.refresh);
    stdin.off("keypress", this.keypress);
    stdin.off("end", this.endInput);
    process.off("exit", this.close);
    process.off("SIGTERM", this.onSignal);
    process.off("SIGINT", this.onSignal);
    stdin.setRawMode(!!this.wasRaw);
    stdin.pause();
    stdout.write(reset + "\x1b[?25h\x1b[?7h\x1b[?2004l\x1b[?1049l");
  };

  private setInput(text: string): void {
    this.input = Array.from(segments.segment(text), part => part.segment);
    this.cursor = this.input.length;
  }

  private keypress = (value: string | undefined, key: Key) => {
    if (key.name === "paste-start") { this.pasting = true; return; }
    if (key.name === "paste-end") { this.pasting = false; return; }
    if (key.ctrl && key.name === "c" && !this.pasting) { this.endInput(); return; }
    if (key.ctrl && key.name === "o" && !this.pasting) {
      this.showToolOutput = !this.showToolOutput;
      this.wrappedWidth = 0;
      this.refresh();
      return;
    }
    if (key.name === "pageup" || key.name === "pagedown") {
      const step = Math.max(1, (stdout.rows || 24) - 8);
      this.scroll = Math.max(0, this.scroll + (key.name === "pageup" ? step : -step));
    } else if (!this.pending) {
      return;
    } else if (this.pasting) {
      const chars = Array.from(segments.segment(plain(value ?? key.sequence ?? "")), part => part.segment);
      this.input.splice(this.cursor, 0, ...chars);
      this.cursor += chars.length;
    } else if (key.name === "return" || key.name === "enter") {
      const message = this.input.join("").trim();
      if (!message) return;
      this.setInput("");
      this.scroll = 0;
      if (message === "/exit") { this.endInput(); return; }
      this.history.push(message);
      this.historyIndex = this.history.length;
      this.draft = "";
      this.entries.push({ label: "❯ ", text: message, style: accent + bold });
      this.status = "Working…";
      this.pending(message);
      this.pending = undefined;
    } else if (key.name === "escape") {
      this.setInput("");
    } else if (key.name === "up" || key.name === "down") {
      if (this.historyIndex === this.history.length) this.draft = this.input.join("");
      this.historyIndex = Math.max(0, Math.min(this.history.length, this.historyIndex + (key.name === "up" ? -1 : 1)));
      this.setInput(this.history[this.historyIndex] ?? this.draft);
    } else if (key.name === "left") this.cursor = Math.max(0, this.cursor - 1);
    else if (key.name === "right") this.cursor = Math.min(this.input.length, this.cursor + 1);
    else if (key.name === "home" || (key.ctrl && key.name === "a")) this.cursor = 0;
    else if (key.name === "end" || (key.ctrl && key.name === "e")) this.cursor = this.input.length;
    else if (key.name === "backspace" && this.cursor) this.input.splice(--this.cursor, 1);
    else if (key.ctrl && key.name === "d" && !this.input.length) { this.endInput(); return; }
    else if (key.name === "delete" || (key.ctrl && key.name === "d")) this.input.splice(this.cursor, 1);
    else if (value && !key.ctrl && !key.meta && plain(value)) {
      this.input.splice(this.cursor++, 0, plain(value));
    }
    this.refresh();
  };

  private refresh = () => {
    if (this.closed || this.frame) return;
    this.frame = setImmediate(() => {
      this.frame = undefined;
      this.draw();
    });
  };

  // Reflow history on resize. Keystrokes normally only need the visible rows.
  private conversation(width: number): string[] {
    if (this.wrappedWidth !== width) {
      this.wrapped = [];
      this.wrappedCount = 0;
      this.wrappedWidth = width;
    }
    while (this.wrappedCount < this.entries.length) {
      const entry = this.entries[this.wrappedCount++]!;
      const summary = entry.label + entry.text;
      const lines = entry.output === undefined ? wrap(summary, width) : [clip(summary, width)];
      for (const line of lines) {
        this.wrapped.push("  " + entry.style + line + reset);
      }
      if (this.showToolOutput && entry.output) {
        for (const line of wrap(entry.output, Math.max(1, width - 4))) this.wrapped.push("      " + line);
      }
      if (!entry.toolCall) this.wrapped.push("");
    }
    return this.wrapped;
  }

  private draw(): void {
    const width = Math.max(4, stdout.columns || 80);
    const height = Math.max(4, stdout.rows || 24);
    const inner = Math.max(1, width - 4);
    const rule = muted + "─".repeat(width) + reset;
    const inputLines = [""];
    let col = 0, cursorCol = 0, cursorRow = 0;
    for (let i = 0; i <= this.input.length; i++) {
      const char = this.input[i] ?? "";
      const size = Bun.stringWidth(char);
      if (col && (col >= inner || col + size > inner)) { inputLines.push(""); col = 0; }
      if (i === this.cursor) { cursorCol = col; cursorRow = inputLines.length - 1; }
      if (char === "\n") { inputLines.push(""); col = 0; }
      else { inputLines[inputLines.length - 1] += char; col += size; }
    }
    const inputHeight = Math.min(Math.max(1, height - 7), 5, inputLines.length);
    const firstInput = Math.max(0, cursorRow - inputHeight + 1);
    const bodyHeight = Math.max(0, height - 5 - inputHeight);
    const body = this.entries.length ? this.conversation(inner) : [];
    if (!this.entries.length && inner >= 25 && bodyHeight >= 5) {
      const pad = " ".repeat(Math.max(0, Math.floor((width - 23) / 2)));
      for (let i = 0; i < Math.floor((bodyHeight - 3) / 2); i++) body.push("");
      for (const line of logo) body.push(pad + bold + accent + line + reset);
    }
    this.scroll = Math.min(this.scroll, Math.max(0, body.length - bodyHeight));
    const end = body.length - this.scroll;
    const visible = body.slice(Math.max(0, end - bodyHeight), end);
    while (visible.length < bodyHeight) visible.push("");
    const details = width >= 32 ? clip([plain(this.model), this.effort && plain(this.effort), this.usage].filter(Boolean).join("  ·  "), Math.floor(inner * 0.55)) : "";
    const heading = clip("Tack  ·  " + clip(plain(this.location), inner - Bun.stringWidth(details) - 11, true), inner);
    const gap = width - Bun.stringWidth(heading) - Bun.stringWidth(details) - 4;
    const rows = ["  " + bold + heading + reset + (gap > 1 ? " ".repeat(gap) + muted + details + reset : ""), rule, ...visible, rule];
    const inputAt = rows.length;
    for (let i = 0; i < inputHeight; i++) {
      const value = inputLines[firstInput + i] || "";
      const placeholder = !this.input.length && this.pending ? muted + clip("Ask Tack…", inner) + reset : "";
      rows.push((i ? "   " : " " + accent + "❯" + reset + " ") + value + placeholder);
    }
    const outputHint = this.showToolOutput ? "Ctrl+O collapse" : "Ctrl+O expand";
    rows.push(rule, " " + muted + clip(this.status + "  ·  " + outputHint + (this.pending ? "   Enter send   Esc clear   ↑ history   PgUp/PgDn scroll   /exit quit" : "   Ctrl+C quit"), width - 1) + reset);
    stdout.write("\x1b[?25l\x1b[H" + rows.slice(0, height).map(line => line + "\x1b[K").join("\r\n")
      + (this.pending ? `\x1b[${Math.min(height, inputAt + cursorRow - firstInput + 1)};${Math.min(width, cursorCol + 4)}H\x1b[?25h` : ""));
  }
}
