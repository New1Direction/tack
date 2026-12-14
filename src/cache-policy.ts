/**
 * When a cut is worth making. A cut makes the provider rewrite the cached prompt after the
 * cut point, so a cut pays now only if the tokens it removes, re-read on every turn left,
 * cost more than rewriting what follows it:
 *
 *   removed x turnsLeft x read > after x (write - read)      (prices as multiples of input)
 *
 * A cut that doesn't pay waits until the rewrite costs nothing extra: the start of a new
 * task, or once the cache has expired. Prices come per model from pricing.ts.
 */
import { lookupRates, type Rates } from "./pricing.ts";
import type { BuiltinProvider, ProviderName } from "./types.ts";

/** "auto": the provider caches on its own and offers no lifetime setting (Chat Completions providers). */
export type CacheTtl = "5m" | "1h" | "30m" | "12h" | "auto";

const MINUTE = 60_000;
// "auto" lifetimes are not documented; 5 minutes is the shortest any provider here uses.
export const TTL_MS: Readonly<Record<CacheTtl, number>> = { "5m": 5 * MINUTE, "1h": 60 * MINUTE, "30m": 30 * MINUTE, "12h": 720 * MINUTE, auto: 5 * MINUTE };

/**
 * Cache lifetimes each provider offers, default first.
 * Anthropic: https://platform.claude.com/docs/en/build-with-claude/prompt-caching
 * OpenAI: https://developers.openai.com/api/docs/guides/prompt-caching ("30m" default, "12h" in the Responses API).
 * The ChatGPT subscription backend is not documented, so it keeps the default. The Claude Code and Gemini CLIs cache on their own.
 */
export const CACHE_TTLS: Readonly<Record<BuiltinProvider, readonly CacheTtl[]>> = {
  "claude-api": ["5m", "1h"],
  "claude-sub": ["auto"],
  "openai-api": ["30m", "12h"],
  "chatgpt-sub": ["30m"],
  "gemini-sub": ["auto"],
};

/** Cache lifetimes a provider offers, default first. Catalog and openai-compatible providers cache on their own. */
export function cacheTtlsFor(provider: ProviderName): readonly CacheTtl[] {
  return (CACHE_TTLS as Record<string, readonly CacheTtl[]>)[provider] ?? ["auto"];
}

const isExtended = (ttl: CacheTtl) => ttl === "1h" || ttl === "12h";

/**
 * Standard multipliers for a model with no price row: Anthropic's 0.1x read, 1.25x (5m) or 2x (1h) write,
 * and OpenAI's 1.25x (30m) or 2.5x (12h) write.
 */
const FALLBACK_WRITE: Readonly<Record<CacheTtl, number>> = { "5m": 1.25, "1h": 2, "30m": 1.25, "12h": 2.5, auto: 1 };
const FALLBACK_READ = 0.1;

/** Cache prices as multiples of the model's uncached input price, and the cache lifetime. */
export interface CacheCosts {
  readonly read: number;
  readonly write: number;
  readonly ttlMs: number;
}

export function cacheCosts(model: string, ttl: CacheTtl, override?: Rates): CacheCosts {
  const r = lookupRates(model, override);
  if (!r || !r.in) return { read: FALLBACK_READ, write: FALLBACK_WRITE[ttl], ttlMs: TTL_MS[ttl] };
  const write = isExtended(ttl) ? r.cacheWriteExtended : r.cacheWrite;
  return { read: r.cacheRead / r.in, write: write === undefined ? FALLBACK_WRITE[ttl] : write / r.in, ttlMs: TTL_MS[ttl] };
}

export const extendedTtl = isExtended;


export interface CutSize {
  /** Tokens the cut removes. */
  removedTokens: number;
  /** Tokens after the cut point, which the provider must write again. */
  afterTokens: number;
}

export function cutPaysNow(cut: CutSize & { turnsLeft: number }, c: CacheCosts): boolean {
  return cut.removedTokens * cut.turnsLeft * c.read > cut.afterTokens * (c.write - c.read);
}

/** auto: each cut applies once it pays. immediate: every cut applies at once. deferred: cuts wait for a new task or an expired cache. */
export type CutTiming = "auto" | "immediate" | "deferred";
export const CUT_TIMINGS: readonly CutTiming[] = ["auto", "immediate", "deferred"];

export interface PendingCut extends CutSize {
  id: string;
}

export interface CutMoment {
  timing: CutTiming;
  /** The next request is the first after a new user message. */
  taskStart: boolean;
  /** Time since the cache was last used. */
  idleMs: number;
  turnsLeft: number;
  costs: CacheCosts;
}

export type CutReason = "immediate" | "task_start" | "cache_expired" | "pays_now" | "waiting";

export interface CutDecision {
  apply: string[];
  wait: string[];
  reason: CutReason;
}

export function decideCuts(pending: readonly PendingCut[], m: CutMoment): CutDecision {
  const ids = pending.map(p => p.id);
  if (m.timing === "immediate") return { apply: ids, wait: [], reason: "immediate" };
  if (m.taskStart) return { apply: ids, wait: [], reason: "task_start" };
  if (m.idleMs >= m.costs.ttlMs) return { apply: ids, wait: [], reason: "cache_expired" };
  if (m.timing === "deferred") return { apply: [], wait: ids, reason: "waiting" };
  const pays = (p: PendingCut) => cutPaysNow({ ...p, turnsLeft: m.turnsLeft }, m.costs);
  return { apply: pending.filter(pays).map(p => p.id), wait: pending.filter(p => !pays(p)).map(p => p.id), reason: "pays_now" };
}
