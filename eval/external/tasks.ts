import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isolatedCommand } from "../../src/check.ts";

export const revision = "7e0611e77b54e2dea774cdc0aa00cf9f7ed6144f";
export const sourceTree = "e8a7d6b1a74e5c620f4ef4e43f7f5faa8f7b2643";
export const model = "qwen3:4b";

const python = `affine-cipher book-store bottle-song bowling connect dominoes dot-dsl food-chain forth go-counting hangman poker pov proverb react rest-api scale-generator sgf-parsing transpose tree-building two-bucket variable-length-quantity wordy zebra-puzzle zipper`.split(" ");
const javascript = `alphametics binary complex-numbers grade-school house killer-sudoku-helper list-ops meetup ocr-numbers palindrome-products phone-number pig-latin queen-attack rational-numbers rectangles resistor-color-trio say simple-linked-list space-age state-of-tic-tac-toe sum-of-multiples tournament triangle twelve-days word-search`.split(" ");

// Alternate languages. A pair of exercises is one partition, with different client orders.
export const cases = python.flatMap((name, i) => [
  {name, language:"python" as const}, {name:javascript[i]!, language:"javascript" as const},
]);
type Exercise = typeof cases[number];
export type Task = Exercise & {file:string; starter:string; instructions:string; test:string; reference:string};

export function loadTask(root:string, item:Exercise):Task {
  const {name,language} = item;
  const dir = join(root,language,"exercises","practice",name);
  const read = (file:string) => readFileSync(join(dir,file),"utf8");
  const py = language==="python";
  const base = py ? name.replaceAll("-","_") : name;
  const file = base + (py ? ".py" : ".js");
  const instructions = read(".docs/instructions.md");
  const starter = read(file);
  const reference = read(py ? ".meta/example.py" : ".meta/proof.ci.js");
  // Enable the track's practice tests. Preserve explicit upstream test.skip.
  const test = py ? read(base+"_test.py") : read(base+".spec.js").replace(/\bxtest\s*\(/g,"test(");
  if (![starter,instructions,reference,test].every(s=>s.trim()) || starter===reference) throw Error("Bad fixture "+name);
  return {...item,file,starter,instructions,reference,test};
}

export function prompt({language,file,instructions,starter}: Task) {
  return [
    "Implement the following "+language+" exercise. Edit only "+file+" in the working directory.",
    "Use your file tools to save working code. You have four model requests including corrections.",
    "Keep the public interface. Use the standard library only. No network or delegation. Tests run after submission.",
    instructions, "Starting file "+file+"\n"+starter,
  ].join("\n\n");
}

// The original tests live only in this separate read-only workspace.
// Require a positive test count and the same count as the trusted example.
const pythonRunner = `import os, sys, unittest
sys.path.insert(0, os.getcwd())
suite = unittest.defaultTestLoader.discover(".", pattern="exercise_test.py")
res = unittest.TextTestRunner().run(suite)
if not res.wasSuccessful() or res.skipped or not res.testsRun:
    sys.exit(1)
print("PASSED", res.testsRun)`;

export async function check(task:Task, source:string):Promise<number> {
  const dir = mkdtempSync(join(tmpdir(),"external-grade-"));
  try {
    const py = task.language==="python";
    writeFileSync(join(dir,task.file), source);
    writeFileSync(join(dir,py ? "exercise_test.py" : "exercise.test.js"), task.test);
    const argv = py ? ["/usr/bin/python3","-I","-B","-c",pythonRunner]
      : [process.execPath,"test","--timeout","12000","./exercise.test.js"];
    const result = await isolatedCommand(dir,argv,30_000);
    if (result.spawnError) throw Error("Grader process failed");
    if (result.exitCode!==0 || result.signal || result.timedOut || result.detachedOutput) return 0;
    // An implementation can print diagnostics before unittest finishes.
    // Only the final runner line following a successful exit carries the count.
    const match = py ? /(?:^|\n)PASSED (\d+)$/.exec(result.stdout.trimEnd()) : /^\s*(\d+) pass\s*$/m.exec(result.stderr);
    if (!py && !/^\s*0 fail\s*$/m.test(result.stderr)) return 0;
    return Number(match?.[1] ?? 0);
  } finally {
    rmSync(dir,{recursive:true,force:true});
  }
}

export async function validate(task:Task) {
  const expected = await check(task,task.reference);
  if (!expected) throw Error("Reference failed: "+task.name);
  if (await check(task,task.starter)) throw Error("Starter already passes: "+task.name);
  return expected;
}
