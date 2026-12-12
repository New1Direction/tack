import { contextTokens, type Usage } from "./types.ts";

/** USD per million tokens. */
export interface Rates {
  in: number;
  out: number;
  cacheRead: number;
  /** Write price at the default cache lifetime (Anthropic 5 minutes, OpenAI 30 minutes). */
  cacheWrite: number;
  /** Write price at the extended lifetime (Anthropic 1 hour, OpenAI 12 hours). */
  cacheWriteExtended?: number;
}

interface PriceEntry extends Rates {
  /** Requests whose context is above this many tokens use `long` rates for the whole request. */
  longAbove?: number;
  long?: Rates;
}

// List prices checked 2026-12-10. Matched by model-name prefix, longest prefix first.
// Anthropic: https://platform.claude.com/docs/en/about-claude/pricing (5m and 1h cache writes, cache hits;
//   hits are 0.025x input on Fable 5.2, 0.05x on Opus and Sonnet 5.5, 0.1x on other models).
// OpenAI: https://developers.openai.com/api/docs/pricing, standard tier (30m and 12h writes; long context above 272K)
//   and https://developers.openai.com/api/docs/guides/prompt-caching (writes 1.25x for 30m, 2.5x for 12h on GPT-5.6+).
// Pass --price to override, or add rows here.
const TABLE: Array<[string, PriceEntry]> = [
  ["claude-fable-5-2", { in: 8, out: 40, cacheRead: 0.2, cacheWrite: 10, cacheWriteExtended: 16 }],
  ["claude-opus-5-5", { in: 4, out: 20, cacheRead: 0.2, cacheWrite: 5, cacheWriteExtended: 8 }],
  ["claude-sonnet-5-5", { in: 2, out: 10, cacheRead: 0.1, cacheWrite: 2.5, cacheWriteExtended: 4 }],
  [
    "claude-haiku-5-5",
    {
      in: 0.1, out: 0.5, cacheRead: 0.01, cacheWrite: 0.125, cacheWriteExtended: 0.2,
      longAbove: 100_000,
      long: { in: 0.5, out: 2.5, cacheRead: 0.05, cacheWrite: 0.625, cacheWriteExtended: 1 },
    },
  ],
  [
    "gpt-6.2-sol",
    {
      in: 2, out: 10, cacheRead: 0.1, cacheWrite: 2.5, cacheWriteExtended: 5,
      longAbove: 272_000,
      long: { in: 4, out: 15, cacheRead: 0.2, cacheWrite: 5, cacheWriteExtended: 10 },
    },
  ],
  [
    "gpt-6.3-astra",
    {
      in: 8, out: 40, cacheRead: 0.4, cacheWrite: 10, cacheWriteExtended: 20,
      longAbove: 272_000,
      long: { in: 16, out: 60, cacheRead: 0.8, cacheWrite: 20, cacheWriteExtended: 40 },
    },
  ],
  [
    "gpt-6.2-astra",
    {
      in: 8, out: 40, cacheRead: 0.4, cacheWrite: 10, cacheWriteExtended: 20,
      longAbove: 272_000,
      long: { in: 16, out: 60, cacheRead: 0.8, cacheWrite: 20, cacheWriteExtended: 40 },
    },
  ],
  [
    "gpt-6-sol",
    {
      in: 2, out: 10, cacheRead: 0.2, cacheWrite: 2.5, cacheWriteExtended: 5,
      longAbove: 272_000,
      long: { in: 4, out: 15, cacheRead: 0.4, cacheWrite: 5, cacheWriteExtended: 10 },
    },
  ],
];

export const PRICED_MODELS = TABLE.map(([model]) => model);

export function lookupRates(model: string, override?: Rates): PriceEntry | null {
  if (override) return override;
  const m = model.toLowerCase();
  const hits = TABLE.filter(([prefix]) => m.startsWith(prefix)).sort((a, b) => b[0].length - a[0].length);
  return hits[0]?.[1] ?? null;
}

/** Returns null when the model has no known price. */
export function estimateCostUsd(model: string, usage: Usage, override?: Rates, extendedTtl = false): number | null {
  const entry = lookupRates(model, override);
  if (!entry) return null;
  const r: Rates =
    entry.longAbove !== undefined && entry.long && contextTokens(usage) > entry.longAbove ? entry.long : entry;
  return (
    (usage.inputTokens * r.in +
      usage.cacheReadTokens * r.cacheRead +
      usage.cacheWriteTokens * (extendedTtl ? r.cacheWriteExtended ?? r.cacheWrite : r.cacheWrite) +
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
