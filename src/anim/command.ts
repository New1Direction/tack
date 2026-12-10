import { writeSync } from "node:fs";
import { frameClock } from "./clock.ts";
import { config } from "./config.ts";
import { SceneDisplay, Status, terminalColor } from "./display.ts";
import { packet, synchronized } from "./pixels.ts";
import { atTime, initialState, reduce, type AnimEvent } from "./state.ts";

// Positional tasks share the chat's state stream. Progress goes to stderr so
// command substitution and pipelines receive just the answer on stdout.
export class CommandProgress {
  private readonly tty = !!process.stderr.isTTY && !!process.stdout.isTTY;
  private readonly color = this.tty ? terminalColor() : "plain";
  private readonly status = new Status(this.color);
  private readonly settings = this.tty ? config() : undefined;
  private readonly sync = this.tty && synchronized(process.env);
  private readonly still = this.color === "plain" || this.settings?.reducedMotion || this.settings?.mode === "off";
  private state: ReturnType<typeof initialState>;
  private previous = "";
  private stopClock?: () => void;

  constructor(prompt: string, now: number) {
    this.state = initialState(prompt, now);
    if (this.tty) {
      this.stopClock = frameClock(() => this.draw(), this.still ? 1000 : 1000 / 30);
      process.once("exit", this.close);
    }
  }
  event(e: AnimEvent) {
    this.state = reduce(this.state, e, performance.now());
    this.draw();
  }
  message(text: string) {
    process.stderr.write((this.tty && this.previous ? "\r\x1b[K" : "") + text + "\n");
    if (this.tty) this.previous = "";
  }
  private draw() {
    const now = performance.now();
    const s = atTime(this.state, now);
    let text = this.status.draw(s, Math.floor((now - s.run_started_at) * .03), !!this.still || s.phase === "Done");
    if (this.tty && Bun.stringWidth(text) > process.stderr.columns) text = Bun.stripANSI(text).slice(0, process.stderr.columns);
    if (text !== this.previous) {
      this.previous = text;
      process.stderr.write(this.tty ? packet("\x1b[?25l\r" + text + "\x1b[K", this.sync) : text + "\n");
    }
  }
  close = () => {
    if (!this.stopClock) return;
    this.stopClock();
    this.stopClock = undefined;
    process.off("exit", this.close);
    writeSync(2, (this.previous ? "\r\x1b[K" : "") + "\x1b[?25h");
    this.previous = "";
  };

  async landing() {
    const out = process.stdout;
    if (!this.tty || this.color === "plain" || this.settings?.mode !== "full" || this.state.elapsed <= 30_000 || out.columns < 60 || out.rows < 20) return;
    const display = new SceneDisplay();
    const w = out.columns, rows = Math.min(12, Math.floor(out.rows / 2));
    // Reserve space below the reply and save that origin. Absolute addresses in
    // the shared diff become offsets from the saved cursor for this inline view.
    out.write("\n".repeat(rows) + `\x1b[${rows}A\r\x1b7\x1b[?25l`);
    const restore = () => writeSync(1, `\x1b8\x1b[${rows}B\r\x1b[0m\x1b[?25h`);
    process.once("exit", restore);
    try {
      const start = performance.now();
      do {
        if (w !== out.columns || out.rows < 20) break;
        const now = performance.now();
        const pixels = display.draw("tack", this.state, now, w, rows, 1, this.color, !!this.still, true);
        const relative = pixels.replace(/\x1b\[(\d+);(\d+)H/g, (_, y, x) =>
          "\x1b8" + (Number(y) > 1 ? `\x1b[${Number(y) - 1}B` : "") + `\x1b[${x}G`);
        if (relative) out.write(packet(relative, this.sync));
        if (this.still || now - start >= 2600) break;
        await Bun.sleep(1000 / 30);
      } while (true);
    } finally {
      process.off("exit", restore);
      restore();
    }
  }
}
