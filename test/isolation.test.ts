import { expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { configDir } from "../src/paths.ts";
import { TEST_CONFIG } from "./helpers.ts";
import { fingerprint, REAL_CONFIG_DIRS } from "./setup.ts";

const temp = realpathSync(tmpdir());
const inTemp = (p: string) => realpathSync(p).startsWith(temp);

test("the whole run uses a temporary home, never the real one", () => {
  expect(process.env.HOME).not.toBe(homedir());
  for (const v of ["HOME", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "TACK_CONFIG_DIR"]) {
    expect(inTemp(process.env[v]!)).toBe(true);
  }
  for (const dir of [configDir(), TEST_CONFIG]) {
    expect(REAL_CONFIG_DIRS).not.toContain(dir);
    expect(inTemp(dir)).toBe(true);
  }
});

test("child processes get the temporary home, however they are started", async () => {
  const { execSync, spawnSync } = await import("node:child_process");
  const script = 'printf "%s|%s" "$HOME" "$XDG_CONFIG_HOME"';
  const want = `${process.env.HOME}|${process.env.XDG_CONFIG_HOME}`;
  const p = Bun.spawn(["sh", "-c", script], { stdout: "pipe" });
  for (const got of [
    Bun.spawnSync(["sh", "-c", script]).stdout.toString(),
    Bun.spawnSync({ cmd: ["sh", "-c", script] }).stdout.toString(),
    await new Response(p.stdout).text(),
    spawnSync("sh", ["-c", script]).stdout.toString(),
    execSync(script).toString(),
    await Bun.$`sh -c ${script}`.text(),
  ]) expect(got).toBe(want);
});

/** os.homedir() ignores HOME in Bun, so each use would reach the real home. Only these are allowed. */
const ALLOWED_HOMEDIR = new Set([
  "src/paths.ts",    // configHome() falls back to it only when HOME is unset; homePaths() lists homes to protect
  "src/tui/chat.ts", // shortens the displayed workspace path to ~
  "test/setup.ts",   // reads the real home once, to fingerprint the real config
  "test/isolation.test.ts",
]);

test("no other code calls os.homedir()", () => {
  const offenders: string[] = [];
  const scan = (dir: string) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = `${dir}/${e.name}`;
      if (e.isDirectory()) scan(p);
      else if (/\.tsx?$/.test(e.name) && !ALLOWED_HOMEDIR.has(p) && /\bhomedir\s*\(/.test(readFileSync(p, "utf8"))) offenders.push(p);
    }
  };
  for (const dir of ["src", "test", "eval", "scripts"]) {
    try { scan(dir); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; }
  }
  expect(offenders).toEqual([]);
});

test("the config fingerprint notices an added, changed or removed file", () => {
  const dir = mkdtempSync(join(process.env.HOME!, "fp-"));
  writeFileSync(join(dir, "key"), "a");
  const before = fingerprint(dir);
  expect(fingerprint(dir)).toEqual(before);
  writeFileSync(join(dir, "key"), "ab");
  expect(fingerprint(dir)).not.toEqual(before);
  writeFileSync(join(dir, "receipt"), "");
  expect(fingerprint(dir).length).toBe(before.length + 1);
  expect(fingerprint(join(dir, "missing"))).toEqual([]);
});
