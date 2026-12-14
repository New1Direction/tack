/**
 * Reruns a CI run up to twice (attempts 1 and 2) when a macOS job was cancelled before running any step:
 * GitHub never gave it a machine, so the timeout cancelled it with nothing tested. Real test failures are
 * never rerun, nor runs that a newer push replaced (our concurrency rule cancels those on purpose), nor
 * a run that has reached MAX_ATTEMPTS.
 *
 *   GITHUB_REPOSITORY=owner/repo RUN_ID=123 bun scripts/ci-rerun-stuck.ts [--dry-run]
 *
 * Called by .github/workflows/rerun-stuck.yml when the Test or Action workflow finishes. Needs `gh` and a token
 * with actions: write.
 */

export const MAX_ATTEMPTS = 3;

export interface Job { name: string; conclusion: string | null; steps?: { name: string }[] }
export interface Run { id: number; run_attempt: number; conclusion: string | null; head_branch: string; workflow_id: number }

export interface Verdict { rerun: boolean; why: string }

/** Decides from the run, its jobs and the newest run of the same workflow on the same branch. */
export function decide(run: Run, jobs: readonly Job[], newestRunId: number): Verdict {
  if (run.conclusion !== "failure" && run.conclusion !== "cancelled") return { rerun: false, why: `the run ended ${run.conclusion}` };
  if (run.run_attempt >= MAX_ATTEMPTS) return { rerun: false, why: `already on attempt ${run.run_attempt}` };
  if (newestRunId !== run.id) return { rerun: false, why: `run ${newestRunId} replaced it` };
  const failed = jobs.filter((j) => j.conclusion === "failure");
  if (failed.length) return { rerun: false, why: `a job really failed: ${failed.map((j) => j.name).join(", ")}` };
  const stuck = jobs.filter((j) => j.conclusion === "cancelled" && /macos/i.test(j.name) && (j.steps ?? []).length === 0);
  if (!stuck.length) return { rerun: false, why: "no macOS job was cancelled before its first step" };
  return { rerun: true, why: `never got a machine: ${stuck.map((j) => j.name).join(", ")}` };
}

async function gh(...args: string[]): Promise<string> {
  const p = Bun.spawn(["gh", ...args], { stdout: "pipe", stderr: "pipe" });
  const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
  if ((await p.exited) !== 0) throw new Error(`gh ${args.join(" ")}: ${err.trim()}`);
  return out;
}

async function main(): Promise<void> {
  const repo = process.env.GITHUB_REPOSITORY, id = process.env.RUN_ID;
  if (!repo || !id || !/^\d+$/.test(id)) throw new Error("GITHUB_REPOSITORY and a numeric RUN_ID are required");
  const run = JSON.parse(await gh("api", `repos/${repo}/actions/runs/${id}`)) as Run;
  const jobs = (JSON.parse(await gh("api", `repos/${repo}/actions/runs/${id}/attempts/${run.run_attempt}/jobs?per_page=100`)) as { jobs: Job[] }).jobs;
  const newest = JSON.parse(await gh("api", `repos/${repo}/actions/workflows/${run.workflow_id}/runs?branch=${encodeURIComponent(run.head_branch)}&per_page=1`)) as { workflow_runs: { id: number }[] };
  const verdict = decide(run, jobs, newest.workflow_runs[0]?.id ?? run.id);
  console.log(`run ${id}: ${verdict.rerun ? "rerunning" : "not rerunning"} (${verdict.why})`);
  if (verdict.rerun && !process.argv.includes("--dry-run")) await gh("run", "rerun", id, "--failed", "-R", repo);
}

if (import.meta.main) await main();
