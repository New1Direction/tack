import { catalogModel } from "./providers/catalog.ts";
import { HttpError } from "./providers/http.ts";
import { isRunNoteBlock } from "./run-note.ts";
import type { ContentPart, Message, ProviderOutput, ToolDefinition } from "./types.ts";

// A working limit for unknown endpoints, not a claim about any particular model.
export const DEFAULT_WINDOW = 128_000;
export class ContextLimit extends Error {}

// Signed thinking and gateway reasoning can be mandatory alongside a tool call.
// Keep them with the intact call even when earlier rounds leave the window.
export function requiredReplay(output?: ProviderOutput) {
  return output?.some(p => p.type === "gemini_model_parts" || p.type === "thinking" ||
    p.type === "redacted_thinking" || p.type === "chat_assistant_message") ? output : undefined;
}

export function contextBudget(provider: string, model: string, maxTokens: number | undefined,
  override?: number, advertised?: number) {
  const entry = catalogModel(provider === "gemini-sub" ? "gemini" : provider, model);
  const fallback = provider === "claude-sub" ? (/\[1m\]/i.test(model) ? 1_000_000 : 200_000) : DEFAULT_WINDOW;
  const window = override ?? advertised ?? entry?.contextWindow ?? fallback;
  const output = Math.min(maxTokens ?? Math.min(32_000, Math.floor(window / 4)), entry?.maxTokens || Infinity);
  const input = window - output - Math.ceil(window / 10);
  if (!Number.isSafeInteger(window) || !Number.isSafeInteger(output) || output < 1 || input < 1) {
    throw new ContextLimit("The context window must fit --max-tokens and a 10% safety margin.");
  }
  return { window, output, input };
}

// Estimate on the assembled input, including the latest tool batch, before sending
// it. Raw provider blocks can include opaque reasoning, signatures and arguments.
const tokens = (text: string) => Math.ceil(Buffer.byteLength(text) / 3);
const partTokens = (part: ContentPart) => part.type === "text" ? 6 + tokens(part.text)
  : Math.min(16_384, Math.max(2048, Math.ceil(part.base64.length / 256)));

export function messageTokens(m: Message): number {
  const body = m.content.reduce((n,p) => n + partTokens(p), 0)
    + (m.toolCalls ?? []).reduce((n,c) => n + 16 + tokens(JSON.stringify(c)), 0)
    + (m.toolResults ?? []).reduce((n,r) => n + 16 + tokens(r.tool_call_id) + tokens(r.name) + tokens(r.content), 0);
  return 12 + Math.max(body, m.providerOutput ? tokens(JSON.stringify(m.providerOutput)) : 0);
}

export function estimateRequest(system: string, messages: Message[], tools: ToolDefinition[]): number {
  return 64 + tokens(system) + tokens(JSON.stringify(tools)) + messages.reduce((sum, m) => sum + messageTokens(m), 0);
}

export function isOverflow(error: unknown): boolean {
  return error instanceof HttpError && [400, 413, 422].includes(error.status) &&
    /context_length_exceeded|model_context_window_exceeded|maximum context length|prompt is too long|input (?:is )?too long|input token count .{0,80}exceeds/i.test(error.body);
}

const elision = "\n[tool output shortened for context; full result in the execution log]\n";
function shorten(text: string, bytes: number) {
  if (Buffer.byteLength(text) <= bytes + Buffer.byteLength(elision)) return text;
  const buf = Buffer.from(text);
  let end = Math.floor(bytes / 2), start = buf.length - end;
  // Do not split multi-byte code points at either edge.
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) end--;
  while (start < buf.length && (buf[start]! & 0xc0) === 0x80) start++;
  return buf.toString("utf8", 0, end) + elision + buf.toString("utf8", start);
}

function tooLarge(): never {
  throw new ContextLimit("The pinned task, current request or tools cannot fit. Shorten the input, remove large images or tools, or set --context-window to the model's actual limit.");
}

/**
 * Build a bounded view without rewriting history. Normalized messages are a
 * pinned user message followed by assistant/user pairs. Never separate a tool
 * call from its results, or silently truncate the active user's instructions.
 */
export function fitRequest(system: string, messages: Message[], tools: ToolDefinition[], limit: number) {
  const before = estimateRequest(system, messages, tools);
  if (before <= limit) return { messages, before, after: before, omitted: 0, shortened: 0 };
  if (messages.length < 3) return tooLarge();
  const first = messages[0]!;
  const latest = messages.at(-1)!;
  const prior = messages.at(-2)!;
  const note = messages.flatMap(m => m.role === "user" ? m.content : [])
    .findLast(p => p.type === "text" && isRunNoteBlock(p.text));
  const human = messages.findLast(m => m.role === "user" && !m.toolResults?.length &&
    m.content.some(p => p.type === "image" || !p.text.startsWith("[meter]\n")));
  const bare = ({ providerOutput, ...m }: Message): Message => {
    const required = requiredReplay(providerOutput);
    return required ? { ...m, providerOutput: required } : m;
  };
  const history = messages.slice(1, -2).map(bare);
  // Drop old complete rounds first. A changed prefix invalidates cached reasoning.
  const base = estimateRequest(system, [first, bare(prior), bare(latest)], tools);
  let remaining = limit - base, start = history.length;
  while (start >= 2) {
    const size = messageTokens(history[start-2]!) + messageTokens(history[start-1]!);
    if (size > remaining) break;
    remaining -= size;
    start -= 2;
  }
  for (; start <= history.length; start += 2) {
    const kept = history.slice(start);
    const prefix = [...first.content];
    if (start) {
      prefix.push({type:"text",text:`[runtime] ${start/2} earlier rounds omitted to fit the context window. See the run transcript and log for details.`});
      if (note && !prefix.includes(note) && !messages.slice(start+1).some(m => m.content.includes(note))) prefix.push(note);
      if (human && human !== first && messages.indexOf(human) <= start) {
        prefix.push(...human.content.filter(p => p.type === "image" || !p.text.startsWith("[meter]\n")));
      }
    }
    const view = [{...first, content: prefix}, ...kept, bare(prior), bare(latest)];
    let after = estimateRequest(system, view, tools);
    if (after <= limit) return { messages: view, before, after, omitted: start/2, shortened: 0 };
    if (kept.length) continue;
    if (!latest.toolResults?.length) {
      // A very large previous reply can crowd out the next human request.
      if (!start) prefix.push({ type: "text", text: "[runtime] Earlier reply omitted to fit the context window." });
      prefix.push(...latest.content);
      const single = [view[0]!];
      after = estimateRequest(system, single, tools);
      if (after <= limit) return { messages: single, before, after, omitted: start/2 + 1, shortened: 0 };
      return tooLarge();
    }
    const results = latest.toolResults;
    const last = view.at(-1)!;
    for (let bytes = Math.floor(3 * limit / results.length); ; bytes = Math.floor(bytes / 2)) {
      last.toolResults = results.map(r => ({ ...r, content: shorten(r.content, bytes) }));
      after = estimateRequest(system, view, tools);
      if (after <= limit) return { messages: view, before, after, omitted: start/2,
        shortened: last.toolResults.filter((r,i) => r.content !== results[i]!.content).length };
      if (!bytes) break;
    }
  }
  return tooLarge();
}
