import { cacheTtlsFor, type CacheTtl } from "./cache-policy.ts";
import type { ModelChoice } from "./chat-commands.ts";
import { providerChoices } from "./chat-providers.ts";
import type { Values } from "./cli-args.ts";
import type { ExtensionHost } from "./extensions.ts";
import type { ExecutionLog } from "./log.ts";
import { loadMcpConfig, type McpServerConfig } from "./mcp.ts";
import { lookupRates, parsePriceFlag, type Rates } from "./pricing.ts";
import { lookupRatesForProvider } from "./providers/custom.ts";
import { allProviders, createProvider, defaultModel } from "./providers/index.ts";
import { readSecrets } from "./secrets.ts";
import type { ProviderName } from "./types.ts";

/**
 * Runs `/name args` when an extension provides that command. The person typed it, so only they can
 * start one; its output is shown to them and logged, and is not sent to the model.
 */
export async function extensionCommand(text: string, host: ExtensionHost | undefined, log: ExecutionLog, turn: number): Promise<string | null> {
  const m = /^\/([a-z][a-z0-9-]*)(?:\s+([\s\S]*))?$/.exec(text.trim());
  if (!m || !host?.hasCommand(m[1]!)) return null;
  const r = await host.runCommand(m[1]!, (m[2] ?? "").trim());
  log.append({ event: "extension_command", name: m[1], args: (m[2] ?? "").trim(), is_error: r.isError, ...r.meta, turn, output: r.text });
  return r.text;
}

export function modelConfig(values: Values) {
  const providerName = (values.provider ?? "claude-api") as ProviderName;
  if (!allProviders().includes(providerName)) throw new Error(`--provider must be one of ${allProviders().join(", ")}`);
  const model = (values.model as string | undefined) ?? defaultModel(providerName);
  if (!model) throw new Error(`--provider ${providerName} needs --model`);
  const priceOverride: Rates | undefined = values.price ? parsePriceFlag(values.price as string) : lookupRatesForProvider(providerName, model);
  const isSub = providerName === "chatgpt-sub" || providerName === "gemini-sub" || providerName === "claude-sub";
  const ttls = cacheTtlsFor(providerName);
  const cacheTtl = ((values["cache-ttl"] as string | undefined) ?? ttls[0]) as CacheTtl;
  if (!ttls.includes(cacheTtl)) throw new Error(`--cache-ttl for ${providerName} must be ${ttls.join(" or ")}`);
  const knownPrice = lookupRates(model, priceOverride) !== null;
  return { providerName, model, priceOverride, isSub, cacheTtl, knownPrice };
}

/** Validate before replacing the live client. Never forward credentials across a custom endpoint. */
export function selectModel(values: Values, next: ModelChoice, activate?: (config: ReturnType<typeof modelConfig>) => void): string {
  const changeProvider = next.provider !== (values.provider ?? "claude-api");
  if (changeProvider && values["base-url"]) throw new Error("Start Tack without --base-url to change providers.");
  const update = { ...next, price: undefined, "cache-ttl": changeProvider ? undefined : values["cache-ttl"] };
  const config = modelConfig({ ...values, ...update });
  const entry = providerChoices().find((c) => c.provider === next.provider);
  if (entry && !entry.ready) {
    if (next.provider === "chatgpt-sub") throw new Error("Sign in here with /login chatgpt.");
    if (next.provider === "claude-sub") throw new Error("Install Claude Code and run `claude auth login` first.");
    if (next.provider === "gemini-sub") throw new Error("Install the Gemini CLI and sign in first.");
    throw new Error(`${entry.keyEnv} is missing. Use /login ${next.provider} to add your key here.`);
  }
  if (activate) activate(config);
  else {
    // Before the first message there is no run yet. Check local configuration without making a request.
    createProvider(next.provider, next.model, {
      runId: "preview", maxTokens: 1, onRetry: undefined,
      baseUrl: values["base-url"] as string | undefined, cacheTtl: config.cacheTtl,
    }).close?.();
  }
  Object.assign(values, update);
  const notice = config.isSub ? " Subscription plan." : config.knownPrice ? " API billing." : " Unknown price. --max-cost cannot be enforced.";
  return notice + (changeProvider && activate ? " Your next request will share the conversation with this provider." : "");
}

/**
 * The MCP servers this run offers: none without a shell, local servers require an OS sandbox, remote HTTP
 * servers work with or without a local sandbox, and none whose secrets are missing.
 */
export function loadMcpServers(off: boolean, hasSandbox: boolean, shell: boolean, warnings: string[]): Record<string, McpServerConfig> {
  if (off) return {};
  let all: Record<string, McpServerConfig>;
  try {
    all = loadMcpConfig();
  } catch (e) {
    warnings.push(`MCP servers not loaded: ${e instanceof Error ? e.message : String(e)}`);
    return {};
  }
  const entries = Object.entries(all);
  if (!entries.length) return {};
  if (!shell) {
    warnings.push("MCP servers not loaded: the model calls them from bash, and --no-shell removes it");
    return {};
  }
  if (!hasSandbox && entries.every(([, s]) => !s.url)) {
    warnings.push("MCP servers not loaded: they need the OS sandbox, which is unavailable here");
    return {};
  }
  const ok: Record<string, McpServerConfig> = {};
  for (const [name, server] of entries) {
    if (!hasSandbox && !server.url) {
      warnings.push(`MCP server ${name} not loaded: local servers need the OS sandbox, which is unavailable here`);
      continue;
    }
    try {
      readSecrets(server.secrets);
      ok[name] = server;
    } catch (e) {
      warnings.push(`MCP server ${name} not loaded: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return ok;
}
