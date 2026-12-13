import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** Read only the fresh Tack trial's log, after the client has stopped. The
 * workspace is untrusted. Never follow a link or emit log data in the report. */
export function tackProgress(workspace: string, start: number) {
  const harness = join(workspace, ".harness");
  const runs = join(harness, "runs");
  const directory = (path: string) => lstatSync(path, { throwIfNoEntry: false })?.isDirectory();
  if (!directory(harness) || !directory(runs)) return null;
  const ids = readdirSync(runs);
  if (ids.length !== 1) return null;
  const run = join(runs, ids[0]!);
  const log = join(run, "log");
  if (!directory(run) || !directory(log)) return null;
  const file = join(log, "execution.log.jsonl");
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.size > 8 * 1024 * 1024) return null;
  let reads = 0, edits = 0, rejected = 0, unchanged = 0, turn = 0;
  let checks = 0, failedChecks = 0, blockedChecks = 0, editChecks = 0;
  let firstChangeMs: number | null = null, firstChangeTurn: number | null = null;
  for (const line of readFileSync(file, "utf8").split("\n").slice(0, -1)) {
    let event;
    try { event = JSON.parse(line); } catch { return null; }
    if (event?.event === "model_turn") turn++;
    if (event?.event === "check") {
      checks++;
      if (event.phase === "edit") editChecks++;
      if (event.blocked) blockedChecks++;
      else if (!event.passed) failedChecks++;
    }
    if (event?.event !== "tool_exec") continue;
    if (event.name === "read") reads++;
    if (event.name !== "edit") continue;
    edits++;
    if (event.is_error) rejected++;
    else if (typeof event.output === "string" && event.output.startsWith("Unchanged ")) unchanged++;
    else if (firstChangeMs === null) {
      const ts = Date.parse(event.ts);
      if (!Number.isFinite(ts) || ts < start || !turn) return null;
      firstChangeMs = ts - start;
      firstChangeTurn = turn;
    }
  }
  return { reads, edits, rejected, unchanged, firstChangeMs, firstChangeTurn, checks, failedChecks, blockedChecks, editChecks };
}
