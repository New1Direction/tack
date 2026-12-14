import { BUILTIN_PROVIDERS, type BuiltinProvider, type Provider, type ProviderName } from "../types.ts";
import { GeminiProvider } from "./gemini.ts";
import { AnthropicProvider } from "./anthropic.ts";
import { CATALOG, catalogModel, OPENAI_COMPATIBLE, OPENAI_COMPATIBLE_KEY_ENV } from "./catalog.ts";
import { loadCustomProviders, resolveHeaders } from "./custom.ts";
import { ChatCompletionsProvider } from "./chat-completions.ts";
import { ChatGPTAuth } from "./chatgpt-auth.ts";
import type { RetryOptions } from "./http.ts";
import { ResponsesProvider } from "./responses.ts";
import type { CacheTtl } from "../cache-policy.ts";
import { GEMINI_SUB, GeminiCliProvider } from "./gemini-cli.ts";
import { CLAUDE_SUB, ClaudeCliProvider } from "./claude-cli.ts";
import { storedSecret } from "../secrets.ts";

/**
 * A provider key: from the environment, or else from Tack's secret store (`tack secret set NAME`),
 * which keeps it out of your shell. Either way the model's commands never see it.
 */
export function providerKey(name: string): string | undefined {
  return process.env[name] || storedSecret(name);
}

const missingKey = (name: string, provider: string) =>
  new Error(`${name} is not set (needed for --provider ${provider}). Set it in the environment, or store it with: tack secret set ${name}`);

const BUILTIN: BuiltinProvider[] = [...BUILTIN_PROVIDERS];
export const PROVIDERS: ProviderName[] = [...BUILTIN, ...Object.keys(CATALOG).sort(), OPENAI_COMPATIBLE];

export function allProviders(): ProviderName[] {
  return [...BUILTIN, ...Object.keys(CATALOG).sort(), ...Object.keys(loadCustomProviders()).sort(), OPENAI_COMPATIBLE];
}

export const DEFAULT_MODELS: Record<BuiltinProvider, string> = {
  "claude-api": "claude-sonnet-5-5",
  // Claude Code picks the model the plan offers.
  "claude-sub": "default",
  "openai-api": "gpt-6.2-sol",
  "chatgpt-sub": "gpt-6.2-sol",
  // The Gemini CLI picks the model the plan offers.
  "gemini-sub": "auto",
};

/** Catalog providers whose first listed model is not a sensible coding default. */
const CATALOG_DEFAULTS: Record<string, string> = {
  gemini: "gemini-3.1-pro-preview",
  openrouter: "~anthropic/claude-sonnet-latest",
  "vercel-ai-gateway": "anthropic/claude-sonnet-5.5",
};

/** The model used when --model is not given, or undefined when the provider has no default (openai-compatible). */
export function defaultModel(name: ProviderName): string | undefined {
  return (DEFAULT_MODELS as Record<string, string>)[name]
    ?? CATALOG_DEFAULTS[name]
    ?? Object.keys(CATALOG[name]?.models ?? {})[0]
    ?? loadCustomProviders()[name]?.models[0];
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
      const key = providerKey("ANTHROPIC_API_KEY");
      if (!key) throw missingKey("ANTHROPIC_API_KEY", name);
      return new AnthropicProvider(model, key, opts.maxTokens, { onRetry: opts.onRetry }, opts.baseUrl, opts.cacheTtl);
    }
    case CLAUDE_SUB:
      return new ClaudeCliProvider(model, { runId: opts.runId });
    case "openai-api": {
      const key = providerKey("OPENAI_API_KEY");
      if (!key) throw missingKey("OPENAI_API_KEY", name);
      return new ResponsesProvider(name, model, { token: async () => key }, { onRetry: opts.onRetry, cacheKey: opts.runId, cacheTtl: opts.cacheTtl }, opts.baseUrl);
    }
    case "chatgpt-sub":
      return new ResponsesProvider(name, model, new ChatGPTAuth(), { onRetry: opts.onRetry, cacheKey: opts.runId });
    case GEMINI_SUB:
      return new GeminiCliProvider(model, { runId: opts.runId });
    case OPENAI_COMPATIBLE: {
      if (!opts.baseUrl) throw new Error("--provider openai-compatible needs --base-url (for example http://localhost:11434/v1).");
      return new ChatCompletionsProvider(name, model, {
        baseUrl: opts.baseUrl, apiKey: providerKey(OPENAI_COMPATIBLE_KEY_ENV) ?? "", maxTokens: opts.maxTokens, onRetry: opts.onRetry,
      });
    }
  }
  const entry = CATALOG[name];
  if (entry) {
    const key = name === "abliteration" ? providerKey(entry.keyEnv) ?? providerKey("ABLIT_KEY") : providerKey(entry.keyEnv);
    if (!key) throw missingKey(entry.keyEnv, name);
    const m = catalogModel(name, model);
    const maxTokens = m?.maxTokens ? Math.min(opts.maxTokens, m.maxTokens) : opts.maxTokens;
    if (m?.wire === "anthropic") {
      return new AnthropicProvider(model, key, maxTokens, { onRetry: opts.onRetry }, opts.baseUrl ?? entry.anthropicBaseUrl ?? entry.baseUrl, "5m", name);
    }
    if (m?.wire === "gemini") return new GeminiProvider(model, { apiKey: key, maxTokens, baseUrl: opts.baseUrl ?? entry.baseUrl, onRetry: opts.onRetry });
    const compat = m?.compat ?? (name === "deepseek" ? { maxTokensField: "max_tokens", requiresReasoningContentOnAssistantMessages: true } : undefined);
    return new ChatCompletionsProvider(name, model, {
      baseUrl: opts.baseUrl ?? entry.baseUrl,
      apiKey: key,
      maxTokens,
      compat,
      onRetry: opts.onRetry,
    });
  }
  const custom = loadCustomProviders()[name];
  if (!custom) throw new Error(`--provider must be one of ${allProviders().join(", ")}`);
  const key = custom.keyEnv ? providerKey(custom.keyEnv) : "";
  if (custom.keyEnv && !key) throw missingKey(custom.keyEnv, name);
  const headers = resolveHeaders(custom.headers, providerKey, `--provider ${name}`);
  const maxTokens = custom.maxTokens ? Math.min(opts.maxTokens, custom.maxTokens) : opts.maxTokens;
  if (custom.wire === "anthropic") {
    return new AnthropicProvider(model, key ?? "", maxTokens, { onRetry: opts.onRetry }, opts.baseUrl ?? custom.baseUrl, "5m", name, headers);
  }
  if (custom.wire === "responses") {
    return new ResponsesProvider(
      name,
      model,
      { token: async () => key ?? "" },
      { onRetry: opts.onRetry, cacheKey: opts.runId, cacheTtl: opts.cacheTtl, headers },
      opts.baseUrl ?? custom.baseUrl,
    );
  }
  return new ChatCompletionsProvider(name, model, {
    baseUrl: opts.baseUrl ?? custom.baseUrl,
    apiKey: key ?? "",
    maxTokens,
    headers,
    onRetry: opts.onRetry,
  });
}
