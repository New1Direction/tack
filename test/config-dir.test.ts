import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { migrateConfig } from "../src/config-migrate.ts";
import { ExecutionLog } from "../src/log.ts";
import { configDir, privateDirs } from "../src/paths.ts";
import { hasSandbox } from "./host.ts";
import { detectSandboxKind, type SandboxSpec } from "../src/sandbox.ts";
import { ToolRuntime } from "../src/tools.ts";
import { tmpWorkspace } from "./helpers.ts";

const saved = { HOME: process.env.HOME, TACK_CONFIG_DIR: process.env.TACK_CONFIG_DIR, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME };
let home = "";
beforeEach(() => {
  // A synthetic home with the default layout: no TACK_CONFIG_DIR, no XDG_CONFIG_HOME.
  home = tmpWorkspace("tack-home-");
  process.env.HOME = home;
  delete process.env.TACK_CONFIG_DIR;
  delete process.env.XDG_CONFIG_HOME;
});
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
});

test("the config directory is ~/.config/tack, and both it and the old name are private", () => {
  expect(configDir()).toBe(join(home, ".config", "tack"));
  const dirs = privateDirs();
  expect(dirs.some(d => d.endsWith(join(".config", "tack")))).toBe(true);
  expect(dirs.some(d => d.endsWith(join(".config", "minimal-harness")))).toBe(true);
});

for (const mode of ["workspace", "log"] as const) {
  test.skipIf(!hasSandbox)(`~/.config/tack/anthropic-key cannot be read from inside the sandbox (${mode})`, async () => {
    // Arrange
    const key = join(home, ".config", "tack", "anthropic-key");
    mkdirSync(join(home, ".config", "tack"), { recursive: true, mode: 0o700 });
    writeFileSync(key, "sk-ant-fixture-not-a-key\n", { mode: 0o600 });
    const ws = tmpWorkspace();
    writeFileSync(join(ws, "notes.txt"), "readable-control\n");
    writeFileSync(join(home, "notes.txt"), "private-control\n");
    const log = new ExecutionLog(join(ws, "run", "log"));
    const sandbox: SandboxSpec = { workspace: ws, logDir: log.dir, mode, kind: detectSandboxKind(), network: false };
    const rt = new ToolRuntime({ workspace: ws, sandbox, log, bashTimeoutMs: 5000, maxResultChars: 4096, maxCaptureBytes: 16384 });
    const call = (name: string, args: Record<string, unknown>) => rt.execute({ id: "k", name, arguments: args });

    // Act
    const control = await call("bash", { command: "cat notes.txt" });
    const outside = await call("bash", { command: `cat '${join(home, "notes.txt")}'` });
    const viaCat = await call("bash", { command: `cat ~/.config/tack/anthropic-key; cat '${key}'; cp '${key}' "$TMPDIR/k" && cat "$TMPDIR/k"` });
    const viaList = await call("bash", { command: `ls -la '${join(home, ".config", "tack")}'` });
    const viaRead = await call("read", { path: key });

    // Assert
    expect(control.content).toContain("readable-control");
    expect(outside.content).not.toContain("private-control");
    expect(viaCat.content).not.toContain("sk-ant-fixture");
    expect(viaList.content).not.toContain("anthropic-key");
    expect(viaRead.is_error).toBe(true);
    expect(JSON.stringify(log.path ? readFileSync(log.path, "utf8") : "")).not.toContain("sk-ant-fixture");
    expect(statSync(key).mode & 0o777).toBe(0o600);
  });
}

test("the first run moves state from ~/.config/minimal-harness, keeping modes and never overwriting", () => {
  // Arrange
  const legacy = join(home, ".config", "minimal-harness"), dir = join(home, ".config", "tack");
  mkdirSync(join(legacy, "receipts"), { recursive: true, mode: 0o700 });
  writeFileSync(join(legacy, "chatgpt.json"), "{}", { mode: 0o600 });
  writeFileSync(join(legacy, "receipts", "r1"), "receipt", { mode: 0o600 });
  writeFileSync(join(legacy, "host.json"), "old", { mode: 0o600 });
  mkdirSync(dir, { recursive: true, mode: 0o755 });
  writeFileSync(join(dir, "host.json"), "new", { mode: 0o600 });
  writeFileSync(join(dir, "anthropic-key"), "k", { mode: 0o600 });

  // Act
  const moved = migrateConfig();

  // Assert
  expect(moved.sort()).toEqual(["chatgpt.json", "receipts"]);
  expect(statSync(join(dir, "chatgpt.json")).mode & 0o777).toBe(0o600);
  expect(readFileSync(join(dir, "receipts", "r1"), "utf8")).toBe("receipt");
  expect(readFileSync(join(dir, "host.json"), "utf8")).toBe("new");
  expect(readFileSync(join(legacy, "host.json"), "utf8")).toBe("old");
  expect(statSync(dir).mode & 0o777).toBe(0o700);
  expect(statSync(join(dir, "anthropic-key")).mode & 0o777).toBe(0o600);
  expect(migrateConfig()).toEqual([]);
});

test("an emptied old directory is removed; TACK_CONFIG_DIR skips the move", () => {
  const legacy = join(home, ".config", "minimal-harness");
  mkdirSync(legacy, { recursive: true });
  writeFileSync(join(legacy, "chatgpt.json"), "{}", { mode: 0o600 });
  process.env.TACK_CONFIG_DIR = tmpWorkspace("tack-cfg-");
  expect(migrateConfig()).toEqual([]);
  expect(existsSync(join(legacy, "chatgpt.json"))).toBe(true);
  delete process.env.TACK_CONFIG_DIR;
  expect(migrateConfig()).toEqual(["chatgpt.json"]);
  expect(existsSync(legacy)).toBe(false);
});
