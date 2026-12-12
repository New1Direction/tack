/**
 * Google Gemini through the Gemini API (generativelanguage.googleapis.com) with an API key from Google AI Studio,
 * the access Google supports for third-party coding agents. A Gemini app subscription login is deliberately not
 * offered: Google's terms forbid using Gemini CLI or Antigravity sign-ins in other tools and suspend accounts
 * that do.
 *
 * Request and response handling follows pi's google-generative-ai adapter in @earendil-works/pi-ai
 * (MIT, Copyright (c) 2026 Earendil Inc.; see THIRD_PARTY.md): system prompt as systemInstruction, tools with
 * parametersJsonSchema, tool results as functionResponse parts merged into one user turn, and every
 * thoughtSignature echoed back exactly as received, which Gemini needs to keep its reasoning across tool calls.
 * API reference: https://ai.google.dev/api/generate-content
 */
import { randomBytes } from "node:crypto";
import type { Message, ModelResponse, Provider, StreamHandlers, ToolCall, ToolDefinition } from "../types.ts";
import { fetchWithRetry, readSse, type RetryOptions } from "./http.ts";

type Json = Record<string, unknown>;
interface Part { text?: string; thought?: boolean; thoughtSignature?: string; functionCall?: { name: string; args?: Json; id?: string }; [k: string]: unknown }

export const GEMINI_BASE_URL = "https://generativelanguage.googleapis.com/v1beta";
export const GEMINI_KEY_ENV = "GEMINI_API_KEY";

/** The model's parts exactly as streamed, kept when any carries a thought signature. */
const RAW_PARTS = "gemini_model_parts";

export function toGeminiContents(messages: Message[]): Json[] {
  const contents: Json[] = [];
  for (const m of messages) {
    if (m.role === "assistant") {
      const raw = m.providerOutput?.find((o) => o.type === RAW_PARTS)?.parts as Part[] | undefined;
      if (raw) { contents.push({ role: "model", parts: raw }); continue; }
      const parts: Part[] = [];
      for (const p of m.content) if (p.type === "text" && p.text.trim()) parts.push({ text: p.text });
      for (const c of m.toolCalls ?? []) parts.push({ functionCall: { name: c.name, args: c.arguments } });
      if (parts.length) contents.push({ role: "model", parts });
      continue;
    }
    // Tool results first, all in one user turn, then the user's own text and images.
    const parts: Json[] = (m.toolResults ?? []).map((r) => ({
      functionResponse: { name: r.name, response: r.is_error ? { error: r.content } : { output: r.content.trim() ? r.content : "(no output)" } },
    }));
    for (const p of m.content) {
      if (p.type === "text") { if (p.text.trim()) parts.push({ text: p.text }); }
      else parts.push({ inlineData: { mimeType: p.mediaType, data: p.base64 } });
    }
    if (parts.length) contents.push({ role: "user", parts });
  }
  return contents;
}

interface Stream { parts: Part[]; finish: string | null; usage: Json | null }

/** Adds one streamed chunk. Consecutive text (or thought) parts are joined; a signature is kept once given. */
export function applyGeminiChunk(s: Stream, chunk: Json): number {
  let added = 0;
  const cand = (chunk.candidates as Json[] | undefined)?.[0];
  for (const p of ((cand?.content as Json | undefined)?.parts as Part[] | undefined) ?? []) {
    const last = s.parts.at(-1);
    if (p.text !== undefined && !p.functionCall && last && last.text !== undefined && !!last.thought === !!p.thought && !last.functionCall) {
      last.text += p.text;
      if (p.thoughtSignature && !last.thoughtSignature) last.thoughtSignature = p.thoughtSignature;
    } else s.parts.push({ ...p });
    added += (p.text?.length ?? 0) + (p.functionCall ? JSON.stringify(p.functionCall.args ?? {}).length : 0);
  }
  if (cand?.finishReason) s.finish = String(cand.finishReason);
  const blocked = (chunk.promptFeedback as Json | undefined)?.blockReason;
  if (!cand && blocked) s.finish = String(blocked);
  if (chunk.usageMetadata) s.usage = chunk.usageMetadata as Json;
  return added;
}

