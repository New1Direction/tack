import { PixelGrid } from "./pixels.ts";
import { type AnimState, type Scene, seeded } from "./state.ts";
import { Pin } from "./tack.ts";
import { logoTargets } from "./targets.ts";

type Random = () => number;

class Fire {
  heat: Uint8Array;
  private next: Uint8Array;
  private logo: number[];
  constructor(g: PixelGrid) {
    this.heat = new Uint8Array(g.data.length);
    this.next = new Uint8Array(g.data.length);
    this.logo = logoTargets(g).map(([x, y]) => y * g.w + x);
  }
  advance(s: AnimState, g: PixelGrid, doneFrame: number, now: number, rng: Random) {
    const { w, h } = g, bottom = (h - 1) * w, heat = this.heat, next = this.next;
    const flare = s.last_tool_start !== null && now - s.last_tool_start < 200;
    for (let x = 0; x < w; x++) {
      heat[bottom + x] = s.phase === "Done" ? 0 : flare ? 36 : s.phase === "Thinking" ? 20 + Math.floor(rng() * 6) : s.phase === "ToolStart" ? 10 : 36;
    }
    next.set(heat); // unhit cells retain their intensity between propagation steps
    for (let y = h - 1; y > 0; y--) for (let x = 0; x < w; x++) {
      const r = Math.floor(rng() * 4), dest = x - r + 1;
      if (dest >= 0 && dest < w) next[(y - 1) * w + dest] = Math.max(0, heat[y * w + x]! - (r & 1));
    }
    if (s.phase === "Done" && doneFrame >= 12) for (const j of this.logo) next[j] = 36;
    this.heat = next; this.next = heat;
  }
}

// History-dependent physics lives in the frame. Painting a prepared frame consumes
// no events, advances no clocks and returns the same pixels on every repaint.
export class SceneFrame {
  readonly grid: PixelGrid;
  readonly pin?: Pin;
  readonly fire?: Fire;
  private readonly rng: Random;
  index = -1;
  constructor(scene: Scene, w: number, rows: number, seed = 42) {
    const g = this.grid = new PixelGrid(w, rows);
    this.rng = seeded(seed);
    if (scene === "tack") this.pin = new Pin(new Float32Array(g.data.length));
    if (scene === "fire") this.fire = new Fire(g);
  }
  advance(s: AnimState, now: number, slam: boolean) {
    this.index++;
    const doneFrame = Math.max(0, Math.round((now - s.phase_started_at) * .03));
    this.pin?.advance(s, this.index, doneFrame, slam, this.rng);
    this.fire?.advance(s, this.grid, doneFrame, now, this.rng);
  }
}

export function render(frame: SceneFrame, grid: PixelGrid) {
  if (frame.pin) frame.pin.paint(grid, frame.index);
  else if (frame.fire) {
    const heat = frame.fire.heat;
    for (let i = 0; i < heat.length; i++) grid.data[i] = heat[i]! / 36;
  }
}
