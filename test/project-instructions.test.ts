import { expect, test } from "bun:test";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { instructionsSection, loadProjectInstructions, MAX_INSTRUCTION_BYTES } from "../src/project-instructions.ts";
import type { SandboxSpec } from "../src/sandbox.ts";
import { tmpWorkspace } from "./helpers.ts";

const specFor = (ws: string): SandboxSpec => ({ mode: "workspace", kind: null, workspace: ws, logDir: join(ws, ".harness", "runs", "r", "log"), network: false });

test("AGENTS.md and CLAUDE.md from the workspace root go into the prompt, in that order, with their hashes", () => {
  const ws = tmpWorkspace();
  writeFileSync(join(ws, "CLAUDE.md"), "Use tabs.\n");
  writeFileSync(join(ws, "AGENTS.md"), "Run bun test before finishing.\n");
  const p = loadProjectInstructions(ws, specFor(ws));
  expect(p.files.map(f => f.path)).toEqual(["AGENTS.md", "CLAUDE.md"]);
  expect(p.files[0]!.sha256).toMatch(/^[0-9a-f]{64}$/);
  const section = instructionsSection(p);
  expect(section.indexOf("Run bun test")).toBeLessThan(section.indexOf("Use tabs."));
  expect(section).toContain("runtime's limits, which always apply");
});

test("no instruction files means no prompt section", () => {
  const ws = tmpWorkspace();
  expect(instructionsSection(loadProjectInstructions(ws, specFor(ws)))).toBe("");
});

test("a symlink cannot pull a file from outside the workspace into the prompt", () => {
  const ws = tmpWorkspace(), outside = tmpWorkspace("tack-outside-");
  writeFileSync(join(outside, "secret.txt"), "OUTSIDE-SECRET\n");
  symlinkSync(join(outside, "secret.txt"), join(ws, "AGENTS.md"));
  mkdirSync(join(ws, "CLAUDE.md"));
  const p = loadProjectInstructions(ws, specFor(ws));
  expect(p.text).not.toContain("OUTSIDE-SECRET");
  expect(p.files).toEqual([]);
  expect(p.skipped.map(s => s.path)).toEqual(["AGENTS.md", "CLAUDE.md"]);
});

test("a symlink into private Tack state is refused", () => {
  const ws = tmpWorkspace(), config = tmpWorkspace("tack-private-");
  const old = process.env.TACK_CONFIG_DIR;
  process.env.TACK_CONFIG_DIR = config;
  try {
    writeFileSync(join(config, "anthropic-key"), "sk-ant-fixture\n");
    symlinkSync(join(config, "anthropic-key"), join(ws, "AGENTS.md"));
    const p = loadProjectInstructions(ws, specFor(ws));
    expect(p.text).not.toContain("sk-ant-fixture");
    expect(p.skipped[0]!.reason).toContain("private Tack state");
  } finally {
    if (old === undefined) delete process.env.TACK_CONFIG_DIR; else process.env.TACK_CONFIG_DIR = old;
  }
});

test("instructions are cut at 32 KiB in total", () => {
  const ws = tmpWorkspace();
  writeFileSync(join(ws, "AGENTS.md"), "a".repeat(MAX_INSTRUCTION_BYTES + 100));
  writeFileSync(join(ws, "CLAUDE.md"), "never-shown");
  const p = loadProjectInstructions(ws, specFor(ws));
  expect(p.files[0]!.truncated).toBe(true);
  expect(p.text).not.toContain("never-shown");
  expect(p.text.length).toBeLessThan(MAX_INSTRUCTION_BYTES + 200);
});
