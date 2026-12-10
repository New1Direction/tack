import { expect, test } from "bun:test";
import { classifyOutcome, outcomeCounts, parseEvalArgs } from "../eval/cut.ts";

test("a trial stopped by max_cost, max_turns or max_time is a limit, whatever it passed", () => {
  for (const reason of ["max_cost", "max_turns", "max_time"]) {
    expect(classifyOutcome(reason, false)).toBe("limit");
    expect(classifyOutcome(reason, true)).toBe("limit");
  }
});

test("a completed trial is a pass or a fail", () => {
  expect(classifyOutcome("completed", true)).toBe("pass");
  expect(classifyOutcome("completed", false)).toBe("fail");
});

test("an interrupted trial (SIGINT/SIGTERM) is aborted, not failed", () => {
  expect(classifyOutcome("interrupted", false)).toBe("aborted");
  expect(classifyOutcome("interrupted", true)).toBe("aborted");
});

test("limit and aborted runs are counted but left out of the pass rate", () => {
  // Arrange: 2 passes, 1 fail, 2 limits, 1 aborted
  const group = (["pass", "limit", "fail", "aborted", "pass", "limit"] as const).map(outcome => ({ outcome }));

  // Act
  const counts = outcomeCounts(group);

  // Assert
  expect(counts).toEqual({ runs: 6, passes: 2, fails: 1, limits: 2, aborted: 1, scored: 3, pass_rate: 2 / 3 });
});

test("an arm with no pass or fail runs has no pass rate", () => {
  expect(outcomeCounts([{ outcome: "limit" }, { outcome: "aborted" }]).pass_rate).toBeNull();
});

test("--max-cost defaults to 3 and must be a positive number", () => {
  expect(parseEvalArgs([]).maxCost).toBe(3);
  expect(parseEvalArgs(["--max-cost", "12.5"]).maxCost).toBe(12.5);
  for (const bad of ["0", "-1", "abc", "Infinity"]) {
    expect(() => parseEvalArgs([`--max-cost=${bad}`])).toThrow(/--max-cost must be a positive number/);
  }
});

test("defaults are the budget-safe pilot: one postmortem trial per arm on chatgpt-sub", () => {
  expect(parseEvalArgs([])).toEqual({ provider: "chatgpt-sub", model: "gpt-6.2-sol", maxCost: 3, trials: 1, tasks: ["postmortem"], arms: ["off", "nudge", "summary"], resume: undefined });
});

test("--trials and --tasks are validated", () => {
  expect(parseEvalArgs(["--trials", "3", "--tasks", "incidents,migration"])).toMatchObject({ trials: 3, tasks: ["incidents", "migration"] });
  for (const bad of ["0", "1.5", "11", "x"]) expect(() => parseEvalArgs([`--trials=${bad}`])).toThrow(/--trials must be/);
  expect(() => parseEvalArgs(["--tasks", "incidents,other"])).toThrow(/--tasks must be/);
});

test("--arms runs a subset, in the canonical order", () => {
  expect(parseEvalArgs(["--arms", "summary,off"]).arms).toEqual(["off", "summary"]);
  expect(() => parseEvalArgs(["--arms", "off,on"])).toThrow(/--arms must be/);
});
