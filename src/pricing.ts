import { contextTokens, type Usage } from "./types.ts";

/** USD per million tokens. */
export interface Rates {
  in: number;
  out: number;
  cacheRead: number;
  cacheWrite: number;
}

interface PriceEntry extends Rates {
  /** Requests whose context is above this many tokens use `long` rates for the whole request. */
  longAbove?: number;
  long?: Rates;
}

// List prices checked 2026-12-09. Matched by model-name prefix, longest prefix first.
// Pass --price to override, or add rows here.
const TABLE: Array<[string, PriceEntry]> = [
  ["claude-opus-5-5", { in: 4, out: 20, cacheRead: 0.2, cacheWrite: 5 }],
  ["claude-sonnet-5-5", { in: 2, out: 10, cacheRead: 0.1, cacheWrite: 2.5 }],
  [
    "claude-haiku-5-5",
    {
      in: 0.1, out: 0.5, cacheRead: 0.01, cacheWrite: 0.125,
      longAbove: 100_000,
      long: { in: 0.5, out: 2.5, cacheRead: 0.05, cacheWrite: 0.625 },
    },
  ],
  [
    "gpt-6.2-sol",
    {
      in: 2, out: 10, cacheRead: 0.1, cacheWrite: 2.5,
      longAbove: 272_000,
      long: { in: 4, out: 15, cacheRead: 0.2, cacheWrite: 5 },
    },
  ],
  ["gpt-6.2-astra", { in: 8, out: 40, cacheRead: 0.4, cacheWrite: 10 }],
  ["gpt-6-sol", { in: 2, out: 10, cacheRead: 0.2, cacheWrite: 2.5 }],
];

export function lookupRates(model: string, override?: Rates): PriceEntry | null {
  if (override) return override;
  const m = model.toLowerCase();
  const hits = TABLE.filter(([prefix]) => m.startsWith(prefix)).sort((a, b) => b[0].length - a[0].length);
  return hits[0]?.[1] ?? null;
}

/** Returns null when the model has no known price. */
export function estimateCostUsd(model: string, usage: Usage, override?: Rates): number | null {
  const entry = lookupRates(model, override);
  if (!entry) return null;
  const r: Rates =
    entry.longAbove !== undefined && entry.long && contextTokens(usage) > entry.longAbove ? entry.long : entry;
  return (
    (usage.inputTokens * r.in +
      usage.cacheReadTokens * r.cacheRead +
      usage.cacheWriteTokens * r.cacheWrite +
      usage.outputTokens * r.out) /
    1_000_000
  );
}

/** Parses "in,out[,cacheRead[,cacheWrite]]" (USD per million tokens). */
export function parsePriceFlag(flag: string): Rates {
  const nums = flag.split(",").map((s) => Number(s.trim()));
  if (nums.length < 2 || nums.some((n) => !Number.isFinite(n) || n < 0)) {
    throw new Error(`--price must be "in,out[,cacheRead[,cacheWrite]]" in USD per million tokens, got "${flag}"`);
  }
  const [inR, out, cacheRead, cacheWrite] = nums as [number, number, number?, number?];
  return { in: inR, out, cacheRead: cacheRead ?? inR * 0.1, cacheWrite: cacheWrite ?? inR * 1.25 };
}
