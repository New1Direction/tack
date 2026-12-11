/** Task: the rate limiter prunes with a window in seconds against a clock in milliseconds, so it never limits. */
import { fillerDoc, fillerTree, int, pick, timestamps, type Rng } from "../filler.ts";
import type { PilotTask } from "../types.ts";

const CLIENTS = ["acme", "globex", "initech", "umbrella", "hooli", "stark", "wayne", "tyrell"];

function gatewayLog(r: Rng): string {
  const lines: string[] = [];
  const t = timestamps("2026-03-12T09:00:00Z", 1);
  for (let i = 0; i < 3000; i++) {
    const ts = t.next().value as string;
    const client = r() < 0.15 ? "initech" : pick(r, CLIENTS);
    lines.push(`${ts} gateway client=${client} path=/v2/${pick(r, ["orders", "items", "users", "quotes"])} status=200 limited=false latency_ms=${int(r, 3, 220)}`);
    if (i % 300 === 299) {
      lines.push(`${ts} metrics client=initech requests_last_60s=${int(r, 140, 260)} limit_per_60s=100 throttled_last_60s=0 OVER_LIMIT`);
    }
  }
  return lines.join("\n") + "\n";
}

export const limiter: PilotTask = {
  id: "limiter",
  issue: `Our API gateway never throttles anyone. initech regularly sends over 200 requests a minute against a limit of 100 per 60 seconds (see the metrics lines in logs/gateway.log), and nobody has ever been limited. config/limits.json has the limits. Find the cause and fix the limiter so it enforces the configured limit over the configured window.`,
  core: {
    "gateway/__init__.py": "",
    "gateway/limiter.py": `import time\n\n\nclass Limiter:\n    """Sliding-window limiter: at most \`limit\` requests per key in any \`window_s\` seconds."""\n\n    def __init__(self, limit, window_s, clock=time.monotonic):\n        self.limit = limit\n        self.window_s = window_s\n        self.clock = clock\n        self.hits = {}\n\n    def allow(self, key):\n        now = self.clock() * 1000  # milliseconds, for finer resolution\n        recent = [t for t in self.hits.get(key, []) if t > now - self.window_s]\n        if len(recent) >= self.limit:\n            self.hits[key] = recent\n            return False\n        self.hits[key] = recent + [now]\n        return True\n`,
    "gateway/config.py": `import json\nimport pathlib\n\nfrom .limiter import Limiter\n\nCONFIG = pathlib.Path(__file__).parent.parent / "config" / "limits.json"\n\n\ndef build_limiter():\n    cfg = json.loads(CONFIG.read_text())\n    return Limiter(cfg["limit"], cfg["window_seconds"])\n`,
    "config/limits.json": `{\n  "limit": 100,\n  "window_seconds": 60\n}\n`,
    "tests/__init__.py": "",
    "tests/test_limiter.py": `import unittest\n\nfrom gateway.limiter import Limiter\n\n\nclass LimiterTest(unittest.TestCase):\n    def test_first_request_allowed(self):\n        self.assertTrue(Limiter(1, 60).allow("a"))\n`,
  },
  excerpt: {
    "logs/excerpt.log": `2026-03-12T09:04:59Z gateway client=initech path=/v2/orders status=200 limited=false latency_ms=41\n2026-03-12T09:04:59Z metrics client=initech requests_last_60s=212 limit_per_60s=100 throttled_last_60s=0 OVER_LIMIT\n`,
  },
  extra: (r) => ({
    ...fillerTree(r, "gateway/handlers", 24),
    ...fillerTree(r, "gateway/middleware", 20),
    "docs/GATEWAY.md": fillerDoc(r, "Gateway", 60),
    "logs/gateway.log": gatewayLog(r),
  }),
  hidden: {
    "tests_hidden/__init__.py": "",
    "tests_hidden/test_window.py": `import unittest\n\nfrom gateway.limiter import Limiter\n\n\nclass Clock:\n    def __init__(self):\n        self.t = 1000.0\n\n    def __call__(self):\n        return self.t\n\n\nclass WindowTest(unittest.TestCase):\n    def test_limits_within_window(self):\n        c = Clock()\n        lim = Limiter(3, 10, clock=c)\n        self.assertEqual([lim.allow("k") for _ in range(3)], [True, True, True])\n        c.t += 1\n        self.assertFalse(lim.allow("k"))\n\n    def test_allows_after_window(self):\n        c = Clock()\n        lim = Limiter(2, 10, clock=c)\n        lim.allow("k"); lim.allow("k")\n        c.t += 5\n        self.assertFalse(lim.allow("k"))\n        c.t += 6\n        self.assertTrue(lim.allow("k"))\n\n    def test_keys_are_separate(self):\n        c = Clock()\n        lim = Limiter(1, 10, clock=c)\n        self.assertTrue(lim.allow("a"))\n        self.assertTrue(lim.allow("b"))\n        self.assertFalse(lim.allow("a"))\n`,
  },
  fix: { file: "gateway/limiter.py", from: "        now = self.clock() * 1000  # milliseconds, for finer resolution\n", to: "        now = self.clock()\n" },
};
