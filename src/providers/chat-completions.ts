/**
 * OpenAI Chat Completions over SSE: the wire format most third-party providers speak
 * (Groq, DeepSeek, Together, Moonshot, Z.ai, Cerebras and others; see catalog.ts).
 *
 * Request quirks per model (which max-tokens field, whether reasoning_effort is accepted,
 * whether reasoning must be echoed back) come from the catalog, copied from pi's
 * @earendil-works/pi-ai (MIT, Copyright (c) 2026 Earendil Inc.).
 */
import type { Message, ModelResponse, Provider, ToolCall, ToolDefinition, StreamHandlers } from "../types.ts";
import { mergeHeaders } from "./custom.ts";
import { fetchWithRetry, readSse, type RetryOptions } from "./http.ts";
import { reasoningFields } from "./effort.ts";

type Json = Record<string, unknown>;

export interface ChatCompat {
  /** Default "max_tokens". */
  maxTokensField?: "max_tokens" | "max_completion_tokens";
  /** Default true: send reasoning_effort when an effort is given. */
  supportsReasoningEffort?: boolean;
  /** Some reasoning models reject an assistant message without reasoning_content. */
  requiresReasoningContentOnAssistantMessages?: boolean;
}

/** The assistant message exactly as the provider sent it, so reasoning_content can be replayed. */
const RAW_ASSISTANT = "chat_assistant_message";

/** Converts neutral messages to Chat Completions messages, system prompt first. */
export function toChatMessages(systemPrompt: string, messages: Message[], compat: ChatCompat = {}): Json[] {
  const out: Json[] = [{ role: "system", content: systemPrompt }];
  for (const m of messages) {
    if (m.role === "user") {
      for (const r of m.toolResults ?? []) {
        out.push({ role: "tool", tool_call_id: r.tool_call_id, content: r.content.trim() ? r.content : "(no output)" });
      }
      const parts: Json[] = [];
      for (const p of m.content) {
        if (p.type === "text") {
          if (p.text.trim()) parts.push({ type: "text", text: p.text });
        } else {
          parts.push({ type: "image_url", image_url: { url: `data:${p.mediaType};base64,${p.base64}` } });
        }
      }
      if (parts.length) out.push({ role: "user", content: parts.every((p) => p.type === "text") ? parts.map((p) => p.text).join("\n") : parts });
      continue;
    }
    const raw = m.providerOutput?.find((o) => o.type === RAW_ASSISTANT)?.message as Json | undefined;
    if (raw) {
      out.push(raw);
      continue;
    }
    const text = m.content.filter((p) => p.type === "text").map((p) => (p as { text: string }).text).join("\n");
    const msg: Json = { role: "assistant", content: text || null };
    if (m.toolCalls?.length) {
      msg.tool_calls = m.toolCalls.map((c) => ({ id: c.id, type: "function", function: { name: c.name, arguments: JSON.stringify(c.arguments) } }));
    }
    if (compat.requiresReasoningContentOnAssistantMessages) msg.reasoning_content = "";
    out.push(msg);
  }
  return out;
}

interface StreamState {
  text: string;
  refused?: boolean;
  reasoning: string;
  calls: Map<number, { id: string; name: string; args: string }>;
  finish: string | null;
  usage: Json | null;
}

/** Applies one streamed chunk. Tool calls arrive in pieces keyed by index. */
export function applyChunk(s: StreamState, chunk: Json): void {
  if (chunk.usage) s.usage = chunk.usage as Json;
  for (const choice of (chunk.choices as Json[] | undefined) ?? []) {
    const d = (choice.delta ?? {}) as Json;
    if (typeof d.content === "string") s.text += d.content;
    if (typeof d.refusal === "string" && d.refusal) {
      s.text += d.refusal;
      s.refused = true;
    }
    const reasoning = d.reasoning_content ?? d.reasoning;
    if (typeof reasoning === "string") s.reasoning += reasoning;
    for (const tc of (d.tool_calls as Json[] | undefined) ?? []) {
      const i = typeof tc.index === "number" ? tc.index : s.calls.size;
      const cur = s.calls.get(i) ?? { id: "", name: "", args: "" };
      const fn = (tc.function ?? {}) as Json;
      s.calls.set(i, {
        id: typeof tc.id === "string" && tc.id ? tc.id : cur.id,
        name: cur.name + (typeof fn.name === "string" ? fn.name : ""),
        args: cur.args + (typeof fn.arguments === "string" ? fn.arguments : ""),
      });
    }
    if (typeof choice.finish_reason === "string") s.finish = choice.finish_reason;
  }
}

