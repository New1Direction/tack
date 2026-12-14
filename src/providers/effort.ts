import type { ChatCompat } from "./chat-completions.ts";
import { catalogModel } from "./catalog.ts";
import { loadCustomProviders } from "./custom.ts";
import data from "./efforts.json" with { type: "json" };

// Generated from pi-ai by scripts/sync-efforts.ts. These are provider-native values.
const catalog: Record<string, Record<string, string[]>> = data;
const full = ["low", "medium", "high", "xhigh", "max"];
const geminiBudgets: Record<string, number> = { off: 0, low: 1024, medium: 4096, high: 16384 };

/** Empty means leave reasoning to the provider. Never assume all reasoning models take an effort. */
export function effortLevels(provider: string, model: string): string[] {
  const id = provider === "chatgpt-sub" ? "openai-api" : provider === "gemini-sub" ? "gemini" : provider === "claude-sub" ? "claude-api" : provider;
  const entry = catalogModel(id, model);
  if (entry?.reasoning === false) return [];
  const levels = catalog[id]?.[model];
  if (Array.isArray(levels)) return levels;
  if (id === "gemini") {
    if (model === "gemini-2.5-pro") return ["low", "medium", "high"];
    if (/^gemini-2\.5-flash(-lite)?$/.test(model)) return Object.keys(geminiBudgets);
    if (model === "gemini-3.1-flash-lite-preview") return ["minimal", "low", "medium", "high"];
    if (model === "gemini-3.1-flash-lite-image") return ["minimal", "high"];
    if (model === "gemini-3-pro-preview") return ["low", "high"];
  }
  if (entry?.compat?.supportsReasoningEffort === false) return [];
  if (id === "abliteration") {
    return model === "abliterated-model-large-v2" ? ["low", "medium", "high", "xhigh", "max"] : ["none", "low", "medium", "high", "xhigh", "max"];
  }
  if (id === "deepseek") return model.includes("pro") ? ["off", "high", "max"] : ["off", "low", "high", "max"];
  const customEfforts = loadCustomProviders()[id]?.efforts;
  if (customEfforts?.length) return [...customEfforts];
  if (id === "openai-api" || model.startsWith("openai/")) {
    const base = model.replace(/^openai\//, "").replace(/-\d{4}-\d\d-\d\d$/, "");
    if (base === "gpt-6.3-astra") return full;
    const native = catalog["openai-api"]?.[base];
    if (Array.isArray(native)) return native;
  }
  if (id === "claude-api" || entry?.wire === "anthropic") {
    const base = model.split("/").at(-1)!.replace(/\[[^\]]+\]$/, "").replaceAll(".", "-").replace(/-\d{8}$/, "");
    if (provider === "claude-sub" && /^(default|opus|sonnet|haiku|fable)$/.test(base)) return full;
    if (/^claude-(haiku|sonnet|opus|fable)-latest$/.test(base)) return full;
    if (base === "claude-opus-4-5") return ["low", "medium", "high"];
    const native = catalog["claude-api"]?.[base];
    if (Array.isArray(native)) return native;
  }
  if (id === "fireworks" && model.endsWith("/gpt-oss-120b")) return ["low", "medium", "high"];
  return [];
}

export function geminiThinking(model: string, effort: string) {
  if (model.startsWith("gemini-2.5-")) return { thinkingBudget: geminiBudgets[effort] };
  return { thinkingLevel: effort.toUpperCase() };
}

/** Chat Completions is a common transport, but the reasoning switches differ by host. */
export function reasoningFields(provider: string, model: string, compat: ChatCompat, effort?: string): Record<string, unknown> {
  if (!effort || catalogModel(provider, model)?.reasoning === false) return {};
  const enabled = !["none", "off"].includes(effort);
  const level = compat.supportsReasoningEffort !== false && !["on", "off"].includes(effort) ? { reasoning_effort: effort } : {};
  if (provider === "openrouter") return { reasoning: { effort } };
  if (provider === "together") return { reasoning: { enabled } };
  if (provider === "baseten" && (model.startsWith("nvidia/") || model === "zai-org/GLM-5.2")) {
    return { chat_template_args: { enable_thinking: enabled }, ...level };
  }
  const zai = provider === "zai" || provider === "zai-coding-cn";
  if (zai || provider === "deepseek" || provider === "ant-ling" || provider.startsWith("xiaomi")
    || (provider.startsWith("moonshotai") && compat.supportsReasoningEffort === false)) {
    return enabled ? { thinking: { type: "enabled", ...(zai ? { clear_thinking: false } : {}) }, ...level }
      : { thinking: { type: "disabled" } };
  }
  if (effort === "on" || effort === "off") return { reasoning: { enabled } };
  return level;
}
