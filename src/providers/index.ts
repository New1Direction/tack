import type { BuiltinProvider, Provider, ProviderName } from "../types.ts";
import { AnthropicProvider } from "./anthropic.ts";
import { CATALOG, catalogModel, OPENAI_COMPATIBLE, OPENAI_COMPATIBLE_KEY_ENV } from "./catalog.ts";
import { ChatCompletionsProvider } from "./chat-completions.ts";
import { ChatGPTAuth } from "./chatgpt-auth.ts";
import type { RetryOptions } from "./http.ts";
import { ResponsesProvider } from "./responses.ts";
import type { CacheTtl } from "../cache-policy.ts";

const BUILTIN: BuiltinProvider[] = ["claude-api", "openai-api", "chatgpt-sub"];
export const PROVIDERS: ProviderName[] = [...BUILTIN, ...Object.keys(CATALOG).sort(), OPENAI_COMPATIBLE];

export const DEFAULT_MODELS: Record<BuiltinProvider, string> = {
  "claude-api": "claude-sonnet-5-5",
  "openai-api": "gpt-6.2-sol",
  "chatgpt-sub": "gpt-6.2-sol",
};

/** The model used when --model is not given, or undefined when the provider has no default (openai-compatible). */
export function defaultModel(name: ProviderName): string | undefined {
  return (DEFAULT_MODELS as Record<string, string>)[name] ?? Object.keys(CATALOG[name]?.models ?? {})[0];
}

export interface ProviderOptions {
  maxTokens: number;
  onRetry: RetryOptions["onRetry"];
  runId: string;
  cacheTtl?: CacheTtl;
  /** Overrides the provider's address. Required for openai-compatible. */
  baseUrl?: string;
}

export function createProvider(name: ProviderName, model: string, opts: ProviderOptions): Provider {
  switch (name) {
    case "claude-api": {
      const key = process.env.ANTHROPIC_API_KEY;
      if (!key) throw new Error("ANTHROPIC_API_KEY is not set.");
      return new AnthropicProvider(model, key, opts.maxTokens, { onRetry: opts.onRetry }, opts.baseUrl, opts.cacheTtl);
    }
    case "openai-api": {
      const key = process.env.OPENAI_API_KEY;
      if (!key) throw new Error("OPENAI_API_KEY is not set.");
      return new ResponsesProvider(name, model, { token: async () => key }, { onRetry: opts.onRetry, cacheKey: opts.runId, cacheTtl: opts.cacheTtl }, opts.baseUrl);
    }
    case "chatgpt-sub":
      return new ResponsesProvider(name, model, new ChatGPTAuth(), { onRetry: opts.onRetry, cacheKey: opts.runId });
    case OPENAI_COMPATIBLE: {
      if (!opts.baseUrl) throw new Error("--provider openai-compatible needs --base-url (for example http://localhost:11434/v1).");
      return new ChatCompletionsProvider(name, model, {
        baseUrl: opts.baseUrl, apiKey: process.env[OPENAI_COMPATIBLE_KEY_ENV] ?? "", maxTokens: opts.maxTokens, onRetry: opts.onRetry,
      });
    }
  }
  const entry = CATALOG[name];
  if (!entry) throw new Error(`--provider must be one of ${PROVIDERS.join(", ")}`);
  const key = process.env[entry.keyEnv];
  if (!key) throw new Error(`${entry.keyEnv} is not set (needed for --provider ${name}).`);
  const m = catalogModel(name, model);
  return new ChatCompletionsProvider(name, model, {
    baseUrl: opts.baseUrl ?? entry.baseUrl,
    apiKey: key,
    maxTokens: m?.maxTokens ? Math.min(opts.maxTokens, m.maxTokens) : opts.maxTokens,
    compat: m?.compat,
    onRetry: opts.onRetry,
  });
}
