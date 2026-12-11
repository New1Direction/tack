/** Task: event deduplication keys on (user, second), so distinct events in the same second are dropped. */
import { fillerDoc, fillerTree, int, pick, timestamps, type Rng } from "../filler.ts";
import type { PilotTask } from "../types.ts";

const USERS = ["u-1042", "u-2210", "u-3307", "u-4471", "u-5530", "u-6612", "u-7781", "u-8890"];
const KINDS = ["page_view", "click", "add_to_cart", "checkout", "search", "login", "logout"];

function ingestLog(r: Rng): string {
  const lines: string[] = [];
  const t = timestamps("2026-03-10T00:00:00Z", 3);
  let id = 900000;
  for (let i = 0; i < 2500; i++) {
    const ts = t.next().value as string;
    const user = pick(r, USERS);
    const burst = r() < 0.06 ? int(r, 2, 3) : 1;
    let accepted = 0;
    for (let b = 0; b < burst; b++) {
      const ms = String(int(r, 0, 999)).padStart(3, "0");
      const evid = `ev-${id++}`;
      const dup = b > 0;
      lines.push(`${ts.replace("Z", `.${ms}Z`)} ingest event=${evid} user=${user} kind=${pick(r, KINDS)} ${dup ? "result=dropped reason=duplicate" : "result=accepted"}`);
      if (!dup) accepted++;
    }
    if (burst > 1) lines.push(`${ts} reconcile user=${user} upstream_count=${burst} stored_count=${accepted} MISMATCH`);
    if (r() < 0.02) {
      const evid = `ev-${id - 1}`;
      lines.push(`${ts} ingest event=${evid} user=${user} kind=retry result=dropped reason=duplicate`);
    }
  }
  return lines.join("\n") + "\n";
}

export const dedupe: PilotTask = {
  id: "dedupe",
  issue: `Our analytics are undercounting. The upstream tracker says some users sent 2 or 3 events, but we stored only 1, and the reconcile lines in logs/ingest.log flag it. Retries of the same event must still be stored only once. Find the cause and fix it so every distinct event is kept and true duplicates are dropped.`,
  core: {
    "events/__init__.py": "",
    "events/keys.py": `"""Keys used to recognise an event we have already stored."""\n\n\ndef event_key(event):\n    """Upstream retries resend the same event, so we key on who sent it and when."""\n    return f"{event['user']}:{event['ts'][:19]}"\n`,
    "events/ingest.py": `from .keys import event_key\n\n\nclass Ingestor:\n    def __init__(self):\n        self.seen = set()\n        self.stored = []\n\n    def ingest(self, event):\n        """Stores the event unless it is a duplicate. Returns True if stored."""\n        key = event_key(event)\n        if key in self.seen:\n            return False\n        self.seen.add(key)\n        self.stored.append(event)\n        return True\n`,
    "docs/EVENTS.md": `# Event format\n\nEvery event has a unique \`id\` assigned by the upstream tracker (\`ev-<number>\`), a \`user\`, a \`kind\`, and an ISO-8601 \`ts\` with milliseconds. When the tracker retries a delivery it resends the same \`id\`; the retry's \`ts\` may be re-stamped.\n`,
    "tests/__init__.py": "",
    "tests/test_ingest.py": `import unittest\n\nfrom events.ingest import Ingestor\n\n\nclass IngestTest(unittest.TestCase):\n    def test_stores_an_event(self):\n        ing = Ingestor()\n        self.assertTrue(ing.ingest({"id": "ev-1", "user": "u-1", "kind": "click", "ts": "2026-03-10T00:00:00.120Z"}))\n        self.assertEqual(len(ing.stored), 1)\n`,
  },
  excerpt: {
    "logs/excerpt.log": `2026-03-10T01:12:09.120Z ingest event=ev-901544 user=u-3307 kind=click result=accepted\n2026-03-10T01:12:09.871Z ingest event=ev-901545 user=u-3307 kind=add_to_cart result=dropped reason=duplicate\n2026-03-10T01:12:09Z reconcile user=u-3307 upstream_count=2 stored_count=1 MISMATCH\n`,
  },
  extra: (r) => ({
    ...fillerTree(r, "events/sinks", 22),
    ...fillerTree(r, "events/enrich", 22),
    "docs/PIPELINE.md": fillerDoc(r, "Pipeline", 60),
    "logs/ingest.log": ingestLog(r),
  }),
  hidden: {
    "tests_hidden/__init__.py": "",
    "tests_hidden/test_dedupe.py": `import unittest\n\nfrom events.ingest import Ingestor\n\n\ndef ev(i, ts, user="u-1"):\n    return {"id": i, "user": user, "kind": "click", "ts": ts}\n\n\nclass DedupeTest(unittest.TestCase):\n    def test_same_second_distinct_events_kept(self):\n        ing = Ingestor()\n        self.assertTrue(ing.ingest(ev("ev-1", "2026-03-10T00:00:00.100Z")))\n        self.assertTrue(ing.ingest(ev("ev-2", "2026-03-10T00:00:00.800Z")))\n        self.assertEqual(len(ing.stored), 2)\n\n    def test_retry_with_new_timestamp_dropped(self):\n        ing = Ingestor()\n        ing.ingest(ev("ev-7", "2026-03-10T00:00:00.100Z"))\n        self.assertFalse(ing.ingest(ev("ev-7", "2026-03-10T00:00:04.000Z")))\n        self.assertEqual(len(ing.stored), 1)\n\n    def test_exact_retry_dropped(self):\n        ing = Ingestor()\n        ing.ingest(ev("ev-9", "2026-03-10T00:00:00.100Z"))\n        self.assertFalse(ing.ingest(ev("ev-9", "2026-03-10T00:00:00.100Z")))\n`,
  },
  fix: { file: "events/keys.py", from: "    return f\"{event['user']}:{event['ts'][:19]}\"\n", to: "    return event[\"id\"]\n" },
};