export function geminiResponse(s: Stream): ModelResponse {
  const toolCalls: ToolCall[] = s.parts.filter((p) => p.functionCall).map((p) => ({
    id: p.functionCall!.id ?? `g_${randomBytes(6).toString("hex")}`,
    name: p.functionCall!.name,
    arguments: (p.functionCall!.args ?? {}) as Record<string, unknown>,
  }));
  const text = s.parts.filter((p) => p.text !== undefined && !p.thought && !p.functionCall).map((p) => p.text).join("");
  const u = s.usage ?? {};
  const cached = Number(u.cachedContentTokenCount ?? 0);
  const signed = s.parts.some((p) => p.thoughtSignature);
  return {
    text,
    toolCalls,
    providerOutput: signed ? [{ type: RAW_PARTS, parts: s.parts }] : undefined,
    usage: {
      inputTokens: Number(u.promptTokenCount ?? 0) - cached,
      cacheReadTokens: cached,
      cacheWriteTokens: 0, // implicit caching: no separate write charge
      outputTokens: Number(u.candidatesTokenCount ?? 0) + Number(u.thoughtsTokenCount ?? 0),
    },
    reportedCache: { cached_tokens: u.cachedContentTokenCount === undefined ? null : cached, cache_write_tokens: null },
    stopReason: ["SAFETY", "BLOCKLIST", "PROHIBITED_CONTENT", "SPII", "RECITATION"].includes(s.finish ?? "") ? "refusal"
      : s.finish === "STOP" ? "end" : s.finish === "MAX_TOKENS" ? "max_tokens" : "other",
    rawStopReason: s.finish ?? "none",
  };
}

export class GeminiProvider implements Provider {
  readonly name = "gemini";

  constructor(
    readonly model: string,
    private readonly opts: { apiKey: string; maxTokens: number; baseUrl?: string } & Pick<RetryOptions, "onRetry">,
  ) {}

  async call(systemPrompt: string, messages: Message[], tools: ToolDefinition[], effort?: string, stream?: StreamHandlers): Promise<ModelResponse> {
    const generationConfig: Json = { maxOutputTokens: this.opts.maxTokens };
    // Gemini 3 takes a thinking level; the same low/medium/high words as --effort.
    if (effort !== undefined) generationConfig.thinkingConfig = { thinkingLevel: effort };
    const body = JSON.stringify({
      systemInstruction: { parts: [{ text: systemPrompt }] },
      contents: toGeminiContents(messages),
      tools: tools.length ? [{ functionDeclarations: tools.map((t) => ({ name: t.name, description: t.description, parametersJsonSchema: t.input_schema })) }] : undefined,
      generationConfig,
    });
    const url = `${(this.opts.baseUrl ?? GEMINI_BASE_URL).replace(/\/+$/, "")}/models/${encodeURIComponent(this.model)}:streamGenerateContent?alt=sse`;
    for (let attempt = 0; ; attempt++) {
      const resp = await fetchWithRetry(url,
        () => ({ method: "POST", headers: { "content-type": "application/json", "x-goog-api-key": this.opts.apiKey }, body }),
        { label: "Gemini", onRetry: this.opts.onRetry });
      const s: Stream = { parts: [], finish: null, usage: null };
      try {
        for await (const ev of readSse(resp)) {
          let chunk: Json;
          try { chunk = JSON.parse(ev.data); } catch { continue; }
          if (chunk.error) throw new Error(`Gemini: stream error: ${JSON.stringify(chunk.error).slice(0, 500)}`);
          const before = s.parts.filter((p) => !p.thought).map((p) => p.text ?? "").join("").length;
          const added = applyGeminiChunk(s, chunk);
          if (added) stream?.onTokens?.(added / 4);
          const text = s.parts.filter((p) => !p.thought && !p.functionCall).map((p) => p.text ?? "").join("");
          if (text.length > before) stream?.onText?.(text.slice(before));
        }
      } catch (e) {
        if (e instanceof Error && e.message.includes("stream error")) throw e;
      }
      if (s.finish) return geminiResponse(s);
      if (attempt >= 2) throw new Error("Gemini: stream ended without a finish reason (3 attempts)");
      this.opts.onRetry?.({ attempt: attempt + 1, waitMs: 1000, reason: "stream ended early" });
      stream?.onRestart?.();
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
}
