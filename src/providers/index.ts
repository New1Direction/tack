import type { Provider, ProviderName } from "../types.ts";
import { AnthropicProvider } from "./anthropic.ts";
import { ChatGPTAuth } from "./chatgpt-auth.ts";
import type { RetryOptions } from "./http.ts";
import { ResponsesProvider } from "./responses.ts";
import type { CacheTtl } from "../cache-policy.ts";

export const PROVIDERS: ProviderName[] = ["claude-api", "openai-api", "chatgpt-sub"];

export const DEFAULT_MODELS: Record<ProviderName, string> = {
  "claude-api": "claude-sonnet-5-5",
  "openai-api": "gpt-6.2-sol",
  "chatgpt-sub": "gpt-6.2-sol",
};

export function createProvider(
  name: ProviderName,
  model: string,
  opts: { maxTokens: number; onRetry: RetryOptions["onRetry"]; runId: string; cacheTtl?: CacheTtl },
): Provider {
  switch (name) {
    case "claude-api": {
      const key = process.env.ANTHROPIC_API_KEY;
      if (!key) throw new Error("ANTHROPIC_API_KEY is not set.");
      return new AnthropicProvider(model, key, opts.maxTokens, { onRetry: opts.onRetry }, undefined, opts.cacheTtl);
    }
    case "openai-api": {
      const key = process.env.OPENAI_API_KEY;
      if (!key) throw new Error("OPENAI_API_KEY is not set.");
      return new ResponsesProvider(name, model, { token: async () => key }, { onRetry: opts.onRetry, cacheKey: opts.runId, cacheTtl: opts.cacheTtl });
    }
    case "chatgpt-sub":
      return new ResponsesProvider(name, model, new ChatGPTAuth(), { onRetry: opts.onRetry, cacheKey: opts.runId });
  }
}
