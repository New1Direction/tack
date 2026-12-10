import type { Message, ModelResponse, Provider, ToolCall, ToolDefinition } from "../types.ts";
import type { CacheTtl } from "../cache-policy.ts";
import { fetchWithRetry, type RetryOptions } from "./http.ts";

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
  readonly name = "claude-api" as const;

  constructor(
    readonly model: string,
    private readonly apiKey: string,
    private readonly maxTokens: number,
    private readonly retry: Pick<RetryOptions, "onRetry">,
    private readonly baseUrl = process.env.ANTHROPIC_BASE_URL ?? "https://api.anthropic.com",
    /** "1h" asks for the 1-hour cache (2x write price); the default is 5 minutes. */
    private readonly cacheTtl: CacheTtl = "5m",
  ) {}

  async call(systemPrompt: string, messages: Message[], tools: ToolDefinition[], effort?: string): Promise<ModelResponse> {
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
    });

    const resp = await fetchWithRetry(
      `${this.baseUrl}/v1/messages`,
      () => ({
        method: "POST",
        headers: { "content-type": "application/json", "anthropic-version": "2023-06-01", "x-api-key": this.apiKey },
        body,
      }),
      { label: "Anthropic", ...this.retry },
    );
    const data = (await resp.json()) as {
      content?: Array<{ type: string; text?: string; id?: string; name?: string; input?: unknown }>;
      usage?: Record<string, number>;
      stop_reason?: string;
    };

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
        : ["end_turn", "tool_use", "stop_sequence", "refusal"].includes(raw)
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
}