export function finishResponse(s: StreamState): ModelResponse {
  const toolCalls: ToolCall[] = [...s.calls.entries()].sort((a, b) => a[0] - b[0]).map(([i, c]) => {
    let args: Record<string, unknown>;
    try {
      const parsed = JSON.parse(c.args || "{}");
      args = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : { _unparsed_arguments: c.args };
    } catch {
      args = { _unparsed_arguments: c.args };
    }
    return { id: c.id || `call_${i}`, name: c.name, arguments: args };
  });
  const u = (s.usage ?? {}) as Json;
  const prompt = Number(u.prompt_tokens ?? 0);
  // OpenAI style (prompt_tokens_details.cached_tokens) or DeepSeek style (prompt_cache_hit_tokens).
  const details = (u.prompt_tokens_details ?? {}) as Json;
  const cachedRaw = details.cached_tokens ?? u.prompt_cache_hit_tokens;
  const cached = Number(cachedRaw ?? 0);
  const raw = s.finish ?? "unknown";
  const message: Json = { role: "assistant", content: s.text || null };
  if (toolCalls.length) message.tool_calls = toolCalls.map((c, i) => ({ id: c.id, type: "function", function: { name: c.name, arguments: [...s.calls.values()][i]?.args ?? "{}" } }));
  if (s.reasoning) message.reasoning_content = s.reasoning;
  return {
    text: s.text,
    toolCalls,
    providerOutput: s.reasoning ? [{ type: RAW_ASSISTANT, message }] : undefined,
    reportedCache: { cached_tokens: cachedRaw === undefined ? null : cached, cache_write_tokens: null },
    usage: { inputTokens: Math.max(0, prompt - cached), cacheReadTokens: cached, cacheWriteTokens: 0, outputTokens: Number(u.completion_tokens ?? 0) },
    stopReason: s.refused || raw === "content_filter" ? "refusal"
      : raw === "stop" || raw === "tool_calls" ? "end" : raw === "length" ? "max_tokens" : "other",
    rawStopReason: raw,
  };
}

export class ChatCompletionsProvider implements Provider {
  constructor(
    readonly name: string,
    readonly model: string,
    private readonly opts: {
      baseUrl: string;
      apiKey: string;
      maxTokens: number;
      compat?: ChatCompat;
      headers?: Record<string, string>;
    } & Pick<RetryOptions, "onRetry">,
  ) {}

  async call(systemPrompt: string, messages: Message[], tools: ToolDefinition[], effort?: string, stream?: StreamHandlers): Promise<ModelResponse> {
    const compat = this.opts.compat ?? {};
    const body: Json = {
      model: this.model,
      messages: toChatMessages(systemPrompt, messages, compat),
      tools: tools.length ? tools.map((t) => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.input_schema } })) : undefined,
      stream: true,
      stream_options: { include_usage: true },
      [compat.maxTokensField ?? "max_tokens"]: this.opts.maxTokens,
    };
    Object.assign(body, reasoningFields(this.name, this.model, compat, effort));
    const payload = JSON.stringify(body);

    for (let attempt = 0; ; attempt++) {
      const resp = await fetchWithRetry(
        `${this.opts.baseUrl.replace(/\/+$/, "")}/chat/completions`,
        () => ({
          method: "POST",
          headers: mergeHeaders({
            "content-type": "application/json",
            ...(this.opts.apiKey ? { authorization: `Bearer ${this.opts.apiKey}` } : {}),
          }, this.opts.headers),
          body: payload,
        }),
        { label: this.name, onRetry: this.opts.onRetry },
      );
      const state: StreamState = { text: "", reasoning: "", calls: new Map(), finish: null, usage: null };
      let done = false;
      try {
        for await (const ev of readSse(resp)) {
          if (ev.data === "[DONE]") { done = true; continue; }
          let chunk: Json;
          try { chunk = JSON.parse(ev.data); } catch { continue; }
          if (chunk.error) throw new Error(`${this.name}: stream error: ${JSON.stringify(chunk.error).slice(0, 500)}`);
          const textBefore = state.text.length;
          const before = textBefore + [...state.calls.values()].reduce((n, c) => n + c.args.length, 0);
          applyChunk(state, chunk);
          const after = state.text.length + [...state.calls.values()].reduce((n, c) => n + c.args.length, 0);
          if (after > before) stream?.onTokens?.((after - before) / 4);
          if (state.text.length > textBefore) stream?.onText?.(state.text.slice(textBefore));
        }
      } catch (e) {
        if (e instanceof Error && e.message.includes("stream error")) throw e;
        done = false;
      }
      if (done || state.finish) return finishResponse(state);
      if (attempt >= 2) throw new Error(`${this.name}: stream ended without a finish reason (3 attempts)`);
      this.opts.onRetry?.({ attempt: attempt + 1, waitMs: 1000, reason: "stream ended early" });
      stream?.onRestart?.();
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
}
