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
  expect(ExecutionLog.verifyFile(log.path, { chainOnly: true })).toEqual({ ok: true, entries: 2 });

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
  expect(ExecutionLog.verifyFile(log.path, { chainOnly: true }).ok).toBe(true);

  unlinkSync(log.path);
  log.append({ event: "third" });
  expect(log.tamperCount).toBe(2);
  expect(ExecutionLog.verifyFile(log.path, { chainOnly: true })).toMatchObject({ ok: true });
  expect(log.verifyNow()).toBe(true);
});

test("completion receipt rejects a different valid chain and missing or partial logs", () => {
  const dir = tmpWorkspace();
  const store = join(dir, "private", "receipts");
  const log = new ExecutionLog(join(dir, "original"));
  const other = new ExecutionLog(join(dir, "alternative"));
  log.append({ event: "run_end", reason: "completed" });
  other.append({ event: "run_end", reason: "interrupted" });
  expect(ExecutionLog.verifyFile(log.path, { store }).ok).toBe(false);
  log.seal(store);
  expect(ExecutionLog.verifyFile(log.path, { store }).ok).toBe(true);
  chmodSync(log.path, 0o600);
  writeFileSync(log.path, readFileSync(other.path));
  expect(ExecutionLog.verifyFile(log.path, { chainOnly: true }).ok).toBe(true);
  expect(ExecutionLog.verifyFile(log.path, { store }).error).toContain("differs");
  writeFileSync(log.path, "");
  expect(ExecutionLog.verifyFile(log.path, { store }).ok).toBe(false);
});
