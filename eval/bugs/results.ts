import { SUITE_VERSION, TASKS } from "./tasks.ts";
import { readFileSync } from "node:fs";
export const CLIENTS = ["tack", "pi", "claude", "codex"] as const;
export type Client = typeof CLIENTS[number];
export interface Measurement {
  suiteVersion?: number;
  checked?: boolean;
  client: Client; task: string; result: "pass" | "fail" | "unavailable";
  completed: boolean; changed: boolean; requests: number; corrections: number; invalid: number;
  seconds: number; timedOut: boolean;
}

/** Compare only matched cohorts. Never convert an infrastructure failure into a model failure. */
export function summarizeMatched(rows: Measurement[], ids = TASKS.map(t => t.id)) {
  // Historical rows predate version tags. They can be compared to each other only.
  const suiteVersion = rows.length ? rows[0]!.suiteVersion ?? 1 : SUITE_VERSION;
  if (![1, SUITE_VERSION].includes(suiteVersion) || rows.some(r => (r.suiteVersion ?? 1) !== suiteVersion)) {
    throw Error("Mixed or unsupported benchmark versions");
  }
  const seen = new Set<string>();
  for (const r of rows) {
    if (r.checked) throw Error("A standalone visible-check trial cannot enter the four-client comparison");
    const key = r.task + "/" + r.client;
    if (!ids.includes(r.task) || !CLIENTS.includes(r.client) || seen.has(key) ||
        !["pass","fail","unavailable"].includes(r.result) ||
        ![r.completed,r.changed,r.timedOut].every(v => typeof v === "boolean") ||
        ![r.requests,r.corrections,r.invalid,r.seconds].every(v => Number.isSafeInteger(v) && v >= 0) ||
        r.corrections > r.requests || (!r.requests && r.result !== "unavailable")) {
      throw Error("Duplicate or invalid benchmark measurement");
    }
    seen.add(key);
  }
  const matched = ids.filter(id => CLIENTS.every(client =>
    rows.some(r => r.task === id && r.client === client && r.result !== "unavailable")));
  const excluded = ids.filter(id => !matched.includes(id));
  return {
    suiteVersion,
    comparison: excluded.length ? "inconclusive" : "complete",
    requested: ids.length, matched: matched.length, excluded,
    clients: CLIENTS.map(client => {
      const cohort = rows.filter(r => r.client === client && matched.includes(r.task));
      const passed = cohort.filter(r => r.result === "pass").length;
      return {
        client, passed, rate: matched.length ? passed/matched.length : null,
        changed: cohort.filter(r => r.changed).length,
        completedWithoutFix: cohort.filter(r => r.completed && r.result === "fail").length,
        corrected: cohort.filter(r => r.corrections > 0).length,
        invalid: cohort.filter(r => r.invalid > 0).length,
        timedOut: cohort.filter(r => r.timedOut).length,
      };
    }),
  };
}

if (import.meta.main) {
  const rows = readFileSync(0,"utf8").split("\n").filter(s => s.startsWith("CHECK ")).map(s => JSON.parse(s.slice(6)));
  const result = summarizeMatched(rows);
  console.log(JSON.stringify(result,null,2));
  if (result.comparison !== "complete") process.exitCode = 1;
}
