import { expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpWorkspace } from "./helpers.ts";
import { hasSandbox } from "./host.ts";
import { decide as codeDecision, hiddenTests, TASKS as codeTasks, writeFiles } from "../eval/context-pilot/run.ts";
import { decide as readDecision, readTable, repoFiles } from "../eval/reading-pilot/run.ts";
import { TASKS as readingTasks } from "../eval/reading-pilot/tasks.ts";

test("both pilot verdicts require five observed pairs, even when all the controls passed", () => {
  const controls = readingTasks.map(t => ({ task: t.id, arm: "control" as const, pass: true }));
  const full = controls.map(t => ({ ...t, arm: "nomgmt" as const }));
  for (const decide of [readDecision, codeDecision]) {
    for (const trials of [controls, full, [...controls, ...full.slice(0, 3)], [...controls, ...full.slice(0, 4)]]) {
      expect(decide(trials)).toContain("inconclusive");
    }
    expect(decide([...controls, ...full])).toContain("make the tasks harder");
  }
});

test("reading grader parses a literal dictionary without loading any project Python", () => {
  const task = readingTasks[0]!, ws = tmpWorkspace();
  writeFiles(ws, repoFiles(task, "control"));
  const marker = join(ws, "executed");
  const effect = `open(${JSON.stringify(marker)}, 'w').close()`;
  writeFileSync(join(ws, task.module.split("/")[0]!, "__init__.py"), effect);
  const module = join(ws, task.module);
  const good = `${task.variable} = ${JSON.stringify(task.truth)}`;
  writeFileSync(module, `"""table"""\n${good}\n`);
  expect(readTable(ws, task)).toEqual(task.truth);
  for (const bad of [effect + "\n" + good, good + "\n" + effect, `${task.variable} = dict(x='42')`,
    `${task.variable} = {'x': '1', 'x': '2'}`, `${task.variable} = {'x': 42}`]) {
    writeFileSync(module, bad);
    expect(readTable(ws, task)).toBeNull();
  }
  expect(existsSync(marker)).toBe(false);
});

test("coding grader refuses to run without isolation and uses a disposable read-only copy when available", async () => {
  const task = codeTasks[0]!, ws = tmpWorkspace();
  writeFiles(ws, task.core);
  if (!hasSandbox) {
    await expect(hiddenTests(ws, task)).rejects.toThrow(/sandbox/i);
    return;
  }
  expect((await hiddenTests(ws, task)).pass).toBe(false);
  const file = join(ws, task.fix.file);
  writeFileSync(file, readFileSync(file, "utf8").replace(task.fix.from, task.fix.to));
  const hidden = { ...task.hidden, "tests_hidden/test_isolation.py": `
import os, pathlib, unittest
class Isolation(unittest.TestCase):
    def test_read_only(self):
        with self.assertRaises(OSError):
            pathlib.Path("touched").write_text("no")
        with self.assertRaises(OSError):
            pathlib.Path(__file__).write_text("no")
        pathlib.Path(os.environ["TMPDIR"], "scratch").write_text("ok")
` };
  const result = await hiddenTests(ws, { ...task, hidden });
  expect(result.pass, result.tail).toBe(true);
  expect(existsSync(join(ws, "tests_hidden"))).toBe(false);
}, 30_000);
