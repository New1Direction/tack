import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { estimateTurnsLeft, pastRunTurns } from "../src/turns-left.ts";
import { tmpWorkspace } from "./helpers.ts";

test("with no earlier runs, turns left is the turns taken so far", () => {
  expect(estimateTurnsLeft(0, [])).toBe(0);
  expect(estimateTurnsLeft(7, [])).toBe(7);
});

test("turns left is the lower of turns so far and the median earlier runs still had", () => {
  // Earlier runs lasted 10, 12, 30 and 40 turns. At turn 8 they had 2, 4, 22 and 32 left: median 13.
  expect(estimateTurnsLeft(8, [10, 12, 30, 40])).toBe(8);
  // At turn 20 they had 0, 0, 10 and 20 left: median 5, lower than 20.
  expect(estimateTurnsLeft(20, [10, 12, 30, 40])).toBe(5);
  // Past every earlier run: nothing is expected to be left.
  expect(estimateTurnsLeft(50, [10, 12, 30, 40])).toBe(0);
  expect(estimateTurnsLeft(3, [9])).toBe(3);
});

test("pastRunTurns reads each earlier finished run's last run_end turn and skips the current run and broken logs", () => {
  const runs = join(tmpWorkspace(), ".harness", "runs");
  const write = (name: string, body: string) => {
    mkdirSync(join(runs, name, "log"), { recursive: true });
    writeFileSync(join(runs, name, "log", "execution.log.jsonl"), body);
  };
  write("a", '{"event":"run_start"}\n{"event":"model_turn","turn":1}\n{"event":"run_end","turn":12,"reason":"completed"}\n');
  write("b", '{"event":"run_start"}\n{"event":"run_end","turn":3}\n');
  write("c", '{"event":"run_start"}\n{"event":"model_turn","turn":1}\n');
  write("d", '{"event":"run_end",broken\n');
  write("current", '{"event":"run_end","turn":99}\n');
  expect(pastRunTurns(runs, join(runs, "current")).sort((x, y) => x - y)).toEqual([3, 12]);
  expect(pastRunTurns(join(runs, "missing"), "")).toEqual([]);
});
