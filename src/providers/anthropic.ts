import type { Message, ModelResponse, Provider, StreamHandlers, ToolCall, ToolDefinition } from "../types.ts";
import type { CacheTtl } from "../cache-policy.ts";
import { mergeHeaders } from "./custom.ts";
import { fetchWithRetry, readSse, type RetryOptions } from "./http.ts";

type Block = Record<string, unknown>;

/** Converts neutral messages to Anthropic Messages API format. */
export function toAnthropicMessages(messages: Message[]): Array<{ role: string; content: Block[] }> {
  const out: Array<{ role: string; content: Block[] }> = [];
  for (const m of messages) {
    if (m.role === "assistant" && m.providerOutput) {
      out.push({ role: m.role, content: m.providerOutput });
      continue;
    }
    const blocks: Block[] = [];
    if (m.role === "user") {
      // tool_result blocks must come first in a user message.
      for (const r of m.toolResults ?? []) {
        blocks.push({
          type: "tool_result",
          tool_use_id: r.tool_call_id,
          content: r.content.trim() ? r.content : "(no output)",
          ...(r.is_error ? { is_error: true } : {}),
        });
      }
    }
    for (const p of m.content) {
      if (p.type === "text") {
        if (p.text.trim()) blocks.push({ type: "text", text: p.text });
      } else if (m.role === "user") {
        blocks.push({ type: "image", source: { type: "base64", media_type: p.mediaType, data: p.base64 } });
      }
    }
    if (m.role === "assistant") {
      for (const c of m.toolCalls ?? []) blocks.push({ type: "tool_use", id: c.id, name: c.name, input: c.arguments });
    }
    if (blocks.length) out.push({ role: m.role, content: blocks });
  }
  return out;
}

export class AnthropicProvider implements Provider {
  constructor(
    readonly model: string,
    private readonly apiKey: string,
    private readonly maxTokens: number,
    private readonly retry: Pick<RetryOptions, "onRetry">,
    private readonly baseUrl = process.env.ANTHROPIC_BASE_URL ?? "https://api.anthropic.com",
    /** "1h" asks for the 1-hour cache (2x write price); the default is 5 minutes. */
    private readonly cacheTtl: CacheTtl = "5m",
    /** The provider as Tack names it: claude-api, or a third party that serves the Anthropic format. */
    readonly name: string = "claude-api",
    private readonly extraHeaders?: Record<string, string>,
  ) {}

  async call(systemPrompt: string, messages: Message[], tools: ToolDefinition[], effort?: string, stream?: StreamHandlers): Promise<ModelResponse> {
    const apiMessages = toAnthropicMessages(messages);
    // Cache breakpoints: system (covers tools + system) and the newest block.
    const lastMsg = apiMessages[apiMessages.length - 1];
    const lastBlock = lastMsg?.content[lastMsg.content.length - 1];
    // https://platform.claude.com/docs/en/build-with-claude/prompt-caching: {"type": "ephemeral", "ttl": "1h"}
    const cacheControl = this.cacheTtl === "1h" ? { type: "ephemeral", ttl: "1h" } : { type: "ephemeral" };
    if (lastBlock) lastBlock.cache_control = cacheControl;

    const body = JSON.stringify({
      model: this.model,
      output_config: effort === undefined ? undefined : { effort },
      max_tokens: this.maxTokens,
      system: [{ type: "text", text: systemPrompt, cache_control: cacheControl }],
      tools: tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.input_schema })),
      messages: apiMessages,
      stream: true,
    });

    for (let attempt = 0; ; attempt++) {
      const resp = await fetchWithRetry(
        `${this.baseUrl.replace(/\/+$/, "")}/v1/messages`,
        () => ({
          method: "POST",
          headers: mergeHeaders({
            "content-type": "application/json",
            "anthropic-version": "2023-06-01",
            ...(this.apiKey ? { "x-api-key": this.apiKey } : {}),
          }, this.extraHeaders),
          body,
        }),
        { label: this.name === "claude-api" ? "Anthropic" : this.name, ...this.retry },
      );
      // A proxy that ignores `stream` answers with the whole message.
      if (!resp.headers.get("content-type")?.includes("text/event-stream")) return toResponse((await resp.json()) as AnthropicMessage);
      const message = await readMessageStream(resp, stream);
      if (message) return toResponse(message);
      if (attempt >= 2) throw new Error("Anthropic: stream ended without message_stop (3 attempts)");
      this.retry.onRetry?.({ attempt: attempt + 1, waitMs: 1000, reason: "stream ended early" });
      stream?.onRestart?.();
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
}

