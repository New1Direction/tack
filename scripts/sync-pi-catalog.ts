#!/usr/bin/env bun
/**
 * Regenerates src/providers/catalog.json from pi's provider catalog.
 *
 *   bun scripts/sync-pi-catalog.ts <path to @earendil-works/pi-ai/dist> [--only id,id,...]
 *
 * --only updates just those providers (Tack's IDs) and keeps every other entry of the current file as it is,
 * so adding a provider never drops models from the others when pi's copy is older or newer.
 *
 * Source: @earendil-works/pi-ai (https://github.com/earendil-works/pi), MIT License,
 * Copyright (c) 2026 Earendil Inc. See THIRD_PARTY.md.
 *
 * Providers with a plain API key are copied, with the models they serve over OpenAI Chat Completions,
 * Anthropic Messages or the Gemini API (each model records its wire format), and only the fields Tack uses.
 * Prints what changed against the current file.
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const OUT = join(import.meta.dir, "..", "src", "providers", "catalog.json");
const COMPAT_KEYS = ["maxTokensField", "supportsReasoningEffort", "requiresReasoningContentOnAssistantMessages"] as const;

interface PiModel {
  id: string;
  name?: string;
  reasoning?: boolean;
  input?: string[];
  cost?: { input: number; output: number; cacheRead?: number; cacheWrite?: number };
  contextWindow?: number;
  maxTokens?: number;
  compat?: Record<string, unknown>;
  type?: string;
  baseUrl?: string;
}

/** pi's API names -> Tack's wire formats, in order of preference when a model is served by several. */
const WIRES = [["openai-completions", "chat"], ["anthropic-messages", "anthropic"], ["google-generative-ai", "gemini"]] as const;
/** pi's provider IDs that Tack names differently. */
const RENAME: Record<string, string> = { google: "gemini" };

const dist = process.argv[2];
const onlyAt = process.argv.indexOf("--only");
const only = onlyAt === -1 ? undefined : new Set(process.argv[onlyAt + 1]?.split(",") ?? []);
if (!dist || !existsSync(join(dist, "providers", "data"))) {
  console.error("Usage: bun scripts/sync-pi-catalog.ts <path to @earendil-works/pi-ai/dist>");
  process.exit(2);
}

const providers: Record<string, unknown> = {};
for (const file of readdirSync(join(dist, "providers")).sort().filter((f) => f.endsWith(".js") && !f.includes("."+"models") && !f.endsWith(".map"))) {
  const src = readFileSync(join(dist, "providers", file), "utf8");
  const id = src.match(/id: "([^"]+)"/)?.[1];
  const name = src.match(/name: "([^"]+)"/)?.[1];
  const baseUrl = src.match(/baseUrl: "([^"]+)"/)?.[1];
  const keyEnv = src.match(/envApiKeyAuth\("[^"]*", \["([A-Z0-9_]+)"/)?.[1];
  if (!id || !keyEnv) continue;
  const dataFile = join(dist, "providers", "data", `${id}.json`);
  if (!existsSync(dataFile)) continue;
  const data = JSON.parse(readFileSync(dataFile, "utf8")) as Record<string, Record<string, PiModel>>;
  const models: Record<string, unknown> = {};
  const bases: Record<string, string> = {};
  for (const [api, wire] of WIRES) {
    for (const m of Object.values(data[api] ?? {})) {
      if ((m.type && m.type !== "chat") || models[m.id] || !(m.baseUrl ?? baseUrl)) continue;
      bases[wire] ??= (m.baseUrl ?? baseUrl)!;
      const compat = wire === "chat" ? Object.fromEntries(COMPAT_KEYS.filter((k) => m.compat?.[k] !== undefined).map((k) => [k, m.compat![k]])) : {};
      models[m.id] = {
        ...(wire === "chat" ? {} : { wire }),
        reasoning: !!m.reasoning,
        images: !!m.input?.includes("image"),
        contextWindow: m.contextWindow ?? null,
        maxTokens: m.maxTokens ?? null,
        cost: m.cost ? { in: m.cost.input, out: m.cost.output, cacheRead: m.cost.cacheRead ?? 0, cacheWrite: m.cost.cacheWrite ?? 0 } : null,
        ...(Object.keys(compat).length ? { compat } : {}),
      };
    }
  }
  if (!Object.keys(models).length || (only && !only.has(RENAME[id] ?? id))) continue;
  // baseUrl serves the provider's main format; anthropicBaseUrl the Anthropic-format models when it has both.
  const main = bases.chat ?? bases.gemini ?? bases.anthropic!;
  providers[RENAME[id] ?? id] = { name: name ?? id, baseUrl: main, ...(bases.anthropic && bases.anthropic !== main ? { anthropicBaseUrl: bases.anthropic } : {}), keyEnv, models };
}

const prev = existsSync(OUT) ? JSON.parse(readFileSync(OUT, "utf8")).providers ?? {} : {};
if (only) for (const [id, p] of Object.entries(prev)) if (!only.has(id)) providers[id] = p;
for (const id of new Set([...Object.keys(prev), ...Object.keys(providers)])) {
  const a = Object.keys(prev[id]?.models ?? {}), b = Object.keys((providers[id] as { models?: object })?.models ?? {});
  const added = b.filter((m) => !a.includes(m)), removed = a.filter((m) => !b.includes(m));
  if (added.length || removed.length) console.log(`${id}: +${added.join(",") || "-"} -${removed.join(",") || "-"}`);
}
const next = JSON.stringify({ source: "@earendil-works/pi-ai (MIT, Copyright (c) 2026 Earendil Inc.)", providers }, null, 1) + "\n";
writeFileSync(OUT, next);
console.log(`${Object.keys(providers).length} providers written to ${OUT}`);
