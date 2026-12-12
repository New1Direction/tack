#!/usr/bin/env bun
/** Import only the reasoning controls for Tack's existing models from pi-ai (MIT, see THIRD_PARTY.md).
 * bun scripts/sync-efforts.ts <path to @earendil-works/pi-ai/dist>
 * This can run independently of the catalog refresh. Never copy provider URLs or credentials here.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CATALOG } from "../src/providers/catalog.ts";

const dist = process.argv[2];
if (!dist) throw new Error("Pass the path to @earendil-works/pi-ai/dist");
const result: Record<string, Record<string, string[]>> = {};
interface Entry {
  id: string;
  reasoning?: boolean;
  thinkingLevelMap?: Record<string, string | null>;
  compat?: { supportsReasoningEffort?: boolean; thinkingFormat?: string };
}
const wires = { chat: "openai-completions", gemini: "google-generative-ai", anthropic: "anthropic-messages" };
for (const provider of ["openai-api", "claude-api", ...Object.keys(CATALOG).sort()]) {
  const source = ({ "openai-api": "openai", "claude-api": "anthropic", gemini: "google" } as Record<string, string>)[provider] ?? provider;
  const data: Record<string, Record<string, Entry>> = JSON.parse(readFileSync(join(dist, "providers", "data", source + ".json"), "utf8"));
  const rows: Record<string, string[]> = {};
  for (const [wire, entries] of Object.entries(data)) {
    for (const { id, reasoning, thinkingLevelMap: map, compat } of Object.values(entries)) {
      const m = CATALOG[provider]?.models[id];
      if (provider === "openai-api" ? wire !== "openai-responses" : provider === "claude-api" ? wire !== wires.anthropic
        : !m?.reasoning || wires[m.wire ?? "chat"] !== wire) continue;
      if (!reasoning) continue;
      // Toggle-only APIs have no numeric or named effort control.
      if (compat?.supportsReasoningEffort === false) {
        if (["zai", "deepseek", "together", "baseten"].includes(compat.thinkingFormat ?? "") && map?.off !== null) {
          rows[id] = ["off", "on"];
        }
        continue;
      }
      if (!map) continue;
      const levels = new Set<string>();
      for (const level of ["off", "minimal", "low", "medium", "high", "xhigh", "max"]) {
        const value = map[level];
        if (value) levels.add(value.toLowerCase());
        else if (value === undefined && ["low", "medium", "high"].includes(level)) levels.add(level);
        else if (value === undefined && level === "off" && compat?.thinkingFormat === "deepseek") levels.add("off");
      }
      if (levels.size) rows[id] = [...levels];
    }
  }
  if (Object.keys(rows).length) result[provider] = rows;
}
const out = JSON.stringify(result, null, 2).replace(/\[\s+("[a-z]+"(?:,\s+"[a-z]+")*)\s+\]/g,
  (_, values: string) => "[" + values.replace(/,\s+/g, ", ") + "]");
writeFileSync(join(import.meta.dir, "../src/providers/efforts.json"), out + "\n");
