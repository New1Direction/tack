/** Task: the permission cache stores a role's result computed mid-walk, missing inherited permissions. */
import { fillerDoc, fillerTree, int, pick, timestamps, type Rng } from "../filler.ts";
import type { PilotTask } from "../types.ts";

const role = (permissions: string[], inherits: string[] = []) => JSON.stringify({ permissions, inherits }, null, 2) + "\n";

const AREAS = ["orders", "catalog", "shipping", "support", "marketing", "payroll", "hr", "inventory", "returns", "partners"];

function otherRoles(r: Rng): Record<string, string> {
  const files: Record<string, string> = {};
  const names: string[] = [];
  for (const area of AREAS) {
    for (const level of ["viewer", "editor", "admin"]) {
      const name = `${area}_${level}`;
      const perms = [`${area}.view`, ...(level !== "viewer" ? [`${area}.edit`] : []), ...(level === "admin" ? [`${area}.admin`, `${area}.export`] : [])];
      const inherits = level === "viewer" ? (r() < 0.5 ? ["reader"] : []) : [`${area}_${level === "editor" ? "viewer" : "editor"}`];
      if (level === "admin" && r() < 0.3 && names.length) inherits.push(pick(r, names));
      files[`perms/roles/${name}.json`] = role(perms, inherits);
      names.push(name);
    }
  }
  return files;
}

function authLog(r: Rng): string {
  const t = timestamps("2026-03-16T07:00:00Z", 23);
  const users = ["sam", "lee", "ana", "raj", "kim", "ola", "mia", "tom", "eva", "joe"];
  const lines: string[] = [];
  let auditorSince = false;
  for (let i = 0; i < 2800; i++) {
    if (r() < 0.002) {
      auditorSince = false;
      lines.push(`${t.next().value} service=auth event=restart`);
      continue;
    }
    const user = pick(r, users);
    const roleName = r() < 0.05 ? "auditor" : r() < 0.25 ? "billing_viewer" : `${pick(r, AREAS)}_${pick(r, ["viewer", "editor", "admin"])}`;
    if (roleName === "auditor") auditorSince = true;
    if (r() < 0.3) {
      lines.push(`${t.next().value} service=auth event=login user=${user} role=${roleName}`);
      continue;
    }
    const perm = roleName === "billing_viewer" ? pick(r, ["reports.view", "billing.export.view", "billing.view"]) : `${pick(r, AREAS)}.view`;
    const denied = roleName === "billing_viewer" && perm === "reports.view" && auditorSince;
    lines.push(`${t.next().value} service=auth event=${denied ? "deny" : "allow"} user=${user} role=${roleName} perm=${perm} latency_ms=${int(r, 1, 40)}`);
  }
  return lines.join("\n") + "\n";
}

export const perms: PilotTask = {
  id: "perms",
  issue: `Billing viewers keep losing access to reports: they get "permission denied" on reports.view, which they inherit from the reader role. A restart fixes it for a while. logs/auth.log covers the last few days. Find the cause and fix it so every role always gets all the permissions it inherits, however many times and in whatever order roles are resolved.`,
  core: {
    "perms/__init__.py": "",
    "perms/resolve.py": `"""A role's permissions: its own plus everything it inherits, resolved once and cached."""\nimport json\nimport pathlib\n\nROLES_DIR = pathlib.Path(__file__).parent / "roles"\n_cache = {}\n\n\ndef load(name):\n    return json.loads((ROLES_DIR / f"{name}.json").read_text())\n\n\ndef permissions(role, _seen=None):\n    seen = _seen if _seen is not None else set()\n    if role in seen:\n        return set()  # inheritance cycle, or already counted on this walk\n    seen.add(role)\n    if role in _cache:\n        return set(_cache[role])\n    data = load(role)\n    perms = set(data.get("permissions", []))\n    for parent in data.get("inherits", []):\n        perms |= permissions(parent, seen)\n    _cache[role] = perms\n    return set(perms)\n\n\ndef allowed(role, perm):\n    return perm in permissions(role)\n`,
    "perms/roles/reader.json": role(["reports.view", "dashboard.view"]),
    "perms/roles/billing_viewer.json": role(["billing.view", "billing.export.view"], ["reader"]),
    "perms/roles/auditor.json": role(["audit.view"], ["reader", "billing_viewer"]),
    "tests/__init__.py": "",
    "tests/test_resolve.py": `import unittest\n\nfrom perms.resolve import allowed, permissions\n\n\nclass ResolveTest(unittest.TestCase):\n    def test_reader(self):\n        self.assertEqual(permissions("reader"), {"reports.view", "dashboard.view"})\n\n    def test_auditor_gets_billing_exports(self):\n        self.assertTrue(allowed("auditor", "billing.export.view"))\n`,
  },
  excerpt: {
    "logs/excerpt.log": `2026-03-17T09:00:02Z service=auth event=restart\n2026-03-17T09:00:25Z service=auth event=allow user=sam role=billing_viewer perm=reports.view latency_ms=4\n2026-03-17T09:00:48Z service=auth event=login user=mia role=auditor\n2026-03-17T09:01:11Z service=auth event=allow user=mia role=auditor perm=audit.view latency_ms=6\n2026-03-17T09:01:34Z service=auth event=deny user=lee role=billing_viewer perm=reports.view latency_ms=3\n`,
  },
  extra: (r) => ({
    ...otherRoles(r),
    ...fillerTree(r, "perms/admin", 22),
    ...fillerTree(r, "perms/audit", 20),
    "docs/ROLES.md": fillerDoc(r, "Roles and access", 50),
    "logs/auth.log": authLog(r),
  }),
  hidden: {
    "tests_hidden/__init__.py": "",
    "tests_hidden/test_inheritance.py": `import importlib\nimport unittest\n\n\ndef fresh():\n    import perms.resolve as resolve\n    return importlib.reload(resolve)\n\n\nclass InheritanceTest(unittest.TestCase):\n    def test_billing_viewer_after_auditor(self):\n        res = fresh()\n        res.permissions("auditor")\n        self.assertEqual(res.permissions("billing_viewer"), {"billing.view", "billing.export.view", "reports.view", "dashboard.view"})\n\n    def test_auditor_after_billing_viewer(self):\n        res = fresh()\n        res.permissions("billing_viewer")\n        self.assertEqual(res.permissions("auditor"), {"audit.view", "billing.view", "billing.export.view", "reports.view", "dashboard.view"})\n\n    def test_repeated_calls_agree(self):\n        res = fresh()\n        first = [res.permissions(r) for r in ("auditor", "billing_viewer", "reader")]\n        second = [res.permissions(r) for r in ("reader", "billing_viewer", "auditor")]\n        self.assertEqual(first, second[::-1])\n`,
  },
  fix: { file: "perms/resolve.py", from: "    _cache[role] = perms\n", to: "    if _seen is None:\n        _cache[role] = perms\n" },
};
