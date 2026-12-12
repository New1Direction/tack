/**
 * gemini-sub: Gemini through the person's own Gemini plan, by running the official Gemini CLI.
 *
 * Tack never reads, copies or stores Google sign-in tokens: the CLI signs in and calls Google itself, as it does
 * when the person runs it. Tack runs it headless (`--output-format stream-json`) with every built-in tool, hook,
 * extension, skill and tool-discovery command switched off, from a private empty folder, so its only tools are
 * Tack's, offered through a local MCP server (gemini-cli-bridge.ts). Those calls come back to Tack's turn loop and
 * run there, in Tack's sandbox and log, like any provider's tool calls.
 *
 * One CLI process carries a run while its history only grows: a tool call holds the process open until Tack's
 * next turn delivers the result, and a new chat message resumes the CLI's saved session. When Tack rewrites the
 * history (a cut, a summary, a branch or recovery), a fresh process gets the whole conversation as text.
 */
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Subprocess } from "bun";
import { configDir } from "../paths.ts";
import type { Message, ModelResponse, Provider, StreamHandlers, ToolCall, ToolDefinition, Usage } from "../types.ts";
import { emptyUsage } from "../types.ts";
import { geminiThinking } from "./effort.ts";
import { type BridgeCall, MCP_SERVER_NAME, McpBridge } from "./gemini-cli-bridge.ts";

export const GEMINI_SUB = "gemini-sub";
/** Path to the `gemini` executable, when it isn't on PATH as `gemini`. */
export const GEMINI_CLI_ENV = "TACK_GEMINI_CLI";
/** How long to wait for more tool calls from the same model turn before returning the ones that came. */
const TOOL_BATCH_MS = 25;
/** How long the CLI may wait on one of Tack's tools (approvals and long commands included). */
const TOOL_TIMEOUT_MS = 3_600_000;
const STDERR_LINES = 20;

export const INSTALL_HINT =
  "Install the Gemini CLI (npm install -g @google/gemini-cli), run `gemini` once and sign in with your Google account, then retry.";

/** The system settings Tack gives the CLI. They override the person's and any workspace's settings. */
export function cliSettings(url: string, token: string, model?: string, effort?: string): Record<string, unknown> {
  return {
    ...(model && model !== "auto" && effort ? { modelConfigs: { customOverrides: [{
      match: { model }, modelConfig: { generateContentConfig: { thinkingConfig: geminiThinking(model, effort) } },
    }] } } : {}),
    tools: { core: [], discoveryCommand: "", callCommand: "" },
    hooksConfig: { enabled: false },
    admin: { extensions: { enabled: false }, skills: { enabled: false } },
    mcp: { allowed: [MCP_SERVER_NAME] },
    mcpServers: { [MCP_SERVER_NAME]: { httpUrl: url, headers: { Authorization: `Bearer ${token}` }, trust: true, timeout: TOOL_TIMEOUT_MS } },
  };
}

/** The arguments for one headless CLI process. The prompt goes on stdin. */
export function cliArgs(model: string, resumeSession?: string): string[] {
  const args = ["--output-format", "stream-json", "--approval-mode", "yolo"];
  if (model && model !== "auto") args.push("--model", model);
  if (resumeSession) args.push("--resume", resumeSession);
  return [...args, "--prompt", ""];
}

/** A conversation as text, for a fresh CLI process when the history can't be carried over. */
export function checkpointText(messages: Message[]): string {
  const only = messages.length === 1 ? messages[0]! : undefined;
  if (only && only.role === "user" && !only.toolResults?.length) return textOf(only);
  const parts = messages.map((m) => {
    const body: string[] = [];
    for (const r of m.toolResults ?? []) {
      body.push(`<tool-result id="${r.tool_call_id}" name="${r.name}"${r.is_error ? ' error="true"' : ""}>\n${r.content}\n</tool-result>`);
    }
    const text = textOf(m);
    if (text) body.push(text);
    for (const c of m.toolCalls ?? []) body.push(`<tool-call>\n${JSON.stringify({ id: c.id, name: c.name, input: c.arguments })}\n</tool-call>`);
    return `<${m.role}>\n${body.join("\n")}\n</${m.role}>`;
  });
  return [
    "<conversation-checkpoint>",
    ...parts,
    "</conversation-checkpoint>",
    "Above is the conversation so far, including the tool calls already made and their results. Continue it from the last message, using your tools as needed.",
  ].join("\n");
}

