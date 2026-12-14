import type { Message, ModelResponse, Provider, ProviderName, StreamHandlers, ToolCall, ToolDefinition } from "../types.ts";
import type { CacheTtl } from "../cache-policy.ts";
import { mergeHeaders } from "./custom.ts";
import { fetchWithRetry, HttpError, readSse, type RetryOptions } from "./http.ts";

type Item = Record<string, unknown>;

/** The server reported a failure inside the stream; retrying the same request will not help. */
class StreamFailure extends Error {}

/** Converts neutral messages to OpenAI Responses API input items. */
export function toResponsesInput(messages: Message[]): Item[] {
  const items: Item[] = [];
  for (const m of messages) {
    if (m.role === "assistant" && m.providerOutput) {
      items.push(...m.providerOutput);
      continue;
    }
    if (m.role === "user") {
      // Outputs first, so each one directly follows the turn that holds its call.
      for (const r of m.toolResults ?? []) {
        items.push({ type: "function_call_output", call_id: r.tool_call_id, output: r.content.trim() ? r.content : "(no output)" });
      }
      const content: Item[] = [];
      for (const p of m.content) {
        if (p.type === "text") {
          if (p.text.trim()) content.push({ type: "input_text", text: p.text });
        } else {
          content.push({ type: "input_image", image_url: `data:${p.mediaType};base64,${p.base64}` });
        }
      }
      if (content.length) items.push({ type: "message", role: "user", content });
    } else {
      const texts = m.content.filter((p) => p.type === "text" && p.text.trim());
      if (texts.length) {
        items.push({
          type: "message",
          role: "assistant",
          content: texts.map((p) => ({ type: "output_text", text: (p as { text: string }).text })),
        });
      }
      for (const c of m.toolCalls ?? []) {
        items.push({ type: "function_call", call_id: c.id, name: c.name, arguments: JSON.stringify(c.arguments) });
      }
    }
  }
  return items;
}

interface CompletedResponse {
  status?: string;
  output?: Array<{
    type: string;
    content?: Array<{ type: string; text?: string; refusal?: string }>;
    call_id?: string;
    id?: string;
    name?: string;
    arguments?: string;
  }>;
  usage?: { input_tokens?: number; output_tokens?: number; input_tokens_details?: { cached_tokens?: number; cache_write_tokens?: number } };
  incomplete_details?: { reason?: string } | null;
  error?: { message?: string } | null;
}

export function parseResponse(r: CompletedResponse): ModelResponse {
  const text: string[] = [];
  let refused = false;
  const toolCalls: ToolCall[] = [];
  for (const item of r.output ?? []) {
    if (item.type === "message") {
      for (const c of item.content ?? []) {
        if (c.type === "output_text" && c.text) text.push(c.text);
        if (c.type === "refusal") {
          refused = true;
          if (c.refusal) text.push(c.refusal);
        }
      }
    } else if (item.type === "function_call") {
      let args: Record<string, unknown> = {};
      let ok = true;
      try {
        const parsed = JSON.parse(item.arguments || "{}");
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) args = parsed;
        else ok = false;
      } catch {
        ok = false;
      }
      if (!ok) args = { _unparsed_arguments: item.arguments ?? "" };
      toolCalls.push({ id: item.call_id ?? item.id ?? `call_${toolCalls.length}`, name: item.name ?? "", arguments: args });
    }
  }
  const input = r.usage?.input_tokens ?? 0;
  const cached = r.usage?.input_tokens_details?.cached_tokens ?? 0;
  const written = r.usage?.input_tokens_details?.cache_write_tokens ?? 0;
  const raw = r.status === "incomplete" ? `incomplete:${r.incomplete_details?.reason ?? "unknown"}` : (r.status ?? "completed");
  return {
    text: text.join("\n"),
    toolCalls,
    providerOutput: r.output?.some((item) => item.type === "reasoning") ? r.output : undefined,
    reportedCache: { cached_tokens: r.usage?.input_tokens_details?.cached_tokens ?? null, cache_write_tokens: r.usage?.input_tokens_details?.cache_write_tokens ?? null },
    usage: { inputTokens: input - cached - written, cacheReadTokens: cached, cacheWriteTokens: written, outputTokens: r.usage?.output_tokens ?? 0 },
    stopReason: refused || raw === "incomplete:content_filter" ? "refusal"
      : raw === "completed" ? "end" : raw === "incomplete:max_output_tokens" ? "max_tokens" : "other",
    rawStopReason: raw,
  };
}

export interface ResponsesAuth {
  token(): Promise<string>;
  /** Called after a 401; should get a fresh token. Return false if it cannot. */
  onUnauthorized?(): Promise<boolean>;
}