interface AnthropicMessage {
  content?: Array<Block & { type: string; text?: string; id?: string; name?: string; input?: unknown }>;
  usage?: Record<string, number>;
  stop_reason?: string;
}

/**
 * Builds the message from a Messages API stream
 * (https://platform.claude.com/docs/en/build-with-claude/streaming). Returns null if the stream ends before
 * message_stop, so the caller can retry; an error event (overloaded, for example) also counts as an early end.
 */
async function readMessageStream(resp: Response, stream?: StreamHandlers): Promise<AnthropicMessage | null> {
  const blocks: Block[] = [];
  const partialJson = new Map<number, string>();
  let usage: Record<string, number> = {};
  let stopReason: string | undefined;
  try {
    for await (const ev of readSse(resp)) {
      let e: Record<string, any>;
      try { e = JSON.parse(ev.data); } catch { continue; }
      switch (e.type) {
        case "message_start":
          usage = { ...(e.message?.usage ?? {}) };
          break;
        case "content_block_start":
          blocks[e.index] = { ...e.content_block };
          if (e.content_block?.type === "tool_use") partialJson.set(e.index, "");
          break;
        case "content_block_delta": {
          const b = blocks[e.index];
          const d = e.delta ?? {};
          if (!b) break;
          if (d.type === "text_delta") {
            b.text = String(b.text ?? "") + d.text;
            stream?.onTokens?.(String(d.text).length / 4);
            stream?.onText?.(d.text);
          } else if (d.type === "input_json_delta") {
            partialJson.set(e.index, (partialJson.get(e.index) ?? "") + d.partial_json);
            stream?.onTokens?.(String(d.partial_json).length / 4);
          } else if (d.type === "thinking_delta") {
            b.thinking = String(b.thinking ?? "") + d.thinking;
            stream?.onTokens?.(String(d.thinking).length / 4);
          } else if (d.type === "signature_delta") {
            b.signature = d.signature;
          }
          break;
        }
        case "content_block_stop": {
          const json = partialJson.get(e.index);
          if (json !== undefined && blocks[e.index]) {
            blocks[e.index]!.input = json.trim() ? JSON.parse(json) : {};
            partialJson.delete(e.index);
          }
          break;
        }
        case "message_delta":
          stopReason = e.delta?.stop_reason ?? stopReason;
          usage = { ...usage, ...(e.usage ?? {}) };
          break;
        case "message_stop":
          return { content: blocks.filter(Boolean) as AnthropicMessage["content"], usage, stop_reason: stopReason };
        case "error":
          return null;
      }
    }
  } catch {
    return null; // dropped connection
  }
  return null;
}

function toResponse(data: AnthropicMessage): ModelResponse {
  const text: string[] = [];
  const toolCalls: ToolCall[] = [];
  for (const b of data.content ?? []) {
    if (b.type === "text" && b.text) text.push(b.text);
    if (b.type === "tool_use" && b.id && b.name) {
      const input = b.input && typeof b.input === "object" && !Array.isArray(b.input) ? (b.input as Record<string, unknown>) : {};
      toolCalls.push({ id: b.id, name: b.name, arguments: input });
    }
  }
  const raw = data.stop_reason ?? "unknown";
  const stopReason =
    raw === "max_tokens" || raw === "model_context_window_exceeded"
      ? "max_tokens"
      : raw === "refusal" ? "refusal"
      : ["end_turn", "tool_use", "stop_sequence"].includes(raw)
        ? "end"
        : "other";
  const u = data.usage ?? {};
  return {
    text: text.join("\n"),
    toolCalls,
    providerOutput: data.content?.some((b) => b.type === "thinking" || b.type === "redacted_thinking") ? data.content : undefined,
    usage: {
      inputTokens: u.input_tokens ?? 0,
      cacheReadTokens: u.cache_read_input_tokens ?? 0,
      cacheWriteTokens: u.cache_creation_input_tokens ?? 0,
      outputTokens: u.output_tokens ?? 0,
    },
    stopReason,
    rawStopReason: raw,
  };
}
