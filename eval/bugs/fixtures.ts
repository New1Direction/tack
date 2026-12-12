import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { script, type Bug } from "./tasks.ts";

export const ROOT = resolve(import.meta.dir, "../..");

/** Only the historical implementation and manifest. No history, solutions, or hidden tests. */
export function snapshot(revision: string, cwd: string) {
  mkdirSync(cwd, { recursive: true });
  const paths = ["src", "eval", "package.json"];
  if (revision === "checkout") {
    for (const file of paths) cpSync(join(ROOT, file), join(cwd, file), {
      recursive: true, filter: src => src !== join(ROOT, "eval/bugs"),
    });
    return;
  }
  const archive = Bun.spawnSync(["git", "archive", "--format=tar", revision, "--", ...paths], { cwd: ROOT });
  if (archive.exitCode !== 0) throw Error("Fetch the full Tack history for " + revision + ": " + archive.stderr);
  const result = Bun.spawnSync(["tar", "-xf", "-"], { cwd, stdin: archive.stdout });
  if (result.exitCode !== 0) throw Error("Could not extract " + revision + ": " + result.stderr);
}

/** Only trusted project fixtures. Never call this direct runner with a candidate directory or arbitrary ref. */
export function selfCheck(tasks: Bug[]) {
  const root = mkdtempSync(join(tmpdir(), "tack-references-"));
  const loaded = new Set<string>();
  const failures: string[] = [];
  try {
    for (const task of tasks) {
      for (const rev of [task.base, task.reference]) {
        const cwd = join(root, rev);
        if (!loaded.has(rev)) {
          snapshot(rev, cwd);
          loaded.add(rev);
        }
        for (const hidden of [false, true]) {
          writeFileSync(join(cwd, "case.ts"), script(task, hidden));
          const p = Bun.spawnSync([process.execPath, "--no-install", "case.ts"], {
            cwd, timeout: 15_000, env: { HOME: root, PATH: process.env.PATH, TMPDIR: root },
          });
          const expected = rev === task.reference;
          const passed = p.exitCode === 0 && p.stdout.toString().trim().endsWith("PASS " + task.id);
          if (passed !== expected || (!expected && (p.exitCode !== 1 || !p.stderr.toString().includes("case.ts:")))) {
            failures.push([task.id, rev, hidden ? "hidden" : "public", p.stderr.toString().slice(-500)].join(" "));
          }
        }
      }
      console.log(failures.some(x => x.startsWith(task.id + " ")) ? "FAIL" : "ok", task.id);
    }
    if (failures.length) throw Error(failures.join("\n"));
    console.log(tasks.length + " public and hidden cases failed on the starting revision and passed on the reference.");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