/**
 * OpenAI Responses API over SSE. Used for both --provider openai-api (API key)
 * and --provider chatgpt-sub (Sign in with ChatGPT token). Same endpoint,
 * store:false, stream:true, full history in `input` every turn.
 */
export class ResponsesProvider implements Provider {
  constructor(
    readonly name: string,
    readonly model: string,
    private readonly auth: ResponsesAuth,
    private readonly opts: Pick<RetryOptions, "onRetry"> & {
      /** Sent as prompt_cache_key and the session headers on every request so turns of one run share a cache. */
      cacheKey: string;
      /** "12h" asks for the 12-hour cache (2.5x write price); the default "30m" sends nothing extra. */
      cacheTtl?: CacheTtl;
      headers?: Record<string, string>;
    },
    private readonly baseUrl = process.env.OPENAI_BASE_URL ?? "https://api.openai.com/v1",
  ) {}

  async call(systemPrompt: string, messages: Message[], tools: ToolDefinition[], effort?: string, stream?: StreamHandlers): Promise<ModelResponse> {
    const body = JSON.stringify({
      model: this.model,
      reasoning: effort === undefined ? undefined : { effort },
      // Developer message first (not `instructions`) keeps the prefix cacheable on newer models.
      input: [{ type: "message", role: "developer", content: [{ type: "input_text", text: systemPrompt }] }, ...toResponsesInput(messages)],
      tools: tools.map((t) => ({ type: "function", name: t.name, description: t.description, parameters: t.input_schema })),
      store: false,
      stream: true,
      prompt_cache_key: this.opts.cacheKey,
      // https://developers.openai.com/api/docs/guides/prompt-caching: prompt_cache_options.ttl "30m" (default) or "12h".
      prompt_cache_options: this.opts.cacheTtl === "12h" ? { ttl: "12h" } : undefined,
    });

    let refreshed = false;
    for (let streamAttempt = 0; ; streamAttempt++) {
      let resp: Response;
      try {
        resp = await fetchWithRetry(
          `${this.baseUrl.replace(/\/+$/, "")}/responses`,
          async () => {
            const tok = await this.auth.token();
            return {
              method: "POST",
              headers: mergeHeaders({
                "content-type": "application/json",
                ...(tok ? { authorization: `Bearer ${tok}` } : {}),
                // Same key as prompt_cache_key: routes every turn of one run to the same cache.
                "session-id": this.opts.cacheKey,
                "x-client-request-id": this.opts.cacheKey,
              }, this.opts.headers),
              body,
            };
          },
          { label: this.name, onRetry: this.opts.onRetry },
        );
      } catch (e) {
        if (e instanceof HttpError && e.status === 401 && !refreshed && this.auth.onUnauthorized) {
          refreshed = true;
          if (await this.auth.onUnauthorized()) continue;
        }
        throw e;
      }

      let final: CompletedResponse | null = null;
      try {
        for await (const ev of readSse(resp)) {
          if (ev.data === "[DONE]") continue;
          let payload: { type?: string; delta?: string; logprobs?: unknown[]; response?: CompletedResponse; message?: string; error?: { message?: string } };
          try {
            payload = JSON.parse(ev.data);
          } catch {
            continue;
          }
          const type = payload.type ?? ev.event;
          if ((type === "response.output_text.delta" || type === "response.function_call_arguments.delta") && payload.delta) {
            // SSE text chunks can span token boundaries. Exact billing stays in response.usage.
            stream?.onTokens?.(payload.logprobs?.length || Buffer.byteLength(payload.delta) / 4);
            if (type === "response.output_text.delta") stream?.onText?.(payload.delta);
          }
          if (type === "response.completed" || type === "response.incomplete") final = payload.response ?? null;
          else if (type === "response.failed") {
            throw new StreamFailure(`${this.name}: response failed: ${payload.response?.error?.message ?? ev.data.slice(0, 500)}`);
          } else if (type === "error") {
            throw new StreamFailure(`${this.name}: stream error: ${payload.message ?? payload.error?.message ?? ev.data.slice(0, 500)}`);
          }
        }
      } catch (e) {
        if (e instanceof StreamFailure) throw e;
        final = null; // dropped connection: retry below
      }
      if (final) return parseResponse(final);
      if (streamAttempt >= 2) throw new Error(`${this.name}: stream ended without response.completed (3 attempts)`);
      this.opts.onRetry?.({ attempt: streamAttempt + 1, waitMs: 1000, reason: "stream ended early" });
      stream?.onRestart?.();
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
}