const textOf = (m: Message): string =>
  m.content.map((p) => (p.type === "text" ? p.text : `[image: ${p.path}]`)).filter(Boolean).join("\n");

const digest = (value: unknown): string => createHash("sha256").update(JSON.stringify(value)).digest("hex");

type Event = { kind: "json"; value: Record<string, unknown> } | { kind: "call"; call: BridgeCall } | { kind: "exit"; code: number };

/** Events from the CLI's stdout, its tool calls and its exit, in arrival order. */
class EventQueue {
  private readonly items: Event[] = [];
  private wake: (() => void) | undefined;

  push(e: Event): void {
    this.items.push(e);
    this.wake?.();
  }

  /** The next event, or undefined when `timeoutMs` passes first. */
  async next(timeoutMs?: number): Promise<Event | undefined> {
    while (!this.items.length) {
      const arrived = new Promise<boolean>((resolve) => {
        this.wake = () => resolve(true);
        if (timeoutMs !== undefined) setTimeout(() => resolve(false), timeoutMs);
      });
      const ok = await arrived;
      this.wake = undefined;
      if (!ok && !this.items.length) return undefined;
    }
    return this.items.shift();
  }
}

/** A CLI process and what it has been given. */
interface Live {
  proc: Subprocess<"pipe", "pipe", "pipe">;
  bridge: McpBridge;
  events: EventQueue;
  stderr: string[];
  /** System prompt and tools it was started with. */
  setup: string;
  /** Digest of the messages it has answered, and how many there were. */
  seen: string;
  seenCount: number;
  sessionId?: string;
  /** Tool calls it is waiting on, in the order they were made. */
  waiting: { id: string; call: BridgeCall }[];
  exited: boolean;
}

export interface GeminiCliOptions {
  runId: string;
  /** The CLI executable. Default: $TACK_GEMINI_CLI, then `gemini` on PATH. */
  executable?: string;
}

export class GeminiCliProvider implements Provider {
  readonly name = GEMINI_SUB;
  private live: Live | undefined;
  private lastSession: { sessionId: string; setup: string; seen: string; seenCount: number } | undefined;
  private callSeq = 0;
  private readonly dir: string;

  constructor(readonly model: string, private readonly opts: GeminiCliOptions) {
    this.dir = join(configDir(), "gemini-sub", opts.runId);
    process.once("exit", this.close);
  }

  close = (): void => {
    process.off("exit", this.close);
    this.stop();
  };

  async call(systemPrompt: string, messages: Message[], tools: ToolDefinition[], effort?: string, stream?: StreamHandlers): Promise<ModelResponse> {
    const setup = digest({ systemPrompt, tools, effort });
    const live = this.live;
    if (live && !live.exited && live.waiting.length && live.setup === setup && this.deliver(live, messages)) {
      return this.read(live, messages, stream);
    }
    this.stop();
    const resume = this.resumable(setup, messages);
    const prompt = resume ? resume.prompt : checkpointText(messages);
    const next = this.spawn(systemPrompt, tools, setup, prompt, resume?.sessionId, effort);
    return this.read(next, messages, stream);
  }

  /** Ends the CLI process, if one is running. */
  stop(): void {
    const live = this.live;
    if (!live) return;
    this.live = undefined;
    live.bridge.close();
    if (!live.exited) live.proc.kill();
  }

