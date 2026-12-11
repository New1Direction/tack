/** Task: recurring jobs step in UTC, so a 09:00 job moves by an hour when the clocks change. */
import { fillerDoc, fillerTree, int, pick, type Rng } from "../filler.ts";
import type { PilotTask } from "../types.ts";

const JOBS = [
  ["reports.daily", "daily 09:00 Europe/Berlin"], ["backup.nightly", "daily 02:30 UTC"], ["digest.weekly", "weekly 08:00 America/New_York"],
  ["billing.close", "daily 18:00 Europe/Berlin"], ["sync.partners", "daily 06:15 UTC"], ["cleanup.tmp", "daily 03:00 UTC"],
] as const;

/** UTC offset in hours on a date, for the two zones the log uses (DST rules for 2026). */
function offset(zone: string, d: Date): number {
  if (zone === "Europe/Berlin") return d >= new Date("2026-03-29T01:00:00Z") ? 2 : 1;
  if (zone === "America/New_York") return d >= new Date("2026-03-08T07:00:00Z") ? -4 : -5;
  return 0;
}

function schedulerLog(r: Rng): string {
  const lines: string[] = [];
  for (let day = 1; day <= 31; day++) {
    for (const [name, spec] of JOBS) {
      const [kind, hhmm, zone] = spec.split(" ") as [string, string, string];
      if (kind === "weekly" && day % 7 !== 3) continue;
      const [h, m] = hhmm.split(":").map(Number) as [number, number];
      // The first run is right; every later one steps 24h in UTC, as the buggy engine does.
      const firstUtcHour = h - offset(zone, new Date(Date.UTC(2026, 2, 1)));
      const at = new Date(Date.UTC(2026, 2, day, firstUtcHour, m));
      const local = new Date(at.getTime() + offset(zone, at) * 3600_000);
      const shown = `${String(local.getUTCHours()).padStart(2, "0")}:${String(local.getUTCMinutes()).padStart(2, "0")}`;
      lines.push(`${at.toISOString().replace(".000Z", "Z")} dispatch job=${name} spec="${spec}" local=${shown} worker=${int(r, 1, 4)} queue_ms=${int(r, 2, 900)}`);
      for (let k = 0; k < int(r, 2, 6); k++) {
        lines.push(`${at.toISOString().replace(".000Z", "Z")} job=${name} step=${pick(r, ["fetch", "transform", "write", "notify", "verify"])} ok rows=${int(r, 0, 50000)}`);
      }
    }
  }
  lines.push("2026-03-30T08:12:44Z support ticket=SUP-3301 \"Berlin daily report arrived at 10:00 instead of 09:00 today\"");
  return lines.join("\n") + "\n";
}

