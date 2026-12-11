/**
 * Fault injection for the recovery tests. TACK_CRASH_AT="name:n" SIGKILLs this process the n-th time it reaches
 * crash point `name` (several points, comma separated). TACK_CRASH_TRACE=<file> appends every point reached, so a
 * test can list the points of a reference run. Both are read once at startup; unset, a crash point is one branch.
 * The model's commands can't set Tack's own environment, and both variables are removed from theirs.
 */
import { appendFileSync } from "node:fs";

const targets = new Map<string, number>();
for (const part of (process.env.TACK_CRASH_AT ?? "").split(",").filter(Boolean)) {
  const i = part.lastIndexOf(":");
  targets.set(i === -1 ? part : part.slice(0, i), i === -1 ? 1 : Number(part.slice(i + 1)));
}
const trace = process.env.TACK_CRASH_TRACE;
const seen = new Map<string, number>();
const active = targets.size > 0 || !!trace;

export const CRASH_ENV = ["TACK_CRASH_AT", "TACK_CRASH_TRACE"] as const;

export function crashPoint(name: string): void {
  if (!active) return;
  const n = (seen.get(name) ?? 0) + 1;
  seen.set(name, n);
  if (trace) appendFileSync(trace, `${name}:${n}\n`);
  if (targets.get(name) === n) process.kill(process.pid, "SIGKILL");
}
