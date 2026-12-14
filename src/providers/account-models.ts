import { ChatGPTAuth, readCreds } from "./chatgpt-auth.ts";
import { probeClaudeCli } from "./claude-cli.ts";
import { loadCustomProviders, mergeHeaders, resolveHeaders } from "./custom.ts";
import { providerKey } from "./index.ts";
import { effortLevels } from "./effort.ts";
import { catalogModel } from "./catalog.ts";

export interface AccountModel { model: string; label?: string; levels?: string[]; contextWindow?: number }
const gatewayLevels = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];
const allowed = new Set(["off", "on", ...gatewayLevels]);

function supported(items: unknown[]): string[] {
  const values = items.map(item => typeof item === "string" ? item : (item as { effort?: unknown })?.effort);
  return [...new Set(values.filter((v): v is string => typeof v === "string" && allowed.has(v)))];
}

/** Parses the `models` array advertised by Claude Code's `initialize` control response. */
export function parseClaudeModels(rows: unknown): AccountModel[] {
  if (!Array.isArray(rows)) return [];
  const models = new Map<string, AccountModel>();
  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    const r = row as Record<string, unknown>;
    const model = r.value;
    if (typeof model !== "string" || !/^[~a-zA-Z0-9][a-zA-Z0-9._:/\[\]-]{0,159}$/.test(model) || models.has(model)) continue;
    const displayName = typeof r.displayName === "string" ? r.displayName.slice(0, 100) : undefined;
    const resolved = typeof r.resolvedModel === "string" ? r.resolvedModel.slice(0, 100) : undefined;
    const label = displayName || resolved;
    let levels: string[] | undefined;
    if (r.supportsEffort === false) levels = [];
    else if (Array.isArray(r.supportedEffortLevels)) levels = supported(r.supportedEffortLevels);
    const limit = r.contextWindow ?? r.maxInputTokens;
    const contextWindow = typeof limit === "number" && Number.isSafeInteger(limit) && limit > 0
      ? limit
      : /\[1m\]/i.test(model) ? 1_000_000 : 200_000;
    models.set(model, { model, label, levels, contextWindow });
  }
  return [...models.values()];
}

/** Only expose IDs and controls the endpoint advertises. The API-key catalog also has non-chat endpoints. */
export function parseAccountModels(data: unknown, provider: string): AccountModel[] {
  const body = data as { models?: unknown; data?: unknown };
  const sub = provider === "chatgpt-sub";
  const rows = sub ? body?.models : body?.data;
  if (!Array.isArray(rows)) throw new Error("Missing model catalog");
  const models = new Map<string, AccountModel>();
  for (const row of rows) {
    if (!row || (sub && row.visibility !== "list")) continue;
    const model = sub ? row.slug : row.id;
    if (typeof model !== "string" || !/^[~a-zA-Z0-9][a-zA-Z0-9._:/-]{0,159}$/.test(model) || models.has(model)) continue;
    if (provider === "openai-api" && (!/^(gpt-|o[134])/.test(model) || /audio|transcribe|tts|image|realtime|search|embedding|moderation/.test(model))) continue;
    const label = typeof row.display_name === "string" ? row.display_name.slice(0, 100) : undefined;
    const advertised = row.supported_reasoning_levels ?? row.supported_reasoning_efforts;
    let levels = Array.isArray(advertised) ? supported(advertised) : undefined;
    if (provider === "claude-api") {
      const effort = row.capabilities?.effort;
      if (effort) levels = ["low", "medium", "high", "xhigh", "max"].filter(k => effort.supported !== false && effort[k]?.supported === true);
    }
    if (provider === "openrouter") {
      const entry = catalogModel(provider, model);
      if (!entry) continue; // The local wire format and pricing must exist for this gateway.
      if (entry.reasoning && !entry.wire && row.reasoning) {
        const options = row.reasoning.supported_efforts;
        const accepts = options === null ? gatewayLevels : Array.isArray(options) ? supported(options) : [];
        levels = gatewayLevels.filter(l => accepts.includes(l) && (l !== "none" || !row.reasoning.mandatory));
      }
    }
    const limit = row.context_window ?? row.context_length ?? row.max_input_tokens;
    const contextWindow = Number.isSafeInteger(limit) && limit > 0 ? limit : undefined;
    models.set(model, { model, label, levels, contextWindow });
  }
  return [...models.values()];
}

