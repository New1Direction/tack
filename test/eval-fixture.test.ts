import { expect, test } from "bun:test";
import { fixture, INCIDENT_BATCHES } from "../eval/fixtures.ts";

test("the incident task stages its evidence as files and is sized for an 80-100k peak", () => {
  const f = fixture("incidents", 1);
  const shards = [...f.files.keys()].filter(p => p.startsWith("shard-"));
  expect(shards).toHaveLength(12);
  expect(f.files.has("trace-index.txt")).toBe(true);
  expect(f.requests).toHaveLength(INCIDENT_BATCHES);
  expect(f.requests[0]).toStartWith("The records are in shard-00.jsonl to shard-11.jsonl");
  // About 0.48 tokens per byte (measured on the old trials): reading everything is about 65k tokens.
  const bytes = [...f.files.values()].reduce((n, d) => n + d.length, 0);
  expect(Math.round(bytes * 0.48 / 1000)).toBeGreaterThanOrEqual(55);
  expect(Math.round(bytes * 0.48 / 1000)).toBeLessThanOrEqual(75);
});

test("the same seed gives the same bytes in every arm", () => {
  expect([...fixture("incidents", 2).files]).toEqual([...fixture("incidents", 2).files]);
});