export const scheduler: PilotTask = {
  id: "scheduler",
  issue: `Since the clocks changed at the end of March, our Berlin 09:00 daily report arrives at 10:00, and the New York weekly digest will drift the same way in November. logs/scheduler.log has a month of dispatches. Jobs must run at the same local wall-clock time every day or week, whatever the time zone does. Fix the scheduler.`,
  core: {
    "scheduler/__init__.py": "",
    "scheduler/specs.py": `from dataclasses import dataclass\n\n\n@dataclass(frozen=True)\nclass JobSpec:\n    kind: str  # "daily" or "weekly"\n    hour: int\n    minute: int\n    tz: str\n\n\ndef parse(text):\n    """Parses specs like 'daily 09:00 Europe/Berlin'."""\n    kind, hhmm, tz = text.split()\n    if kind not in ("daily", "weekly"):\n        raise ValueError(f"unknown schedule kind: {kind}")\n    hour, minute = (int(x) for x in hhmm.split(":"))\n    return JobSpec(kind, hour, minute, tz)\n`,
    "scheduler/tzutil.py": `from datetime import timezone\nfrom zoneinfo import ZoneInfo\n\n\ndef to_utc(local_naive, tz_name):\n    """A naive local wall-clock time in tz_name, as an aware UTC datetime."""\n    return local_naive.replace(tzinfo=ZoneInfo(tz_name)).astimezone(timezone.utc)\n\n\ndef to_local(utc_dt, tz_name):\n    """An aware datetime, as an aware datetime in tz_name."""\n    return utc_dt.astimezone(ZoneInfo(tz_name))\n`,
    "scheduler/engine.py": `from datetime import datetime, timedelta\n\nfrom .tzutil import to_local, to_utc\n\nSTEP_DAYS = {"daily": 1, "weekly": 7}\n\n\ndef first_run(spec, start_date):\n    """The first run on start_date (a date in the job's zone), as an aware UTC datetime."""\n    local = datetime(start_date.year, start_date.month, start_date.day, spec.hour, spec.minute)\n    return to_utc(local, spec.tz)\n\n\ndef next_run(spec, previous_utc):\n    """The run after previous_utc, as an aware UTC datetime."""\n    return previous_utc + timedelta(days=STEP_DAYS[spec.kind])\n`,
    "tests/__init__.py": "",
    "tests/test_engine.py": `import unittest\nfrom datetime import date, datetime, timezone\n\nfrom scheduler.engine import first_run, next_run\nfrom scheduler.specs import parse\n\n\nclass EngineTest(unittest.TestCase):\n    def test_first_run_in_winter(self):\n        spec = parse("daily 09:00 Europe/Berlin")\n        self.assertEqual(first_run(spec, date(2026, 2, 10)), datetime(2026, 2, 10, 8, 0, tzinfo=timezone.utc))\n\n    def test_next_daily_run(self):\n        spec = parse("daily 09:00 Europe/Berlin")\n        self.assertEqual(next_run(spec, datetime(2026, 2, 10, 8, 0, tzinfo=timezone.utc)), datetime(2026, 2, 11, 8, 0, tzinfo=timezone.utc))\n`,
  },
  excerpt: {
    "logs/excerpt.log": `2026-03-28T08:00:00Z dispatch job=reports.daily spec="daily 09:00 Europe/Berlin" local=09:00 worker=2 queue_ms=41\n2026-03-29T08:00:00Z dispatch job=reports.daily spec="daily 09:00 Europe/Berlin" local=10:00 worker=1 queue_ms=63\n2026-03-30T08:00:00Z dispatch job=reports.daily spec="daily 09:00 Europe/Berlin" local=10:00 worker=3 queue_ms=12\n`,
  },
  extra: (r) => ({
    ...fillerTree(r, "scheduler/jobs", 44),
    ...fillerTree(r, "scheduler/notify", 40),
    "docs/RUNBOOK.md": fillerDoc(r, "Scheduler runbook", 140),
    "logs/scheduler.log": schedulerLog(r),
  }),
  hidden: {
    "tests_hidden/__init__.py": "",
    "tests_hidden/test_dst.py": `import unittest\nfrom datetime import date, datetime, timezone\n\nfrom scheduler.engine import first_run, next_run\nfrom scheduler.specs import parse\n\nUTC = timezone.utc\n\n\nclass DstTest(unittest.TestCase):\n    def test_berlin_daily_across_spring_forward(self):\n        spec = parse("daily 09:00 Europe/Berlin")\n        first = first_run(spec, date(2026, 3, 28))\n        self.assertEqual(first, datetime(2026, 3, 28, 8, 0, tzinfo=UTC))\n        second = next_run(spec, first)\n        self.assertEqual(second, datetime(2026, 3, 29, 7, 0, tzinfo=UTC))\n        self.assertEqual(next_run(spec, second), datetime(2026, 3, 30, 7, 0, tzinfo=UTC))\n\n    def test_new_york_weekly_across_fall_back(self):\n        spec = parse("weekly 09:00 America/New_York")\n        first = first_run(spec, date(2026, 10, 29))\n        self.assertEqual(first, datetime(2026, 10, 29, 13, 0, tzinfo=UTC))\n        self.assertEqual(next_run(spec, first), datetime(2026, 11, 5, 14, 0, tzinfo=UTC))\n\n    def test_utc_job_unchanged(self):\n        spec = parse("daily 02:30 UTC")\n        self.assertEqual(next_run(spec, datetime(2026, 3, 28, 2, 30, tzinfo=UTC)), datetime(2026, 3, 29, 2, 30, tzinfo=UTC))\n`,
  },
  fix: {
    file: "scheduler/engine.py",
    from: "    return previous_utc + timedelta(days=STEP_DAYS[spec.kind])\n",
    to: "    local = to_local(previous_utc, spec.tz).replace(tzinfo=None)\n    return to_utc(local + timedelta(days=STEP_DAYS[spec.kind]), spec.tz)\n",
  },
};