/** Per chat, in memory only. Catalog requests use fixed provider origins and never follow redirects. */
export class AccountModels {
  private entries = new Map<string, AccountModel[]>();

  constructor(private readonly customEndpoint: boolean) {}

  contextWindow(provider: string, model: string) {
    return this.entries.get(provider)?.find(m => m.model === model)?.contextWindow;
  }

  levels(provider: string, model: string) {
    return this.entries.get(provider)?.find(m => m.model === model)?.levels ?? effortLevels(provider, model);
  }

  async list(provider: string, refresh: boolean, timeoutMs = 4500): Promise<AccountModel[] | undefined> {
    if (this.customEndpoint) return;
    if (!refresh && this.entries.has(provider)) return this.entries.get(provider);
    this.entries.delete(provider);
    const signal = AbortSignal.timeout(timeoutMs);
    // OAuth refresh can take longer than discovery. Keep the picker usable while it finishes.
    const timeout = new Promise<never>((_, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
    const models = await Promise.race([this.fetchModels(provider, signal), timeout]);
    if (models) this.entries.set(provider, models);
    return models;
  }

  private async fetchModels(provider: string, signal: AbortSignal): Promise<AccountModel[] | undefined> {
    const get = (url: string, headers: Record<string, string>) => fetch(url, { headers, redirect: "error", signal });
    let response: Response;
    switch (provider) {
      case "chatgpt-sub": {
        if (!readCreds()) return;
        const auth = new ChatGPTAuth();
        const request = async () => get("https://api.openai.com/v1/models", { authorization: `Bearer ${await auth.token()}` });
        response = await request();
        if (response.status === 401 && await auth.onUnauthorized()) response = await request();
        break;
      }
      case "openai-api": {
        if (process.env.OPENAI_BASE_URL) return;
        const key = providerKey("OPENAI_API_KEY");
        if (!key) return;
        response = await get("https://api.openai.com/v1/models", { authorization: `Bearer ${key}` });
        break;
      }
      case "claude-api": {
        if (process.env.ANTHROPIC_BASE_URL) return;
        const key = providerKey("ANTHROPIC_API_KEY");
        if (!key) return;
        response = await get("https://api.anthropic.com/v1/models?limit=1000", { "x-api-key": key, "anthropic-version": "2023-06-01" });
        break;
      }
      case "claude-sub": {
        const probe = await probeClaudeCli({ signal });
        if (!probe) return;
        const models = parseClaudeModels(probe.models);
        if (!models.length) throw new Error("No supported models");
        return models;
      }
      case "openrouter":
        response = await get("https://openrouter.ai/api/v1/models", {});
        break;
      case "deepseek": {
        const key = providerKey("DEEPSEEK_API_KEY");
        if (!key) return;
        response = await get("https://api.deepseek.com/models", { authorization: `Bearer ${key}` });
        break;
      }
      case "abliteration": {
        const key = providerKey("ABLITERATION_API_KEY") ?? providerKey("ABLIT_KEY");
        if (!key) return;
        response = await get("https://api.abliteration.ai/v1/models", { authorization: `Bearer ${key}` });
        break;
      }
      default: {
        const custom = loadCustomProviders()[provider];
        if (!custom || custom.wire === "anthropic") return;
        const base: Record<string, string> = {};
        if (custom.keyEnv) {
          const key = providerKey(custom.keyEnv);
          if (!key) return;
          base.authorization = `Bearer ${key}`;
        }
        let extra: Record<string, string>;
        try {
          extra = resolveHeaders(custom.headers, providerKey, provider);
        } catch {
          return;
        }
        response = await get(`${custom.baseUrl.replace(/\/+$/, "")}/models`, mergeHeaders(base, extra));
        break;
      }
    }
    if (!response.ok) throw new Error("Model lookup failed");
    const models = parseAccountModels(await response.json(), provider);
    if (!models.length && provider !== "chatgpt-sub") throw new Error("No supported models");
    return models;
  }
}
