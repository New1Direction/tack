import { expect, test } from "bun:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import { layoutRuns, runCells } from "../src/tui/runs.ts";
import type { RunSummary } from "../src/session.ts";

const run = (id: string, reason: string, task: string, extra: Partial<RunSummary> = {}): RunSummary =>
  ({ runId: `2026-12-10T20-00-00-000Z-${id}`, parent: null, at: null, task, reason, turns: 12, costUsd: 0.1234, provider: "claude-api", model: "m", ...extra });

test("the run list keeps every ID and outcome whole and shortens only the task", () => {
  const rows = [
    run("aaaaaaaaaaaaaaaa", "completed", "Fix the failing test in src/parse.ts and explain the cause in detail"),
    run("bbbbbbbbbbbbbbbb", "interrupted", "Migrate the loader", { parent: "2026-12-10T19-00-00-000Z-aaaaaaaaaaaaaaaa", at: 12 }),
    run("cccccccccccccccc", "running or stopped", "\x1b]52;c;aGk=\x07Clipboard\x1b[2J task"),
  ];
  for (const width of [60, 90, 140]) {
    const lines = layoutRuns(runCells(rows), width);
    expect(lines.every((l) => visibleWidth(l) <= width - 2)).toBe(true);
    expect(lines[0]).toContain("cccccccccccccccc  running or stopped");
    expect(lines[1]).toContain("bbbbbbbbbbbbbbbb  interrupted");
    expect(lines[2]).toContain("aaaaaaaaaaaaaaaa  completed");
    expect(lines[1]).toContain("$0.12");
  }
  // Newest first, and a branch shows its parent and branch point.
  expect(layoutRuns(runCells(rows), 140)[1]).toContain("↳ aaaaaaaaaaaaaaaa@r12  Migrate the loader");
  // A task can't carry escape sequences into the list.
  expect(layoutRuns(runCells(rows), 140)[0]).not.toMatch(/\x1b|\x07/);
});
