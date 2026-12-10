import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { config, firstLaunch } from "../src/anim/config.ts";
import { Status } from "../src/anim/display.ts";
import { CellDiff, colorMode, PixelGrid, step } from "../src/anim/pixels.ts";
import { render, SceneFrame } from "../src/anim/scenes.ts";
import { atTime, initialState, reduce } from "../src/anim/state.ts";

test("events count attempted tools, preserve failure detail, and freeze elapsed on Done", () => {
  const initial = initialState("fix tests", 1000);
  let s = reduce(initial, { type: "ToolStart", name: "read", args_short: "test.ts" }, 1150);
  expect(s).toMatchObject({ phase: "ToolStart", tool_calls: 1, elapsed: 150, label: "read test.ts", last_tool_start: 1150 });
  s = reduce(s, { type: "SubagentCount", n: 5 }, 1200);
  expect(s.active_agents).toBe(6);
  s = reduce(s, { type: "ToolEnd", ok: false }, 1210);
  expect(s.phase).toBe("Failed");
  s = reduce(s, { type: "Failed", msg: "test failed" }, 1220);
  expect(s.label).toBe("test failed");
  s = reduce(s, { type: "ToolStart", name: "edit", args_short: "test.ts" }, 1300);
  s = reduce(s, { type: "ToolEnd", ok: true }, 1500);
  expect(s.phase).toBe("Thinking");
  s = reduce(s, { type: "Done" }, 1600);
  expect(atTime(s, 5000)).toMatchObject({ elapsed: 600, tool_calls: 2, phase_started_at: 1600 });
  expect(initial).toEqual(initialState("fix tests", 1000));
});

test("streaming batches simultaneous deltas and smooths samples with alpha 0.15", () => {
  let s = reduce(initialState("", 0), { type: "Streaming", tokens_delta: 3 }, 0);
  s = reduce(s, { type: "Streaming", tokens_delta: 2 }, 100);
  expect(s.tok_per_sec).toBe(50);
  s = reduce(s, { type: "Streaming", tokens_delta: 10 }, 200);
  expect(s.tok_per_sec).toBe(57.5);
  expect(reduce(s, { type: "Thinking" }, 250).tok_per_sec).toBe(0);
});

test("quadrants rotate clockwise, changed digits flip for four frames and reduced motion is static", () => {
  const status = new Status("truecolor");
  const draw = (s: ReturnType<typeof initialState>, f: number, still = false) => Bun.stripANSI(status.draw(s, f, still));
  const s = initialState("", 0);
  expect(draw(s, 0)).toBe("▘ 0 calls 0s");
  expect(draw(s, 5)).toStartWith("▝");
  const tool = reduce(s, { type: "ToolStart", name: "read", args_short: "" }, 200);
  expect(draw(tool, 6)).toBe("▗ ▀ calls 0s");
  expect(draw(tool, 8)).toBe("▗ ▄ calls 0s");
  expect(draw(tool, 10)).toBe("▖ 1 calls 0s");
  expect(draw(reduce(tool, { type: "SubagentCount", n: 5 }, 300), 10)).toStartWith("█");
  expect(draw(tool, 12, true)).toBe("▘ 1 calls 0s");
});

test("diff clears stale pixels, repaints palette changes and preserves default half-cell backgrounds", () => {
  const g = new PixelGrid(2, 1), diff = new CellDiff(2, 1, "truecolor");
  expect(diff.draw(g, false, 1)).toBe("");
  g.data[2] = 1;
  expect(diff.draw(g, false, 1)).toContain("38;2;239;254;255m");
  expect(diff.draw(g, false, 1)).toBe("");
  expect(diff.draw(g, true, 1)).toContain("255;240;238");
  g.data.fill(0);
  expect(diff.draw(g, false, 1)).toContain("\x1b[1;1H ");
  expect(step(.039)).toBe(0);
  expect(colorMode(true, { NO_COLOR: "", COLORTERM: "truecolor" })).toBe("plain");
  expect(colorMode(false, {})).toBe("plain");
  expect(colorMode(true, { COLORTERM: "24bit" })).toBe("truecolor");
  expect(colorMode(true, {})).toBe("256");
});