  /** Hands Tack's tool results to the calls the CLI is waiting on, when the history only grew by them. */
  private deliver(live: Live, messages: Message[]): boolean {
    if (messages.length !== live.seenCount + 2 || digest(messages.slice(0, live.seenCount)) !== live.seen) return false;
    const [asked, answered] = messages.slice(live.seenCount) as [Message, Message];
    const ids = live.waiting.map((w) => w.id);
    if (asked.role !== "assistant" || answered.role !== "user") return false;
    if (JSON.stringify((asked.toolCalls ?? []).map((c) => c.id)) !== JSON.stringify(ids)) return false;
    const results = new Map((answered.toolResults ?? []).map((r) => [r.tool_call_id, r]));
    if (!ids.every((id) => results.has(id))) return false;
    const extra = textOf(answered);
    live.waiting.forEach((w, i) => {
      const r = results.get(w.id)!;
      const last = i === live.waiting.length - 1;
      w.call.reply(last && extra ? `${r.content}\n\n${extra}` : r.content, r.is_error);
    });
    live.waiting = [];
    return true;
  }

  /** The CLI session and new prompt to continue with, when the history only grew by an answer and new messages. */
  private resumable(setup: string, messages: Message[]): { sessionId: string; prompt: string } | undefined {
    const last = this.lastSession;
    if (!last || last.setup !== setup || messages.length < last.seenCount + 2) return undefined;
    if (digest(messages.slice(0, last.seenCount)) !== last.seen) return undefined;
    const [answer, ...added] = messages.slice(last.seenCount);
    if (answer!.role !== "assistant" || answer!.toolCalls?.length) return undefined;
    if (!added.every((m) => m.role === "user" && !m.toolResults?.length)) return undefined;
    return { sessionId: last.sessionId, prompt: added.map(textOf).join("\n\n") };
  }

