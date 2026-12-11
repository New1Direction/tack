import { expect, test } from "bun:test";
import { DECISION_RULE, decide, repoFiles, score, TRIAL_FLAGS } from "../eval/reading-pilot/run.ts";
import { TASKS } from "../eval/reading-pilot/tasks.ts";

const trials = (nomgmt: boolean[], control: boolean[]) =>
  TASKS.flatMap((t, i) => [{ task: t.id, arm: "nomgmt" as const, pass: nomgmt[i]! }, { task: t.id, arm: "control" as const, pass: control[i]! }]);

test("decision rule: 4+ nomgmt passes -> harder; 2+ failures control passed -> step 2; otherwise inconclusive", () => {
  expect(decide(trials([true, true, true, true, false], [true, true, true, true, true]))).toContain("make the tasks harder");
  expect(decide(trials([true, true, true, false, false], [true, true, true, true, true]))).toContain("go to step 2");
  expect(decide(trials([true, true, true, false, false], [true, true, true, false, false]))).toContain("inconclusive");
  expect(DECISION_RULE).toContain("every entry");
  expect(TRIAL_FLAGS).toEqual(["--no-cut", "--no-shell"]);
});

test("a task passes only with every entry right; whitespace around a value is forgiven", () => {
  const t = TASKS[0]!;
  const truth = { ...t.truth };
  expect(score(t, truth)).toMatchObject({ right: Object.keys(truth).length, wrong: [] });
  const [k] = Object.keys(truth);
  expect(score(t, { ...truth, [k!]: ` ${truth[k!]} ` }).wrong).toEqual([]);
  expect(score(t, { ...truth, [k!]: "0.99" }).wrong).toEqual([k!]);
  expect(score(t, null).right).toBe(0);
});

test("tasks are deterministic, about 100k tokens in full, and the control arm holds only the facts", () => {
  for (const t of TASKS) {
    const full = repoFiles(t, "nomgmt"), control = repoFiles(t, "control");
    const size = Object.values(full).reduce((n, s) => n + s.length, 0) / 4;
    expect(size).toBeGreaterThan(90_000);
    expect(size).toBeLessThan(110_000);
    expect(Object.keys(control)).toContain("docs/FACTS.md");
    expect(Object.keys(control).some((p) => p.startsWith("docs/") && p !== "docs/FACTS.md")).toBe(false);
  }
});
