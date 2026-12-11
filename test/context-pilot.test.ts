import { expect, test } from "bun:test";
import { DECISION_RULE, decide, repoFiles, TASKS, TRIAL_FLAGS } from "../eval/context-pilot/run.ts";

const trials = (nomgmt: boolean[], control: boolean[]) =>
  TASKS.flatMap((t, i) => [
    { task: t.id, arm: "nomgmt" as const, pass: nomgmt[i]! },
    { task: t.id, arm: "control" as const, pass: control[i]! },
  ]);

test("decision rule: nomgmt passing 4 or 5 of 5 means make the tasks harder", () => {
  expect(decide(trials([true, true, true, true, false], [true, true, true, true, true]))).toContain("make the tasks harder");
  expect(decide(trials([true, true, true, true, true], [true, true, true, true, true]))).toContain("make the tasks harder");
});

test("decision rule: 2+ nomgmt failures where control passes means step 2", () => {
  expect(decide(trials([true, true, true, false, false], [true, true, true, true, true]))).toContain("go to step 2");
});

test("decision rule: failures that control also fails are inconclusive", () => {
  expect(decide(trials([true, true, true, false, false], [true, true, true, false, false]))).toContain("inconclusive");
});

test("pilot repos are deterministic and the control arm is small", () => {
  for (const task of TASKS) {
    expect(repoFiles(task, "nomgmt")).toEqual(repoFiles(task, "nomgmt"));
    expect(Object.keys(repoFiles(task, "control")).length).toBeLessThan(Object.keys(repoFiles(task, "nomgmt")).length);
  }
});

test("version 2 runs both arms without a shell and says so in the recorded rule", () => {
  expect(TRIAL_FLAGS).toContain("--no-shell");
  expect(TRIAL_FLAGS).toContain("--no-cut");
  expect(DECISION_RULE).toContain("--no-shell");
});
