import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Scene } from "./state.ts";

export type Mode = "off" | "minimal" | "full";
export interface Config { mode: Mode; scene?: Scene; reducedMotion: boolean; dir: string }
export function config(env = process.env): Config {
  const dir = join(env.XDG_CONFIG_HOME || join(homedir(), ".config"), "tack");
  let anim: Record<string, unknown> = {};
  try { anim = JSON.parse(readFileSync(join(dir, "config.json"), "utf8")).anim || {}; }
  catch (e) {
    // A display preference must never prevent a coding session from starting.
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") anim = { mode: "off" };
  }
  const mode = env.TACK_ANIM ?? anim.mode ?? "full";
  const scene = anim.scene;
  return {
    mode: mode === "full" || mode === "minimal" ? mode : "off",
    scene: scene === "tack" || scene === "fire" || scene === "status" ? scene : undefined,
    reducedMotion: anim.reducedMotion === true,
    dir,
  };
}
export function firstLaunch(dir: string): boolean {
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "welcomed"), "", { flag: "wx" });
    return true;
  } catch { return false; }
}
