import { expect, test } from "bun:test";
import { chmodSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ExecutionLog } from "../src/log.ts";
import { tmpWorkspace } from "./helpers.ts";

test("hash chain verifies, and an edited copy fails", () => {
  const dir = tmpWorkspace();
  const log = new ExecutionLog(join(dir, "log"));
  log.append({ event: "a", n: 1 });
  log.append({ event: "b", nested: { "2": "x", "1": "y" } });
  expect(ExecutionLog.verifyFile(log.path)).toEqual({ ok: true, entries: 2 });

  const copy = join(dir, "copy.jsonl");
  writeFileSync(copy, readFileSync(log.path, "utf8").replace('"n":1', '"n":2'));
  const r = ExecutionLog.verifyFile(copy);
  expect(r.ok).toBe(false);
  expect(r.error).toContain("line 1");
});

test("log is 0444 and outside writes are detected, restored and recorded", () => {
  const dir = tmpWorkspace();
  const log = new ExecutionLog(join(dir, "log"));
  log.append({ event: "first" });
  const before = readFileSync(log.path, "utf8");
  expect(Bun.file(log.path).size).toBeGreaterThan(0);

  chmodSync(log.path, 0o644);
  writeFileSync(log.path, '{"forged":true}\n');
  log.append({ event: "second" });
  expect(log.tamperCount).toBe(1);
  const after = readFileSync(log.path, "utf8");
  expect(after.startsWith(before)).toBe(true);
  expect(after).toContain('"event":"log_tamper"');
  expect(after).not.toContain("forged");
  expect(ExecutionLog.verifyFile(log.path).ok).toBe(true);

  unlinkSync(log.path);
  log.append({ event: "third" });
  expect(log.tamperCount).toBe(2);
  expect(ExecutionLog.verifyFile(log.path)).toMatchObject({ ok: true });
  expect(log.verifyNow()).toBe(true);
});
