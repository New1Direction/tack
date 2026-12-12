import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { canonical } from "../../src/paths.ts";
import { detectSandboxKind, probeSandbox, scratchDir, wrapCommand, type SandboxSpec } from "../../src/sandbox.ts";
import { runProcess } from "../../src/proc.ts";
import type { PilotTask } from "./types.ts";

// The macOS /usr/bin/python3 launcher looks up the active developer tools.
// Locate the framework before sandboxing and share only that runtime with the grader.
function graderPython() {
  if (process.platform !== "darwin") return { executable: "/usr/bin/python3", allowRead: [] };
  const developer = execFileSync("/usr/bin/xcode-select", ["-p"], {
    cwd: "/", encoding: "utf8", env: { PATH: "/usr/bin:/bin" },
  }).trim();
  const framework = realpathSync(join(developer, "Library/Frameworks/Python3.framework"));
  return { executable: join(framework, "Versions/Current/bin/python3"), allowRead: [framework] };
}

// Use Tack's protected run directory for the candidate and tests. Only disposable
// scratch and requests directories within it are writable. Never grade in the original repo.
async function withGrader<T>(work: (spec: SandboxSpec) => Promise<T>): Promise<T> {
  const kind = detectSandboxKind();
  if (!kind) throw new Error("Python grading requires the OS sandbox");
  const workspace = canonical(mkdtempSync(join(tmpdir(), "tack-grader-")));
  const logDir = join(workspace, "grade", "log");
  try {
    mkdirSync(logDir, { recursive: true });
    const spec: SandboxSpec = { workspace, logDir, kind, mode: "workspace", network: false };
    const problem = probeSandbox(spec);
    if (problem) throw new Error(`Python grading sandbox unavailable: ${problem}`);
    return await work(spec);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
}

export const checkGrader = () => withGrader(async () => {});

function copyCandidate(src: string, dst: string) {
  mkdirSync(dst);
  for (const entry of readdirSync(src, { withFileTypes: true })) {
    if (entry.name === ".harness" || entry.name === "tests_hidden") continue;
    const from = join(src, entry.name), to = join(dst, entry.name);
    if (entry.isDirectory()) copyCandidate(from, to);
    else if (entry.isFile()) copyFileSync(from, to);
    else throw new Error(`Refusing link or special file in grading input: ${from}`);
  }
}

export async function grade(dir: string, task: PilotTask, suite: "tests" | "tests_hidden") {
  return withGrader(async spec => {
    const cwd = join(dirname(spec.logDir), "repo");
    copyCandidate(dir, cwd);
    if (suite === "tests_hidden") {
      for (const [name, body] of Object.entries(task.hidden)) {
        mkdirSync(dirname(join(cwd, name)), { recursive: true });
        writeFileSync(join(cwd, name), body, { flag: "wx" });
      }
    }
    const tmp = scratchDir(spec);
    const { executable, allowRead } = graderPython();
    const argv = wrapCommand({ ...spec, allowRead }, [executable, "-I", "-B", "-S", "-m", "unittest", "discover", "-s", suite, "-t", "."]);
    let group: number | undefined;
    try {
      const r = await runProcess(argv, {
        cwd, env: { PATH: "/usr/bin:/bin", TMPDIR: tmp, HOME: tmp },
        timeoutMs: 60_000, maxCaptureBytes: 1 << 20, onSpawn: pid => { group = pid; },
      });
      if (r.spawnError) throw new Error(r.spawnError);
      const pass = r.exitCode === 0 && !r.timedOut && /^Ran [1-9]\d* tests? in /m.test(r.stderr);
      return { pass, tail: (r.stdout + r.stderr).trim().split("\n").slice(-4).join("\n") };
    } finally {
      if (group) try { process.kill(-group, "SIGKILL"); } catch { /* already gone */ }
    }
  });
}
