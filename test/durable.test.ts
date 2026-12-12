import { expect, test } from "bun:test";
import { scenario, counter, effects, logFacts, journalOf, FINAL } from "./durable-harness.ts";

const SLOW = 120_000;

test("key test: a bash increment killed before its result is saved runs once; two recoveries halt with outcome unknown", async () => {
  // t1.c0 is the increment of A; die after it ran, before its result is journaled.
  const o = await scenario({ crashAt: "tool.before-done:1", haltAttempts: 2 });
  expect(o.end).toBe("halted");
  expect(o.halts.length).toBe(2);
  for (const h of o.halts) {
    expect(h).toContain("outcome unknown");
    expect(h).toContain("t1.c0");
  }
  expect(counter(o.ws, "A")).toBe(1);
  expect(o.repeatedRecorded).toBe(0);
  expect(o.invalidRequests).toBe(0);
}, SLOW);

test("a halted run continues after --resolve skip, and the increment still ran once", async () => {
  const o = await scenario({ crashAt: "tool.before-done:1", resolve: "skip" });
  expect(o.end).toBe("completed");
  expect(counter(o.ws, "A")).toBe(1);
  expect(counter(o.ws, "B")).toBe(1);
  const f = logFacts(o.ws);
  expect(f.end?.reason).toBe("completed");
  expect(journalOf(o.ws)).toEqual([]); // raw journal deleted after sealing
}, SLOW);

test("a bash call killed before its gate released never ran, so recovery runs it with no human", async () => {
  const o = await scenario({ crashAt: "tool.after-intent:1" });
  expect(o.end).toBe("completed");
  expect(counter(o.ws, "A")).toBe(1);
  expect(effects(o.ws)).toEqual(["A", "B"]);
}, SLOW);

test("a durable release with no result never authorizes another attempt, even before go", async () => {
  const o = await scenario({ crashAt: "tool.after-release:1", haltAttempts: 2 });
  expect(o.end).toBe("halted");
  expect(o.halts).toHaveLength(2);
  expect(o.halts.every(h => h.includes("outcome unknown") && h.includes("t1.c0"))).toBe(true);
  expect(counter(o.ws, "A")).toBe(0);
}, SLOW);

test("a model answer saved before the kill is never requested again", async () => {
  const o = await scenario({ crashAt: "model.after-save:2" });
  expect(o.end).toBe("completed");
  expect(o.repeatedRecorded).toBe(0);
  expect(effects(o.ws)).toEqual(["A", "B"]);
}, SLOW);

test("an uninterrupted run seals, deletes its journal and answers the final text", async () => {
  const o = await scenario({});
  expect(o.end).toBe("completed");
  expect(o.procs[0]!.stdout).toContain(FINAL);
  expect(journalOf(o.ws)).toEqual([]);
}, SLOW);
