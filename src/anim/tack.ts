import { PixelGrid } from "./pixels.ts";
import type { AnimState } from "./state.ts";

type Random = () => number;
function model() {
  const data: number[] = [];
  function surface(r0: number, r1: number, y0: number, y1: number, cap = 0) {
    const steps = Math.ceil(70 * Math.max(Math.abs(y1 - y0), Math.abs(r1 - r0)));
    const slope = cap ? 0 : (r1 - r0) / (y1 - y0);
    const norm = 1 / Math.hypot(1, slope);
    for (let i = 0; i <= steps; i++) {
      const r = r0 + (r1 - r0) * i / steps, y = y0 + (y1 - y0) * i / steps - 0.1;
      const n = Math.max(16, Math.round(r * 140));
      for (let j = 0; j < n; j++) {
        const t = (j + 0.5 * (i % 2)) * 2 * Math.PI / n, c = Math.cos(t), s = Math.sin(t);
        data.push(r * c, y, r * s, cap ? 0 : c * norm, cap || -slope * norm, cap ? 0 : s * norm);
      }
    }
  }
  surface(0, .75, 1.25, 1.25, 1); surface(.75, .75, .95, 1.25); surface(.3, .75, .95, .95, -1);
  surface(.2, .3, .4, .95); surface(.2, .5, .4, .4, 1); surface(.5, .5, .3, .4);
  surface(.06, .5, .3, .3, -1); surface(.05, .05, -.75, .3); surface(0, .05, -1.05, -.75);
  return new Float32Array(data);
}
let points: Float32Array | undefined;
const ll = Math.hypot(.5, .7, .6), lx = -.5 / ll, ly = .7 / ll, lz = -.6 / ll;
const hl = Math.hypot(lx, ly, lz - 1), hx = lx / hl, hy = ly / hl, hz = (lz - 1) / hl;
const specular = Float32Array.from({ length: 1025 }, (_, i) => .8 * (i / 1024) ** 28);
type Spark = { x: number; y: number; z: number; vx: number; vy: number; vz: number; life: number };

export class Pin {
  angle = 0; speed = .04; tilt = .42; ty = 0; vy = 0; landed = -1; shakeX = 0; shakeY = 0;
  sparks: Spark[] = [];
  constructor(readonly depth: Float32Array) { points ??= model(); }

  advance(s: AnimState, frame: number, doneFrame: number, slam: boolean, rng: Random) {
    if (s.phase !== "Done") {
      const target = s.phase === "Failed" ? .32 : s.phase === "Streaming" ? .20 : s.phase === "ToolStart" ? .10 : .04;
      this.speed += .06 * (target - this.speed);
      this.tilt = .42 + .12 * Math.sin(frame * .03);
    } else if (!slam) return;
    else if (doneFrame < 21) {
      this.ty += (.6 - this.ty) * .12;
      this.speed *= .92;
      this.tilt += (.22 - this.tilt) * .12;
    } else if (this.landed < 0) {
      this.vy -= .03; this.ty += this.vy;
      if (this.ty <= -.32) {
        this.ty = -.32; this.speed = 0; this.landed = frame;
        for (let i = 0; i < 80; i++) {
          const a = rng() * 2 * Math.PI, speed = .03 + rng() * .09;
          this.sparks.push({ x: 0, y: -1.2, z: -1.15 * Math.sin(this.tilt), vx: Math.cos(a) * speed, vy: .05 + rng() * .13, vz: Math.sin(a) * speed, life: 1 });
        }
      }
    }
    this.angle += this.speed;
    if (this.landed >= 0) {
      const shake = 7 * .86 ** (frame - this.landed);
      this.shakeX = shake < .5 ? 0 : Math.round((2 * rng() - 1) * shake);
      this.shakeY = shake < 1 ? 0 : 2 * Math.round((2 * rng() - 1) * shake / 2);
      for (const p of this.sparks) {
        if (!p.life) continue;
        p.x += p.vx; p.y += p.vy; p.z += p.vz; p.vy -= .008;
        if (p.y < -1.2) { p.y = -1.2; p.vy *= -.4; }
        p.life = Math.max(0, p.life - .025);
      }
    }
  }

  paint(g: PixelGrid, frame: number) {
    const { w, h, scale, data } = g, k = 80 * scale, ox = w / 2 + this.shakeX, oy = h / 2 + this.shakeY;
    const ca = Math.cos(this.angle), sa = Math.sin(this.angle), cb = Math.cos(this.tilt), sb = Math.sin(this.tilt);
    const depth = this.depth, pts = points!;
    data.fill(0); depth.fill(0);
    for (let i = 0; i < pts.length; i += 6) {
      const x = pts[i]!, y = pts[i + 1]!, z = pts[i + 2]!, za = -sa * x + ca * z;
      const wy = cb * y - sb * za + this.ty;
      if (wy < -1.2) continue;
      const iz = 1 / (4.2 + sb * y + cb * za);
      const sx = Math.round(ox + (ca * x + sa * z) * k * iz), sy = Math.round(oy - (wy + .1) * k * iz);
      if (sx < 0 || sx >= w || sy < 0 || sy >= h) continue;
      const j = sy * w + sx;
      if (iz <= depth[j]!) continue;
      depth[j] = iz;
      const nx = pts[i + 3]!, ny = pts[i + 4]!, nz = pts[i + 5]!, na = -sa * nx + ca * nz;
      const a = ca * nx + sa * nz, b = cb * ny - sb * na, c = sb * ny + cb * na;
      const half = Math.max(0, Math.min(1024, Math.round((a * hx + b * hy + c * hz) * 1024)));
      data[j] = Math.min(1, .07 + .68 * Math.max(0, a * lx + b * ly + c * lz) + specular[half]!);
    }
    function ring(radius: number, brightness: number, dots: number) {
      for (let i = 0; i < dots; i++) {
        const a = 2 * Math.PI * i / dots, z = 4.2 + radius * Math.sin(a);
        if (z <= .1) continue;
        const x = Math.round(ox + radius * Math.cos(a) * k / z), y = Math.round(oy + 1.1 * k / z);
        if (x >= 0 && x < w && y >= 0 && y < h && !depth[y * w + x]) data[y * w + x] = brightness;
      }
    }
    ring(1.7, .1, 64);
    if (this.landed < 0) return;
    const r = (frame - this.landed + 1) * .11;
    if (r < 4.6) { ring(r, 1 - r / 4.6, 240); ring(.72 * r, (1 - r / 4.6) * .5, 160); }
    for (const p of this.sparks) if (p.life > .04) {
      const z = 4.2 + p.z;
      if (z > .1) g.dot(ox + p.x * k / z, oy - (p.y + .1) * k / z, p.life);
    }
  }
}
