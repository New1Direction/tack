import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

/**
 * Turns a cut can still pay back over, guessed low so cuts do not fire too often: the lower of the
 * turns taken so far and the median turns that earlier runs in this workspace still had at this point
 * (a run that had already ended counts as 0). With no earlier runs, the turns so far.
 */
export function estimateTurnsLeft(turnsSoFar: number, pastTotals: readonly number[]): number {
  if (!pastTotals.length) return turnsSoFar;
  const left = pastTotals.map((total) => Math.max(0, total - turnsSoFar)).sort((a, b) => a - b);
  const mid = Math.floor(left.length / 2);
  const median = left.length % 2 ? left[mid]! : (left[mid - 1]! + left[mid]!) / 2;
  return Math.min(turnsSoFar, median);
}

/** Total turns of each earlier finished run under runsDir, read from its log's run_end entry. */
export function pastRunTurns(runsDir: string, currentRunDir: string): number[] {
  if (!existsSync(runsDir)) return [];
  const totals: number[] = [];
  for (const name of readdirSync(runsDir)) {
    const dir = join(runsDir, name);
    if (resolve(dir) === resolve(currentRunDir)) continue;
    const log = join(dir, "log", "execution.log.jsonl");
    if (!existsSync(log)) continue;
    try {
      const text = readFileSync(log, "utf8");
      const at = text.lastIndexOf('"event":"run_end"');
      if (at < 0) continue;
      const line = text.slice(text.lastIndexOf("\n", at) + 1, text.indexOf("\n", at) < 0 ? undefined : text.indexOf("\n", at));
      const turn = JSON.parse(line).turn;
      if (Number.isInteger(turn) && turn > 0) totals.push(turn);
    } catch {
      // An unreadable or partial log gives no evidence; skip it.
    }
  }
  return totals;
}
