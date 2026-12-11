/**
 * Deterministic filler for the context pilot's repos: plausible Python modules that have nothing to do
 * with the bug, and long logs with the evidence buried in them. Seeded, so every run gets the same repo.
 */

export type Rng = () => number;

/** mulberry32: small, fast, and the same everywhere. */
export function rng(seed: number): Rng {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const pick = <T>(r: Rng, xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!;
export const int = (r: Rng, lo: number, hi: number): number => lo + Math.floor(r() * (hi - lo + 1));

const NOUNS = ["account", "batch", "channel", "customer", "export", "ledger", "order", "partner", "payout", "plan",
  "quota", "receipt", "region", "report", "segment", "shipment", "statement", "ticket", "vendor", "voucher", "window", "workspace"];
const VERBS = ["normalize", "validate", "summarize", "merge", "group", "format", "score", "filter", "rank", "split", "audit", "reconcile"];
const FIELDS = ["amount", "count", "status", "created_at", "owner", "priority", "label", "weight", "limit", "code", "notes", "tier"];

function fn(r: Rng): string {
  const verb = pick(r, VERBS), noun = pick(r, NOUNS), field = pick(r, FIELDS), other = pick(r, FIELDS);
  const name = `${verb}_${noun}s`;
  const k = int(r, 2, 9);
  const bodies = [
    `    out = []\n    for item in items:\n        if item.get("${field}") is None:\n            continue\n        value = item["${field}"]\n        if isinstance(value, str):\n            value = value.strip()\n        out.append({**item, "${field}": value})\n    return out`,
    `    totals = {}\n    for item in items:\n        key = item.get("${field}", "unknown")\n        totals[key] = totals.get(key, 0) + int(item.get("${other}", 0) or 0)\n    return dict(sorted(totals.items(), key=lambda kv: (-kv[1], str(kv[0]))))`,
    `    if not items:\n        return []\n    ranked = sorted(items, key=lambda item: (item.get("${field}") or 0, item.get("${other}") or ""), reverse=True)\n    return ranked[:${k * 10}]`,
    `    seen = set()\n    result = []\n    for item in items:\n        marker = (item.get("${field}"), item.get("${other}"))\n        if marker in seen:\n            continue\n        seen.add(marker)\n        result.append(item)\n    return result`,
    `    problems = []\n    for index, item in enumerate(items):\n        if "${field}" not in item:\n            problems.append(f"row {index}: missing ${field}")\n        elif len(str(item["${field}"])) > ${k * 16}:\n            problems.append(f"row {index}: ${field} too long")\n    return problems`,
  ];
  return `def ${name}(items):\n    """${verb[0]!.toUpperCase()}${verb.slice(1)} ${noun} records by ${field}."""\n${pick(r, bodies)}\n`;
}

/** A filler module of `count` functions. */
export function fillerModule(r: Rng, count: number): string {
  const parts = [`"""Helpers for ${pick(r, NOUNS)} ${pick(r, NOUNS)} processing."""\n`];
  for (let i = 0; i < count; i++) parts.push(fn(r));
  return parts.join("\n");
}

/** `n` filler modules under `dir`, named after nouns, about 1.5k tokens each. */
export function fillerTree(r: Rng, dir: string, n: number): Record<string, string> {
  const files: Record<string, string> = { [`${dir}/__init__.py`]: "" };
  const used = new Set<string>();
  while (Object.keys(files).length <= n) {
    const name = `${pick(r, NOUNS)}_${pick(r, VERBS)}`;
    if (used.has(name)) continue;
    used.add(name);
    files[`${dir}/${name}.py`] = fillerModule(r, int(r, 6, 10));
  }
  return files;
}

/** Long prose docs, mostly irrelevant, to sit next to the code. */
export function fillerDoc(r: Rng, title: string, paragraphs: number): string {
  const out = [`# ${title}\n`];
  for (let p = 0; p < paragraphs; p++) {
    const s = [];
    for (let i = 0; i < int(r, 3, 6); i++) {
      s.push(`The ${pick(r, NOUNS)} service ${pick(r, ["now", "still", "no longer", "occasionally"])} ${pick(r, VERBS)}s ${pick(r, NOUNS)} data before the ${pick(r, NOUNS)} step.`);
    }
    out.push(s.join(" ") + "\n");
  }
  return out.join("\n");
}

/** Log timestamps, one per `stepSeconds`, from `start`. */
export function* timestamps(start: string, stepSeconds: number): Generator<string> {
  let t = Date.parse(start);
  for (;;) {
    yield new Date(t).toISOString().replace(".000Z", "Z");
    t += stepSeconds * 1000;
  }
}
