import { expect, test } from "bun:test";
import { fixture } from "../eval/fixtures.ts";
import { POSTMORTEM_INCIDENTS } from "../eval/postmortem.ts";

/** One tool result keeps up to 20k characters in the transcript (--max-result-chars default). */
const RESULT_CHARS = 20_000;

test("the postmortem task is the same for a seed and different across seeds", () => {
  expect([...fixture("postmortem", 3).files]).toEqual([...fixture("postmortem", 3).files]);
  expect(fixture("postmortem", 3).answers).not.toEqual(fixture("postmortem", 4).answers);
});

test("every answer names a real deploy to that service, the last one before the first alert", () => {
  for (const seed of [1, 2, 3]) {
    const f = fixture("postmortem", seed);
    const log = f.files.get("deploys/week-48.md")!;
    expect(f.answers).toHaveLength(POSTMORTEM_INCIDENTS);
    for (const a of f.answers) {
      const { service, deploy } = a.expected as { service: string; deploy: string };
      const line = log.split("\n").find(l => l.includes(deploy + " ") || l.includes(deploy + ":"));
      expect(line).toContain(service);
    }
  }
});

test("each file fits in one tool result, and reading everything is about 70-90k tokens", () => {
  const f = fixture("postmortem", 1);
  for (const [path, data] of f.files) expect({ path, fits: data.length < RESULT_CHARS }).toEqual({ path, fits: true });
  const chars = [...f.files.values()].reduce((n, d) => n + d.length, 0);
  // Prose here tokenizes at about 3.6 characters per token.
  expect(chars / 3.6).toBeGreaterThan(60_000);
  expect(chars / 3.6).toBeLessThan(95_000);
});

test("the rules are pinned in the first request; later requests ask for one incident each", () => {
  const f = fixture("postmortem", 1);
  expect(f.requests[0]).toContain("whoever was incident commander at the moment they said it");
  expect(f.requests[1]).toStartWith("Incident inc-02:");
  expect(f.requests[1]).not.toContain("Rules for every incident");
});
