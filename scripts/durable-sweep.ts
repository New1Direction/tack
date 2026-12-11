/**
 * The crash sweep: kills Tack at every crash point an uninterrupted run reaches, and at seeded points during
 * recovery, then checks each recovered run against the reference. Prints a JSON report.
 *   bun scripts/durable-sweep.ts [--sample N] [--seeds N] [--seed S] [--only name:n,...] [--out file]
 * --sample N kills at N seeded points instead of all of them (the CI subset).
 */
import { parseArgs } from "node:util";
import { writeFileSync } from "node:fs";
import { check, reference, RECOVERY_POINTS, scenario, seeded, tracePoints, type Check, type Outcome } from "../test/durable-harness.ts";

// Recovery journals and receipts live in Tack's config: never let a sweep reach the real one.
if (!process.env.TACK_CONFIG_DIR) {
  process.stderr.write("durable-sweep: set TACK_CONFIG_DIR to an empty temporary folder, e.g. TACK_CONFIG_DIR=$(mktemp -d)\n");
  process.exit(2);
}
const { values } = parseArgs({ options: { seeds: { type: "string" }, seed: { type: "string" }, only: { type: "string" }, sample: { type: "string" }, out: { type: "string" } } });
const ref = await reference();
const all = values.only ? values.only.split(",") : await tracePoints();
const rand = seeded(Number(values.seed ?? 20261210));
const points = values.sample ? [...new Set(Array.from({ length: Number(values.sample) * 3 }, () => all[Math.floor(rand() * all.length)]!))].slice(0, Number(values.sample)) : all;
const scenarios: { crashAt: string; recoverCrashes?: string[] }[] = points.map((p) => ({ crashAt: p }));
for (let i = 0; i < Number(values.seeds ?? 40); i++) {
  scenarios.push({ crashAt: points[Math.floor(rand() * points.length)]!, recoverCrashes: [RECOVERY_POINTS[Math.floor(rand() * RECOVERY_POINTS.length)]!] });
}

interface Row { crashAt: string; recoverCrashes?: string[]; end: string; check: Check; recoveryMs: number[]; halts: string[]; kills: number }
const rows: Row[] = [];
for (const s of scenarios) {
  const o: Outcome = await scenario(s);
  const c = check(o, ref);
  rows.push({ ...s, end: o.end, check: c, recoveryMs: o.procs.slice(1).map((p) => p.ms), halts: o.halts.map((h) => h.split("\n")[1]?.trim() ?? h),
    kills: o.procs.filter((p) => p.signal === "SIGKILL").length });
  process.stderr.write(`${c.violations.length ? "FAIL" : "ok  "} ${s.crashAt}${s.recoverCrashes ? ` + ${s.recoverCrashes}` : ""} -> ${o.end}${c.violations.length ? `: ${c.violations.join("; ")}` : ""}\n`);
}
const sum = (f: (r: Row) => number) => rows.reduce((a, r) => a + f(r), 0);
const ms = rows.flatMap((r) => r.recoveryMs).sort((a, b) => a - b);
const report = {
  scenarios: rows.length,
  completed: rows.filter((r) => r.end === "completed").length,
  halted: rows.filter((r) => r.end === "halted").length,
  halted_at: Object.fromEntries([...new Set(rows.filter((r) => r.end === "halted").map((r) => r.crashAt.replace(/:\d+$/, "")))].map((p) =>
    [p, rows.filter((r) => r.end === "halted" && r.crashAt.startsWith(p + ":")).length])),
  failed: rows.filter((r) => r.check.violations.length).length,
  duplicate_effects: sum((r) => r.check.duplicateEffects),
  lost_confirmed_ops: sum((r) => r.check.lostConfirmedOps),
  wrong_order: rows.filter((r) => r.check.wrongOrder).length,
  accounting_errors: rows.filter((r) => r.check.accountingError).length,
  correct_final: rows.filter((r) => r.check.correct).length,
  recovery_ms: { median: ms[Math.floor(ms.length / 2)], p95: ms[Math.floor(ms.length * 0.95)], max: ms.at(-1) },
  failures: rows.filter((r) => r.check.violations.length).map((r) => ({ crashAt: r.crashAt, recoverCrashes: r.recoverCrashes, violations: r.check.violations })),
};
if (values.out) writeFileSync(values.out, JSON.stringify({ report, rows }, null, 1));
process.stdout.write(JSON.stringify(report, null, 1) + "\n");
process.exit(report.failed ? 1 : 0);
