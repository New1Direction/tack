import { expect, test } from "bun:test";
import { MAX_ATTEMPTS, decide, type Job, type Run } from "../scripts/ci-rerun-stuck.ts";

const run = (over: Partial<Run> = {}): Run => ({ id: 10, run_attempt: 1, conclusion: "failure", head_branch: "main", workflow_id: 1, ...over });
const ubuntu: Job = { name: "test (ubuntu-22.04)", conclusion: "success", steps: [{ name: "checkout" }] };
const stuckMac: Job = { name: "test (macos-15)", conclusion: "cancelled", steps: [] };

test("a macOS job cancelled before any step is rerun on attempts 1 and 2", () => {
  expect(MAX_ATTEMPTS).toBe(3);
  expect(decide(run(), [ubuntu, stuckMac], 10)).toMatchObject({ rerun: true });
  expect(decide(run({ run_attempt: 2 }), [ubuntu, stuckMac], 10)).toMatchObject({ rerun: true });
  expect(decide(run({ conclusion: "cancelled" }), [stuckMac, { ...stuckMac, name: "self-check (macos-15)" }], 10).rerun).toBe(true);
  expect(decide(run(), [ubuntu, { ...stuckMac, steps: undefined }], 10).rerun).toBe(true);
});

test("real failures, cancelled jobs that ran steps, and non-macOS jobs are not rerun", () => {
  expect(decide(run(), [{ ...ubuntu, conclusion: "failure" }, stuckMac], 10)).toMatchObject({ rerun: false, why: expect.stringContaining("really failed") });
  expect(decide(run(), [ubuntu, { ...stuckMac, steps: [{ name: "checkout" }] }], 10).rerun).toBe(false);
  expect(decide(run(), [{ ...stuckMac, name: "test (ubuntu-22.04)" }], 10).rerun).toBe(false);
});

test("reaching MAX_ATTEMPTS, a run a newer push replaced, and a passing run are left alone", () => {
  expect(decide(run({ run_attempt: 3 }), [stuckMac], 10)).toMatchObject({ rerun: false, why: "already on attempt 3" });
  expect(decide(run(), [stuckMac], 11)).toMatchObject({ rerun: false, why: "run 11 replaced it" });
  expect(decide(run({ conclusion: "success" }), [stuckMac], 10).rerun).toBe(false);
});
