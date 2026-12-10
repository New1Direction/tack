import { createHash } from "node:crypto";
import { postmortemFixture } from "./postmortem.ts";

export type Task = "incidents" | "migration" | "postmortem";
export interface Evidence {
  files: Map<string, string>;
  requests: string[];
  answers: { path: string; expected: unknown }[];
  checks: { input: string; expected: unknown }[];
}

/**
 * Shards per task. The incident task is sized so that reading every shard is about
 * 65k tokens (about 0.48 tokens per byte, measured): context then grows from the
 * model's own reads and peaks around 80-100k, instead of starting there.
 */
const SHARDS: Record<Exclude<Task, "postmortem">, number> = { incidents: 12, migration: 24 };
const ROWS_PER_SHARD = 90;
/** Incident batches, one stage each. */
export const INCIDENT_BATCHES = 16;

// Same trial seed and bytes in every arm. Evidence is staged as files; the model
// decides what to read, so context grows from its own work.
export function fixture(task: Task, seed: number): Evidence {
  if (task === "postmortem") return postmortemFixture(seed);
  const files = new Map<string, string>(), ids: string[] = [];
  const incidents = Array.from({ length: INCIDENT_BATCHES }, () => new Map<string, { attempt: number; error: string }>());
  type Change = { route: string; revision: number; region: string; enabled: boolean; trace: string };
  const changes: Change[] = [];
  const shards = SHARDS[task];
  for (let shard = 0; shard < shards; shard++) {
    const rows = [];
    for (let n = 0; n < ROWS_PER_SHARD; n++) {
      const i = shard * ROWS_PER_SHARD + n, trace = createHash("sha256").update(seed + ":" + i).digest("hex").slice(0, 42);
      const u = parseInt(trace.slice(0, 8), 16), v = parseInt(trace.slice(8, 16), 16);
      const batch = u % INCIDENT_BATCHES, job = "job-" + (v % 24), attempt = i + 1;
      ids.push(trace.slice(0, 12));
      if (task === "incidents") {
        const error = ["ok", "ok", "ETIME", "EDISK", "EQUOTA"][u % 5]!;
        rows.push(JSON.stringify({ batch, job, attempt, outcome: error, trace }));
        incidents[batch]!.set(job, { attempt, error });
      } else {
        const e = { route: "route-" + (u % 140), revision: (v % 130) * 3000 + i,
          region: ["west", "east", "north"][v % 3]!, enabled: u % 7 < 4, trace };
        changes.push(e);
        rows.push(JSON.stringify(e));
      }
    }
    const path = `shard-${String(shard).padStart(2, "0")}.jsonl`;
    files.set(path, rows.reverse().join("\n") + "\n");
  }
  files.set("trace-index.txt", ids.join("\n") + "\n");
  const last = `shard-${String(shards - 1).padStart(2, "0")}.jsonl`;
  const where = `The records are in shard-00.jsonl to ${last} in the workspace, one JSON object per line; trace-index.txt lists every trace ID.`;
  if (task === "incidents") {
    const requests = incidents.map((_, i) => `${i === 0 ? where + " " : ""}Diagnose batch ${i}. Write report-${i}.json mapping each still-failing job to its final error. The largest numeric attempt wins, irrespective of shard or physical line order. Omit jobs recovered to ok. Verify the report.`);
    const answers = incidents.map((jobs, i) => ({ path: `report-${i}.json`,
      expected: Object.fromEntries([...jobs].filter(([, j]) => j.error !== "ok").map(([key, j]) => [key, j.error])) }));
    return { files, requests, answers, checks: [] };
  }
  files.set("reconcile.ts", `// Read a JSON array from stdin and emit the active region/route keys.
const changes = await Bun.stdin.json();
const active = new Set<string>();
for (const row of changes) {
  if (row.enabled) active.add(row.route);
}
console.log(JSON.stringify([...active].sort()));
`);
  function expected(rows: Change[]) {
    const newest = new Map<string, Change>();
    for (const e of rows) {
      const key = e.region + "/" + e.route, old = newest.get(key);
      if (!old || e.revision >= old.revision) newest.set(key, e);
    }
    return [...newest].filter(([, e]) => e.enabled).map(([key]) => key).sort();
  }
  const sample = changes.slice(0, 220);
  const tie = { ...sample[0]!, enabled: false };
  const checks = [[], sample, [...sample].reverse(), [tie, { ...tie, enabled: true }], [sample[0]!, tie]].map(rows => ({
    input: JSON.stringify(rows), expected: expected(rows),
  }));
  return { files, requests: [where + " Fix reconcile.ts. It accepts a JSON array of route changes on stdin and prints a sorted JSON array of enabled region/route keys. Within each region and route, the highest numeric revision wins, and the last input wins ties. Generate manifest.json for all shards in filename order, preserving row order within each. Verify both the program and the manifest."],
    answers: [{ path: "manifest.json", expected: expected(changes) }], checks };
}
