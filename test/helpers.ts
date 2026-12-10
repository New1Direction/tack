import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export function tmpWorkspace(prefix = "mh-test-"): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

// 1x1 transparent PNG
export const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
  "base64",
);

export function writePng(dir: string, name = "dot.png"): string {
  const p = join(dir, name);
  writeFileSync(p, PNG_1X1);
  return p;
}

export const ROOT = join(import.meta.dir, "..");
export const TEST_CONFIG = tmpWorkspace("tack-test-config-");
export const CLI = join(ROOT, "src", "index.ts");

export async function runCli(
  args: string[],
  env: Record<string, string>,
  cwd: string,
): Promise<{ code: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn(["bun", "run", CLI, ...args], {
    cwd,
    env: { ...process.env, TACK_CONFIG_DIR: TEST_CONFIG, ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, stdout, stderr };
}

/** The entries of an execution log, in order. */
export function readLog(path: string): Array<Record<string, any>> {
  return readFileSync(path, "utf8").trim().split("\n").map((l) => JSON.parse(l));
}
