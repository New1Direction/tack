import { logo } from "./state.ts";
import type { PixelGrid } from "./pixels.ts";

export type Point = [number, number];

export function logoTargets(g: PixelGrid): Point[] {
  const k = Math.max(1, Math.round(2 * g.scale));
  const ox = Math.floor((g.w - 23 * k) / 2), oy = Math.floor((g.h - 6 * k) / 2);
  const pts: Point[] = [];
  logo.forEach((line, row) => Array.from(line).forEach((ch, col) => {
    for (let half = 0; half < 2; half++) {
      if (ch !== "█" && ch !== (half ? "▄" : "▀")) continue;
      for (let y = 0; y < k; y++) for (let x = 0; x < k; x++) pts.push([ox + col * k + x, oy + (2 * row + half) * k + y]);
    }
  }));
  return pts;
}
