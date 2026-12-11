/** Recovering runs that used extensions: reuse saved results, halt on unknown outcomes, refuse changed copies. */
import { expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { counter, logOf, runDirOf, startMock, tack, TASK, workspace } from "./durable-harness.ts";
import { hasLoopback, hasSandbox } from "./host.ts";

// Extensions only load with the OS sandbox, so these need it.
const ts = hasLoopback && hasSandbox ? test : test.skip;
const SLOW = 120_000;

/** An extension tool that increments a counter in the workspace: an effect Tack knows nothing about. */
const BUMP = `
import { existsSync, readFileSync, writeFileSync } from "node:fs";
await Bun.stdin.text();
const n = existsSync("counters/X") ? Number(readFileSync("counters/X", "utf8")) : 0;
writeFileSync("counters/X", String(n + 1));
console.log(JSON.stringify({ text: "bumped to " + (n + 1), is_error: false }));
`;

function config(): string {
  const dir = mkdtempSync(join(tmpdir(), "tack-ext-recover-"));
  const ext = join(dir, "extensions", "bump");
  mkdirSync(ext, { recursive: true });
  writeFileSync(join(ext, "main.js"), BUMP);
  writeFileSync(join(ext, "extension.json"), JSON.stringify({
    name: "bump", command: [process.execPath, "./main.js"],
    tools: [{ name: "bump", description: "Increments counter X", input_schema: { type: "object", properties: {} } }],
  }));
  return dir;
}

const SCRIPT = [[{ name: "bump", input: {} }], [{ name: "read", input: { path: "notes.txt" } }]];

/** A run killed at `crashAt`, with a recover function that uses the same config folder. */
async function crashed(crashAt: string, extra: string[] = []) {
  const cfg = config();
  const ws = workspace();
  const mock = startMock(SCRIPT);
  const env = (more: Record<string, string> = {}) =>
    ({ ...process.env, ANTHROPIC_API_KEY: "k", ANTHROPIC_BASE_URL: mock.url, TACK_CONFIG_DIR: cfg, ...more });
  const base = ["--provider", "claude-api", "--model", "claude-sonnet-5-5", "--price", "3,15", "-w", ws];
  const p = await tack([...base, ...extra, TASK], env({ TACK_CRASH_AT: crashAt }), ws);
  expect(p.signal).toBe("SIGKILL");
  return { cfg, ws, mock, recover: (more: string[] = []) => tack(["recover", "last", "-w", ws, ...more], env(), ws) };
}

ts("an extension call whose result was saved is reused, not run again", async () => {
  const c = await crashed("tool.after-done:1");
  expect(counter(c.ws, "X")).toBe(1);
  const p = await c.recover();
  c.mock.stop();
  expect(p.stderr).not.toContain("can't");
  expect(p.code).toBe(0);
  expect(counter(c.ws, "X")).toBe(1);
  expect(logOf(c.ws).find((e) => e.event === "recovery")!.reused).toContain("t1.c0");
}, SLOW);

ts("an extension call that may have taken effect halts, even with --on-unknown skip, until the person resolves it", async () => {
  const c = await crashed("tool.before-done:1", ["--on-unknown", "skip"]);
  expect(counter(c.ws, "X")).toBe(1);
  const first = await c.recover();
  const second = await c.recover();
  expect(first.code).toBe(3);
  expect(first.stderr).toContain("bump is an extension tool; nothing is known about its effects");
  expect(second.code).toBe(3);
  const resolved = await c.recover(["--resolve", "t1.c0=skip"]);
  c.mock.stop();
  expect(resolved.code).toBe(0);
  expect(counter(c.ws, "X")).toBe(1);
}, SLOW);

ts("recovery runs the run folder's copy: a changed live extension is ignored, a changed copy halts", async () => {
  // The live copy changing after the crash doesn't matter: recovery never loads it.
  const a = await crashed("tool.after-done:1");
  writeFileSync(join(a.cfg, "extensions", "bump", "main.js"), BUMP.replace("n + 1", "n + 100"));
  const ok = await a.recover();
  a.mock.stop();
  expect(ok.code).toBe(0);
  expect(counter(a.ws, "X")).toBe(1);

  // The run folder's copy changing does: the run's own extension is no longer the one it recorded.
  const b = await crashed("tool.after-done:1");
  const copy = join(runDirOf(b.ws), "extensions", "bump", "main.js");
  chmodSync(copy, statSync(copy).mode | 0o200);
  writeFileSync(copy, BUMP.replace("n + 1", "n + 100"));
  const halted = await b.recover();
  b.mock.stop();
  expect(halted.code).toBe(3);
  expect(halted.stderr).toContain("extension bump: its files changed since the run started");
  expect(readdirSync(join(runDirOf(b.ws), "extensions"))).toEqual(["bump"]);
}, SLOW);
