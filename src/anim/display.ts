import { CellDiff, colorMode, gridLines, ink, type Color } from "./pixels.ts";
import { render, SceneFrame } from "./scenes.ts";
import { type AnimState, type Scene } from "./state.ts";

class Digits {
  private digits = "";
  private changes: number[] = [];
  format(n: number, f: number, animate: boolean) {
    const digits = String(n);
    // Align by significance so crossing 9 -> 10 also flips the units position.
    let out = "";
    for (let i = 0; i < digits.length; i++) {
      const j = digits.length - 1 - i;
      if (this.digits && digits[i] !== this.digits[this.digits.length - 1 - j]) this.changes[j] = f;
      const age = f - (this.changes[j] ?? -10);
      out += animate && age < 4 ? (age < 2 ? "▀" : "▄") : digits[i];
    }
    this.digits = digits;
    return out;
  }
}
export class Status {
  private calls = new Digits();
  private seconds = new Digits();
  private rate = new Digits();
  private accent: string;
  private fail: string;
  private dim: string;
  constructor(private color: Color) {
    this.accent = ink("3ee6ff", color); this.fail = ink("ff6b5a", color); this.dim = ink("1f7584", color);
  }
  draw(s: AnimState, frame: number, staticFrame: boolean) {
    const groups = ["", "▘▝▗▖", "▀▐▄▌", "▜▟▙▛", "████"];
    const f = staticFrame ? 0 : frame;
    const quad = s.phase === "Done" ? "█" : groups[Math.min(4, s.active_agents)]![Math.floor(f / (s.phase === "Thinking" ? 5 : 3)) % 4];
    const animate = !staticFrame && this.color !== "plain";
    const v = s.phase === "Failed" ? this.fail : this.accent, label = s.phase === "Failed" ? this.fail : this.dim;
    const rate = s.phase === "Streaming" ? "  " + v + this.rate.format(Math.round(s.tok_per_sec), f, animate) + label + " tok/s" : "";
    return v + quad + " " + this.calls.format(s.tool_calls, f, animate) + label + " calls " + v + this.seconds.format(Math.floor(s.elapsed / 1000), f, animate) + label + "s" + rate + (this.color === "plain" ? "" : "\x1b[0m");
  }
}

/** Moves a scene to `now`; returns false when nothing changed since the last frame. */
function advanceFrame(f: SceneFrame, s: AnimState, now: number, staticFrame: boolean, slam: boolean): void {
  if (f.index < 0 && s.phase === "Done" && f.pin && slam) {
    // Reconstruct an already landed pin after resize or scrolling back into view.
    const age = Math.min(90, Math.floor((now - s.phase_started_at) * .03));
    for (let i = 0; i < age; i++) f.advance(s, s.phase_started_at + i * 1000 / 30, slam);
  }
  const poseTime = staticFrame && s.phase === "Done" ? s.phase_started_at + 3400 : now;
  if (staticFrame && s.phase === "Done" && f.pin && slam) {
    f.pin.ty = -.32;
    f.pin.speed = 0;
    f.pin.tilt = .22;
  } else if (staticFrame && f.fire) {
    // Render a representative still immediately, including when the source changes.
    for (let i = 0; i < f.grid.h * 2; i++) f.advance(s, poseTime, slam);
  } else f.advance(s, poseTime, slam);
  render(f, f.grid);
}

/** A scene drawn into a fixed screen region with absolute cursor moves. */
export class SceneDisplay {
  private frame?: SceneFrame;
  private diff?: CellDiff;
  private key = "";
  private tick = -1;
  private phase = "";
  clear() { this.key = ""; this.tick = -1; this.phase = ""; this.frame = undefined; this.diff = undefined; }
  draw(scene: Scene, s: AnimState, now: number, w: number, rows: number, row: number, color: Color, staticFrame: boolean, slam: boolean) {
    const key = [scene, w, rows, row, s.run_started_at].join("/");
    if (this.key !== key) {
      this.clear(); this.key = key;
      this.frame = new SceneFrame(scene, w, rows);
      this.diff = new CellDiff(w, rows, color);
    }
    const f = this.frame!, tick = Math.floor((now - s.run_started_at) * .03);
    if (this.phase === s.phase && (this.tick === tick || staticFrame)) return "";
    this.tick = tick; this.phase = s.phase;
    advanceFrame(f, s, now, staticFrame, slam);
    return this.diff!.draw(f.grid, s.phase === "Failed", row);
  }
}

/** The same scene as whole lines, for the line-based chat view. Repeats the last frame between ticks. */
export class SceneLines {
  private frame?: SceneFrame;
  private key = "";
  private tick = -1;
  private phase = "";
  private lines: string[] = [];
  draw(scene: Scene, s: AnimState, now: number, w: number, rows: number, color: Color, staticFrame: boolean, slam: boolean): string[] {
    const key = [scene, w, rows, s.run_started_at].join("/");
    if (this.key !== key) {
      this.key = key; this.tick = -1; this.phase = "";
      this.frame = new SceneFrame(scene, w, rows);
    }
    const tick = Math.floor((now - s.run_started_at) * .03);
    if (this.phase === s.phase && (this.tick === tick || staticFrame) && this.lines.length) return this.lines;
    this.tick = tick; this.phase = s.phase;
    advanceFrame(this.frame!, s, now, staticFrame, slam);
    this.lines = gridLines(this.frame!.grid, color, s.phase === "Failed");
    return this.lines;
  }
}

export const terminalColor = () => colorMode(!!process.stdout.isTTY, process.env);