test("first launch is claimed once and TACK_ANIM overrides the user configuration", () => {
  const root = mkdtempSync(join(tmpdir(), "tack-config-"));
  const env = { XDG_CONFIG_HOME: root };
  const defaults = config(env);
  expect(defaults.mode).toBe("full");
  expect(firstLaunch(defaults.dir)).toBe(true);
  expect(firstLaunch(defaults.dir)).toBe(false);
  writeFileSync(join(defaults.dir, "config.json"), JSON.stringify({ anim: { scene: "fire", mode: "minimal", reducedMotion: true } }));
  expect(config({ ...env, TACK_ANIM: "off" })).toMatchObject({ scene: "fire", mode: "off", reducedMotion: true });
  writeFileSync(join(defaults.dir, "config.json"), "{");
  expect(config(env).mode).toBe("off");
  writeFileSync(join(defaults.dir, "config.json"), '{"anim":{"mode":"typo","scene":"retired"}}');
  expect(config(env)).toMatchObject({ mode: "off", scene: undefined });
});

for (const scene of ["tack", "fire"] as const) {
  test(`${scene} frame 90, seed 42, 136 by 60 pixels`, () => {
    let s = initialState("Fix the failing test", 0);
    const frame = new SceneFrame(scene, 136, 30, 42);
    for (let i = 0; i <= 90; i++) {
      if (i === 54) s = reduce(s, { type: "ToolStart", name: "read_file", args_short: "src/auth.rs" }, i * 1000 / 30);
      if (i === 90) s = reduce(s, { type: "Streaming", tokens_delta: 3 }, 3000);
      frame.advance(s, i * 1000 / 30, true);
    }
    const pixels = new PixelGrid(136, 30);
    render(frame, pixels);
    const rows = Array.from({ length: pixels.h }, (_, y) =>
      Array.from(pixels.data.subarray(y * pixels.w, (y + 1) * pixels.w), n => " .:-=+*#@"[step(n)]).join("").trimEnd());
    expect(rows.join("\n")).toMatchSnapshot();
    render(frame, frame.grid);
    expect(frame.grid.data).toEqual(pixels.data);
  });
}

test("long-run slam lands once and settles while a short completion holds position", () => {
  const f = new SceneFrame("tack", 136, 30), s = reduce(initialState("", 0), { type: "Done" }, 31_000);
  f.advance(s, 31_000, false);
  expect(f.pin!.ty).toBe(0);
  for (let i = 0; i < 120; i++) f.advance(s, 31_000 + i * 1000 / 30, true);
  expect(f.pin).toMatchObject({ ty: -.32, speed: 0, shakeX: 0, shakeY: 0 });
  expect(f.pin!.sparks).toHaveLength(80);
  expect(f.pin!.sparks.every(p => p.life === 0)).toBe(true);
});

test("fire flares for six frames and reignites the logo twelve frames after Done", () => {
  let s = reduce(initialState("", 0), { type: "ToolStart", name: "edit", args_short: "a" }, 0);
  const frame = new SceneFrame("fire", 136, 30);
  for (let i = 0; i <= 6; i++) {
    frame.advance(s, i * 1000 / 30, true);
    expect(frame.fire!.heat.at(-1)).toBe(i < 6 ? 36 : 10);
  }
  s = reduce(s, { type: "Done" }, 1000);
  for (let i = 0; i <= 12; i++) frame.advance(s, 1000 + i * 1000 / 30, true);
  expect(frame.fire!.heat.at(-1)).toBe(0);
  expect(frame.fire!.heat.subarray(26 * 136, 33 * 136)).toContain(36);
});

test("demo writes a plain status on a pipe and exits on q without credentials", async () => {
  const proc = Bun.spawn(["bun", join(import.meta.dir, "../src/index.ts"), "--demo", "fire"], {
    env: { ...process.env, XDG_CONFIG_HOME: mkdtempSync(join(tmpdir(), "tack-demo-")) },
    stdin: "pipe", stdout: "pipe", stderr: "pipe",
  });
  proc.stdin.write("q");
  proc.stdin.end();
  const [output, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
  expect(code).toBe(0);
  expect(output).toContain("0 calls 0s");
  expect(output).not.toContain("\x1b");
});
