/** Providers with their own wire format and sign-in. */
export const BUILTIN_PROVIDERS = ["claude-api", "claude-sub", "openai-api", "chatgpt-sub", "gemini-sub"] as const;
export type BuiltinProvider = (typeof BUILTIN_PROVIDERS)[number];
/** A built-in provider, a catalog provider (see providers/catalog.ts) or "openai-compatible". */
export type ProviderName = string;

export type ToolName = "read" | "edit" | "search" | "bash" | "bash_outside_sandbox" | "cut" | "subrun";

export interface ToolDefinition {
  name: ToolName;
  description: string;
  input_schema: Record<string, unknown>;
}

export interface ToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

export interface ToolResult {
  log_seq?: number;
  tool_call_id: string;
  name: string;
  content: string;
  is_error: boolean;
}

export type ImageMediaType = "image/png" | "image/jpeg" | "image/webp" | "image/gif";

export interface ImagePart {
  type: "image";
  mediaType: ImageMediaType;
  base64: string;
  path: string;
}

export interface TextPart {
  type: "text";
  text: string;
}

export type ContentPart = TextPart | ImagePart;
/** Original ordered provider blocks for a turn that carries reasoning state. */
export type ProviderOutput = Record<string, unknown>[];

/**
 * Provider-neutral message. A user message serializes its toolResults
 * before its content; an assistant message serializes content before toolCalls.
 */
export interface Message {
  role: "user" | "assistant";
  content: ContentPart[];
  toolCalls?: ToolCall[];
  toolResults?: ToolResult[];
  providerOutput?: ProviderOutput;
}

/** inputTokens excludes cached tokens. Context size = input + cacheRead + cacheWrite. */
export interface Usage {
  inputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
}

export interface ModelResponse {
  text: string;
  toolCalls: ToolCall[];
  providerOutput?: ProviderOutput;
  usage: Usage;
  reportedCache?: { cached_tokens: number | null; cache_write_tokens: number | null };
  /** "end": the model finished on its own. "max_tokens": output was cut off. */
  stopReason: "end" | "max_tokens" | "refusal" | "other";
  rawStopReason: string;
}

export interface Provider {
  close?(): void;
  readonly name: string;
  readonly model: string;
  call(systemPrompt: string, messages: Message[], tools: ToolDefinition[], effort?: string, stream?: StreamHandlers): Promise<ModelResponse>;
}

/** What a provider reports while a reply streams in. */
export interface StreamHandlers {
  /** Roughly how many output tokens just arrived (text, tool input or reasoning). */
  onTokens?(delta: number): void;
  /** Reply text as it arrives. Unsanitized: whoever shows it must sanitize it. */
  onText?(delta: string): void;
  /** The stream broke and is being retried from the start; drop text received so far. */
  onRestart?(): void;
}

export function emptyUsage(): Usage {
  return { inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0 };
}

export function contextTokens(u: Usage): number {
  return u.inputTokens + u.cacheReadTokens + u.cacheWriteTokens;
}
