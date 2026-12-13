// Preloaded before every test file (bunfig.toml), locally and in CI.
//
// 1. The whole run gets a fresh temporary home: HOME, the XDG folders and TACK_CONFIG_DIR all point
//    inside it, and child processes inherit them. Code that derives a path from the environment can't
//    reach the real home. (Bun's os.homedir() keeps returning the real home, so tests must use
//    process.env.HOME; test/isolation.test.ts checks that src/ and test/ do.)
// 2. The person's real Tack config is fingerprinted before any test runs and compared after the last
//    one. Any file added, removed or changed there fails the run, whatever path a test took to get there.
import { afterAll } from "bun:test";
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

const realHome = homedir();
const realConfigHome = process.env.XDG_CONFIG_HOME || join(realHome, ".config");
/** Every place real Tack state can live: the current folder, the pre-rename one, and an override. */
export const REAL_CONFIG_DIRS = [...new Set([
  join(realConfigHome, "tack"),
  join(realConfigHome, "minimal-harness"),
  ...(process.env.TACK_CONFIG_DIR ? [process.env.TACK_CONFIG_DIR] : []),
])];

/** Path, type, size, mode and modification time of everything under `dir`, sorted. */
export function fingerprint(dir: string): string[] {
  const out: string[] = [];
  const walk = (p: string) => {
    let st;
    try { st = lstatSync(p); } catch { return; }
    out.push(`${p}\t${st.isDirectory() ? "d" : st.isSymbolicLink() ? "l" : "f"}\t${st.size}\t${st.mode}\t${st.mtimeMs}`);
    if (st.isDirectory()) for (const name of readdirSync(p).sort()) walk(join(p, name));
  };
  walk(dir);
  return out;
}

const before = new Map(REAL_CONFIG_DIRS.map((d) => [d, fingerprint(d)]));

const fakeHome = realpathSync(mkdtempSync(join(tmpdir(), "tack-test-home-")));
for (const sub of [".config/tack", ".cache", ".local/share", ".local/state"]) mkdirSync(join(fakeHome, sub), { recursive: true });
process.env.HOME = fakeHome;
process.env.XDG_CONFIG_HOME = join(fakeHome, ".config");
process.env.XDG_CACHE_HOME = join(fakeHome, ".cache");
process.env.XDG_DATA_HOME = join(fakeHome, ".local/share");
process.env.XDG_STATE_HOME = join(fakeHome, ".local/state");
process.env.TACK_CONFIG_DIR = join(fakeHome, ".config", "tack");
// Git reads identity and settings from HOME; keep commits made by tests working and repeatable.
process.env.GIT_CONFIG_NOSYSTEM = "1";
process.env.GIT_AUTHOR_NAME = process.env.GIT_COMMITTER_NAME = "tack-test";
process.env.GIT_AUTHOR_EMAIL = process.env.GIT_COMMITTER_EMAIL = "tack-test@example.invalid";

// Bun.spawn and Bun.spawnSync without an `env` pass the environment Bun started with, so a child would
// get the real HOME. (node:child_process and Bun.$ already pass the current one.) Default it here.
type SpawnArgs = [unknown, ...unknown[]];
const withCurrentEnv = (args: SpawnArgs): SpawnArgs => {
  const [first, second, ...rest] = args;
  if (Array.isArray(first)) {
    const opts = (second ?? {}) as { env?: unknown };
    return [first, { ...opts, env: opts.env ?? process.env }, ...rest];
  }
  const opts = first as { env?: unknown };
  return [{ ...opts, env: opts.env ?? process.env }, second, ...rest];
};
const bunSpawn = Bun.spawn as unknown as (...a: SpawnArgs) => unknown;
const bunSpawnSync = Bun.spawnSync as unknown as (...a: SpawnArgs) => unknown;
Object.assign(Bun, {
  spawn: (...a: SpawnArgs) => bunSpawn(...withCurrentEnv(a)),
  spawnSync: (...a: SpawnArgs) => bunSpawnSync(...withCurrentEnv(a)),
});

afterAll(() => {
  const changed: string[] = [];
  for (const [dir, was] of before) {
    const now = fingerprint(dir);
    const a = new Set(was), b = new Set(now);
    for (const line of was) if (!b.has(line)) changed.push(`before: ${line}`);
    for (const line of now) if (!a.has(line)) changed.push(`after:  ${line}`);
  }
  if (changed.length) {
    throw new Error(`Tests changed the real Tack config, which they must never touch:\n${changed.join("\n")}`);
  }
});
