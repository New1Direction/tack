import { decideCuts, type CutDecision, type CutMoment } from "./cache-policy.ts";
import { tokensOf } from "./cut.ts";
import type { Message, ProviderOutput } from "./types.ts";

/** Item types that hold a model's reasoning: Anthropic thinking blocks and OpenAI Responses reasoning items. */
const REASONING_TYPES = new Set(["thinking", "redacted_thinking", "reasoning"]);

/** Characters of reasoning in one stored provider output (its JSON size, a stand-in for tokens). */
export function reasoningChars(output: ProviderOutput): number {
  return output.filter((item) => REASONING_TYPES.has(String(item.type))).reduce((n, item) => n + JSON.stringify(item).length, 0);
}

/**
 * Whether to stop replaying earlier turns' reasoning now, by the same break-even rule as a cut:
 * removed reasoning tokens against the tokens after the first reasoning block, which must be re-cached.
 */
export function decideDropThinking(messages: Message[], reasoning: number, moment: Omit<CutMoment, "taskStart">): CutDecision & { removedTokens: number; afterTokens: number } {
  const first = messages.findIndex((m) => m.providerOutput);
  const removedTokens = tokensOf(reasoning);
  const afterTokens = first < 0 ? 0 : Math.max(0, tokensOf(JSON.stringify(messages.slice(first)).length) - removedTokens);
  return { ...decideCuts([{ id: "thinking", removedTokens, afterTokens }], { ...moment, taskStart: false }), removedTokens, afterTokens };
}