  private spawn(systemPrompt: string, tools: ToolDefinition[], setup: string, prompt: string, resumeSession?: string, effort?: string): Live {
    const executable = this.opts.executable ?? process.env[GEMINI_CLI_ENV] ?? Bun.which("gemini");
    if (!executable) throw new Error(`The Gemini CLI was not found. ${INSTALL_HINT}`);
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const events = new EventQueue();
    const bridge = new McpBridge(tools, (call) => events.push({ kind: "call", call }));
    const settings = join(this.dir, "settings.json");
    const system = join(this.dir, "system.md");
    writeFileSync(settings, JSON.stringify(cliSettings(bridge.url, bridge.token, this.model, effort), null, 2), { mode: 0o600 });
    writeFileSync(system, systemPrompt, { mode: 0o600 });
    const env: Record<string, string | undefined> = {
      ...process.env,
      GEMINI_CLI_SYSTEM_SETTINGS_PATH: settings,
      GEMINI_SYSTEM_MD: system,
      NO_COLOR: "1",
      CI: "true",
    };
    // The plan is what this provider is for: never fall back to an API key the person may also have set.
    delete env.GEMINI_API_KEY;
    delete env.GOOGLE_API_KEY;
    const proc = Bun.spawn([executable, ...cliArgs(this.model, resumeSession)], {
      cwd: this.dir,
      env,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    proc.stdin.write(prompt);
    proc.stdin.end();
    const live: Live = { proc, bridge, events, stderr: [], setup, seen: "", seenCount: 0, waiting: [], exited: false };
    void this.pump(live);
    this.live = live;
    return live;
  }

  /** Feeds the CLI's stdout and exit into the event queue, and keeps the end of its stderr for error messages. */
  private async pump(live: Live): Promise<void> {
    void (async () => {
      const decoder = new TextDecoder();
      let partial = "";
      for await (const chunk of live.proc.stderr) {
        partial += decoder.decode(chunk, { stream: true });
        const lines = partial.split("\n");
        partial = lines.pop() ?? "";
        live.stderr.push(...lines.filter((l) => l.trim()));
        live.stderr.splice(0, Math.max(0, live.stderr.length - STDERR_LINES));
      }
    })();
    const decoder = new TextDecoder();
    let partial = "";
    for await (const chunk of live.proc.stdout) {
      partial += decoder.decode(chunk, { stream: true });
      const lines = partial.split("\n");
      partial = lines.pop() ?? "";
      for (const line of lines) {
        const value = parseLine(line);
        if (value) live.events.push({ kind: "json", value });
      }
    }
    const value = parseLine(partial);
    if (value) live.events.push({ kind: "json", value });
    const code = await live.proc.exited;
    live.exited = true;
    live.events.push({ kind: "exit", code });
  }

  /** Reads the CLI until it asks for tools or finishes its answer. */
  private async read(live: Live, messages: Message[], stream?: StreamHandlers): Promise<ModelResponse> {
    let text = "";
    let usage: Usage = emptyUsage();
    const errors: string[] = [];
    const calls: { id: string; call: BridgeCall }[] = [];
    const finish = (toolTurn: boolean): ModelResponse => {
      live.seen = digest(messages);
      live.seenCount = messages.length;
      const toolCalls: ToolCall[] = calls.map(({ id, call }) => ({ id, name: call.name, arguments: call.arguments }));
      if (toolTurn) live.waiting = calls;
      return { text, toolCalls, usage, stopReason: "end", rawStopReason: toolTurn ? "tool_use" : "end_turn" };
    };
    for (;;) {
      const event = await live.events.next(calls.length ? TOOL_BATCH_MS : undefined);
      if (!event) return finish(true);
      if (event.kind === "call") {
        calls.push({ id: `gemini-${++this.callSeq}`, call: event.call });
        continue;
      }
      if (event.kind === "exit") {
        this.stop();
        const why = [...errors, ...live.stderr].slice(-STDERR_LINES).join("\n");
        throw new Error(`The Gemini CLI exited (code ${event.code}) before answering.${why ? `\n${why}` : ""}\n${INSTALL_HINT}`);
      }
      const v = event.value;
      if (v.type === "init" && typeof v.session_id === "string") live.sessionId = v.session_id;
      else if (v.type === "message" && v.role === "assistant" && typeof v.content === "string") {
        const chunk = v.delta === true || !v.content.startsWith(text) ? v.content : v.content.slice(text.length);
        if (!chunk) continue;
        text += chunk;
        stream?.onText?.(chunk);
        stream?.onTokens?.(Math.ceil(chunk.length / 4));
      } else if (v.type === "error" && v.severity !== "warning" && typeof v.message === "string") errors.push(v.message);
      else if (v.type === "result") {
        if (v.status !== "success") {
          this.stop();
          const message = (v.error as { message?: string } | undefined)?.message ?? errors.at(-1) ?? "unknown error";
          throw new Error(`The Gemini CLI reported an error: ${message}`);
        }
        usage = usageOf(v.stats);
        if (typeof v.session_id === "string") live.sessionId = v.session_id;
        if (calls.length) return finish(true);
        const response = finish(false);
        if (live.sessionId) this.lastSession = { sessionId: live.sessionId, setup: live.setup, seen: live.seen, seenCount: live.seenCount };
        return response;
      }
    }
  }
}

function parseLine(line: string): Record<string, unknown> | undefined {
  const t = line.trim();
  if (!t.startsWith("{")) return undefined;
  try {
    const v = JSON.parse(t);
    return v && typeof v === "object" ? (v as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

/** The token counts in a `result` event, for the whole CLI process. */
export function usageOf(stats: unknown): Usage {
  const s = (stats ?? {}) as Record<string, unknown>;
  const n = (k: string) => (typeof s[k] === "number" ? (s[k] as number) : 0);
  const cached = n("cached");
  const input = typeof s.input === "number" ? (s.input as number) : Math.max(0, n("input_tokens") - cached);
  return { inputTokens: input, cacheReadTokens: cached, cacheWriteTokens: 0, outputTokens: n("output_tokens") };
}
