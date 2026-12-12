/**
 * The cut nudge (--cut-nudge): a concrete suggestion to cut large, older blocks.
 * It fires once context reaches 40k and some block is at least 3 turns old, then
 * again after each further 30k of growth, at most 3 times. It lists only blocks the
 * model has already seen, never the results it is about to read for the first time.
 */
import type { BlockSize } from "./cut.ts";

export const NUDGE_START_TOKENS = 40_000;
export const NUDGE_STEP_TOKENS = 30_000;
export const NUDGE_MAX = 3;
export const NUDGE_MIN_AGE_TURNS = 3;
export const NUDGE_BLOCKS = 3;

export interface NudgeState {
  /** Context size at the end of the current turn. */
  contextNow: number;
  /** The turn that just ended. */
  turn: number;
  /** Context size at each earlier nudge, oldest first. */
  firedAt: readonly number[];
  /** The turn each tool block in the transcript came from. */
  blockTurns: readonly number[];
}

export function shouldNudge({ contextNow, turn, firedAt, blockTurns }: NudgeState): boolean {
  if (firedAt.length >= NUDGE_MAX) return false;
  const threshold = firedAt.length ? firedAt.at(-1)! + NUDGE_STEP_TOKENS : NUDGE_START_TOKENS;
  return contextNow >= threshold && blockTurns.some(t => turn - t >= NUDGE_MIN_AGE_TURNS);
}

const kTokens = (n: number) => `${Math.round(n / 1000)}k`;

export function cutNudge(contextNow: number, biggest: readonly Pick<BlockSize, "id" | "tool" | "chars">[], shell = true): string {
  const list = biggest.map(b => `${b.id} (${b.tool}, ${b.chars.toLocaleString("en-US")} chars)`).join(", ");
  const ids = biggest.map(b => b.id).join(" ");
  const source = biggest.some(b => b.id.includes("@")) ? "For IDs ending in @RUN, use that earlier run's log. " : "";
  return `Context is ${kTokens(contextNow)} tokens. Largest blocks you have already seen: ${list}. ` +
    "Nothing is lost by cutting: a cut block becomes a one-line pointer and its full output stays in the execution log " +
    (shell ? '(jq on "$TACK_LOG" gets it back). ' : "(the read tool can read it back). ") + source +
    `To cut ${biggest.length === 1 ? "it" : `these ${biggest.length}`}: ` +
    (shell ? `"$TACK_BIN" cut ${ids}` : `call cut with {"blocks": ${JSON.stringify(biggest.map(b => b.id))}}`);
}
