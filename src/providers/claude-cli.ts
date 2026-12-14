/**
 * claude-sub: Claude through the person's own Claude Code subscription, by running the official Claude Code CLI.
 *
 * Tack never reads, copies or stores Claude OAuth tokens or `~/.claude/.credentials.json`: the CLI signs in
 * and calls Anthropic itself, as it does when the person runs it (`claude auth login`). Tack runs it headless
 * (`--input-format stream-json --output-format stream-json`) with every built-in tool, setting source, hook,
 * skill, auto-memory, auto-compaction and external MCP server switched off, from a private empty folder, and
 * removes API-key / third-party-provider env vars so it never falls back silently to API billing. Tack's own
 * tools are offered over Claude Code's in-band SDK MCP control protocol, so every tool call comes back to
 * Tack's turn loop and runs in Tack's sandbox and sealed log.
 *
 * One CLI process carries a run across both tool turns and follow-up chat messages while its setup and history
 * prefix only grow. When Tack rewrites the history (a cut, a summary, a branch, recovery or context fitting)
 * or changes system prompt, tools or effort, a fresh process gets the conversation as a checkpoint.
 */
import { createHash } from "node:crypto";
import { mkdirSync, statSync } from "node:fs";
import { join } from "node:path";
import type { Subprocess } from "bun";
import { configDir } from "../paths.ts";
import type { ContentPart, Message, ModelResponse, Provider, StreamHandlers, ToolCall, ToolDefinition, ToolResult, Usage } from "../types.ts";
import { emptyUsage } from "../types.ts";
import { HttpError } from "./http.ts";

export const CLAUDE_SUB = "claude-sub";
/** Path to the `claude` executable, when it isn't on PATH as `claude`. */
export const CLAUDE_CLI_ENV = "TACK_CLAUDE_CLI";
export const MCP_SERVER_NAME = "tack";
export const TOOL_PREFIX = "mcp__tack__";
export const MINIMUM_VERSION = "2.1.248";

const MAX_TOOL_NAME_LEN = 64;
const MAX_TOOL_DESCRIPTION_BYTES = 2048;
const INIT_TIMEOUT_MS = 30_000;
const STDERR_LINES = 20;

export const INSTALL_HINT =
  "Install Claude Code, run `claude auth login` with your Claude subscription, then retry.";

export interface ClaudeAdvertisedModel {
  value: string;
  resolvedModel?: string;
  displayName?: string;
  description?: string;
  supportsEffort?: boolean;
  supportedEffortLevels?: string[];
  contextWindow?: number;
  maxInputTokens?: number;
}

export interface ClaudeProbeResult {
  version?: string;
  account: Record<string, unknown>;
  models: ClaudeAdvertisedModel[];
}

function isFile(path: string): boolean {
  return statSync(path, { throwIfNoEntry: false })?.isFile() === true;
}

function checkExecutableCandidate(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (isFile(trimmed)) return trimmed;
  return Bun.which(trimmed) ?? undefined;
}

/** Resolves the `claude` CLI binary from `override`, `$TACK_CLAUDE_CLI`, `PATH`, or standard install locations. */
export function resolveClaudeExecutable(override?: string): string | undefined {
  if (override !== undefined) return checkExecutableCandidate(override);
  const fromEnv = process.env[CLAUDE_CLI_ENV];
  if (fromEnv !== undefined && fromEnv.trim() !== "") return checkExecutableCandidate(fromEnv);
  const onPath = Bun.which("claude");
  if (onPath) return onPath;
  const candidates: string[] = [];
  const home = process.env.HOME;
  if (home) {
    candidates.push(join(home, ".local", "bin", "claude"), join(home, ".claude", "local", "claude"));
  }
  candidates.push("/opt/homebrew/bin/claude", "/usr/local/bin/claude");
  return candidates.find(isFile);
}

/** Compares a Claude Code version (e.g. `"2.1.346"` or `"2.2.0-beta.1"`) against `minimum`. */
export function versionAtLeast(found: string, minimum: string): boolean {
  const parse = (raw: string): number[] | undefined => {
    const core = raw.split(/[-+]/)[0] ?? "";
    const parts = core.split(".").map((s) => s.trim()).filter(Boolean);
    if (!parts.length) return undefined;
    const nums = parts.map((p) => (/^\d+$/.test(p) ? Number(p) : NaN));
    return nums.every((n) => Number.isSafeInteger(n)) ? nums : undefined;
  };
  const cur = parse(found);
  const req = parse(minimum);
  if (!cur || !req) return false;
  const len = Math.max(cur.length, req.length);
  for (let i = 0; i < len; i++) {
    const a = cur[i] ?? 0;
    const b = req[i] ?? 0;
    if (a !== b) return a > b;
  }
  return true;
}

/** Checks whether the `account` object from `initialize` reports an active sign-in. */
export function isClaudeLoggedIn(account: unknown): boolean {
  if (!account || typeof account !== "object") return false;
  const a = account as Record<string, unknown>;
  const nonEmpty = (v: unknown) => typeof v === "string" && v.trim().length > 0;
  const nonNone = (v: unknown) => nonEmpty(v) && (v as string).trim() !== "none";
  return nonEmpty(a.email) || nonEmpty(a.subscriptionType) || nonNone(a.tokenSource) || nonNone(a.apiKeySource);
}

/** Shortens/sanitizes a tool name so `mcp__tack__<short>` stays within Claude Code's 64-character ASCII limit. */
export function shortToolName(name: string): string {
  const limit = MAX_TOOL_NAME_LEN - TOOL_PREFIX.length;
  if (name.length > 0 && name.length <= limit && /^[a-zA-Z0-9_-]+$/.test(name)) return name;
  const hash = createHash("sha256").update(name).digest("hex").slice(0, 10);
  const sanitized = name.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, Math.max(0, limit - 11));
  return `${sanitized}_${hash}`;
}

/** Maps a wire tool name (e.g. `mcp__tack__read`) back to the offered Tack tool name. */
export function originalToolName(wireName: string, tools: readonly ToolDefinition[]): string | undefined {
  if (!wireName.startsWith(TOOL_PREFIX)) return undefined;
  const short = wireName.slice(TOOL_PREFIX.length);
  return tools.find((t) => shortToolName(t.name) === short)?.name;
}

/** Truncates `text` at a UTF-8 character boundary within `maxBytes`. */
export function truncateUtf8(text: string, maxBytes: number): string {
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) return text;
  let end = Math.max(0, maxBytes);
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) end--;
  return buf.subarray(0, end).toString("utf8");
}

/** Builds the `tools/list` entries for Tack's in-band SDK MCP server. */
export function mcpToolsList(tools: readonly ToolDefinition[]): Record<string, unknown>[] {
  return tools.map((t) => ({
    name: shortToolName(t.name),
    description: truncateUtf8(t.description, MAX_TOOL_DESCRIPTION_BYTES),
    inputSchema: t.input_schema,
    annotations: { readOnlyHint: t.name === "read" || t.name === "search" },
    _meta: { "anthropic/alwaysLoad": true, "anthropic/maxResultSizeChars": 500_000 },
  }));
}

/** CLI arguments for spawning `claude` in isolated headless `stream-json` mode. */
export function cliArgs(model?: string, effort?: string, includePartial = true): string[] {
  const args = [
    "--output-format", "stream-json",
    "--verbose",
    "--input-format", "stream-json",
    `--allowedTools=${TOOL_PREFIX}*`,
    "--tools=",
    "--setting-sources=",
    "--strict-mcp-config",
    "--permission-mode=dontAsk",
    "--no-session-persistence",
    "--disable-slash-commands",
    "--no-chrome",
    "--settings", JSON.stringify({ disableAllHooks: true }),
  ];
  if (includePartial) args.push("--include-partial-messages");
  const m = model?.trim();
  if (m && m !== "default") args.push(`--model=${m}`);
  const e = effort?.trim();
  if (e) args.push(`--effort=${e}`);
  return args;
}

/**
 * Isolated environment for `claude`: disables workspace CLAUDE.md files, auto-memory, auto-compaction,
 * tool search and fallbacks, and removes API-key / third-party variables so it never bills an API key.
 */
export function isolationEnv(base: NodeJS.ProcessEnv = process.env): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = {
    ...base,
    CLAUDE_CODE_DISABLE_CLAUDE_MDS: "1",
    CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
    DISABLE_AUTO_COMPACT: "1",
    CLAUDE_CODE_ENABLE_AWAY_SUMMARY: "0",
    ENABLE_TOOL_SEARCH: "false",
    CLAUDE_CODE_DISABLE_ADVISOR_TOOL: "1",
    CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK: "1",
    CLAUDE_CODE_DISABLE_REFUSAL_FALLBACK: "1",
    MAX_MCP_OUTPUT_TOKENS: "200000",
    CLAUDE_CODE_ENTRYPOINT: "tack",
    NO_COLOR: "1",
    CI: "true",
  };
  for (const key of [
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_AUTH_TOKEN",
    "ANTHROPIC_BASE_URL",
    "CLAUDE_CODE_USE_BEDROCK",
    "CLAUDE_CODE_USE_VERTEX",
    "CLAUDE_CODE_USE_FOUNDRY",
    "CLAUDE_CODE_SIMPLE",
    "CLAUDE_CODE_EFFORT_LEVEL",
    "MCP_TOOL_TIMEOUT",
    "CLAUDECODE",
  ]) {
    delete env[key];
  }
  return env;
}

/** Builds the `initialize` control request sent right after spawning `claude`. */
export function buildInitializeRequest(
  requestId: string,
  systemPrompt: string,
  tools: readonly ToolDefinition[],
): Record<string, unknown> {
  const offered = mcpToolsList(tools);
  const req: Record<string, unknown> = {
    subtype: "initialize",
    skills: [],
    systemPrompt: [systemPrompt],
  };
  if (offered.length) {
    req.sdkMcpServers = [MCP_SERVER_NAME];
    req.sdkMcpServerManifests = {
      [MCP_SERVER_NAME]: {
        initializeResult: {
          protocolVersion: "2025-11-25",
          capabilities: { tools: {} },
          serverInfo: { name: MCP_SERVER_NAME, version: "1.0.0" },
        },
        toolsListResult: { tools: offered },
      },
    };
  }
  return { request_id: requestId, type: "control_request", request: req };
}

/** Converts Tack messages into Claude content blocks, wrapping history in `<conversation-checkpoint>` when needed. */
export function messagesToClaudeBlocks(messages: readonly Message[], checkpoint: boolean): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  let textBuf: string[] = [];
  const flushText = () => {
    if (!textBuf.length) return;
    const joined = textBuf.join("\n");
    if (joined) out.push({ type: "text", text: joined });
    textBuf = [];
  };
  const pushPart = (p: ContentPart) => {
    if (p.type === "text") {
      if (p.text) textBuf.push(p.text);
    } else {
      flushText();
      out.push({ type: "image", source: { type: "base64", media_type: p.mediaType, data: p.base64 } });
    }
  };

  if (!checkpoint) {
    for (const m of messages) {
      for (const p of m.content) pushPart(p);
    }
    flushText();
    return out.length ? out : [{ type: "text", text: "" }];
  }

  textBuf.push("<conversation-checkpoint>");
  for (const m of messages) {
    textBuf.push(`<${m.role}>`);
    for (const r of m.toolResults ?? []) {
      textBuf.push(`<tool-result id="${r.tool_call_id}" name="${r.name}"${r.is_error ? ' error="true"' : ""}>\n${r.content}\n</tool-result>`);
    }
    for (const p of m.content) pushPart(p);
    for (const c of m.toolCalls ?? []) {
      textBuf.push(`<tool-call>\n${JSON.stringify({ id: c.id, name: c.name, input: c.arguments })}\n</tool-call>`);
    }
    textBuf.push(`</${m.role}>`);
  }
  textBuf.push("</conversation-checkpoint>");
  textBuf.push("Above is the conversation so far, including the tool calls already made and their results. Continue it from the last message, using your tools as needed.");
  flushText();
  return out;
}

/** Wraps content blocks in a Claude CLI `user` NDJSON message. */
export function encodeUserMessage(content: Record<string, unknown>[]): Record<string, unknown> {
  return {
    type: "user",
    message: { role: "user", content },
    parent_tool_use_id: null,
    client_composed: true,
  };
}

/** Converts a Tack tool result (and optional trailing user/image parts) into an MCP `tools/call` result envelope. */
export function toolResultToMcp(r: ToolResult, extra?: readonly ContentPart[]): Record<string, unknown> {
  const content: Record<string, unknown>[] = [
    { type: "text", text: r.content.trim() ? r.content : "(no output)" },
  ];
  for (const p of extra ?? []) {
    if (p.type === "text") {
      if (p.text.trim()) content.push({ type: "text", text: p.text });
    } else {
      content.push({ type: "image", mimeType: p.mediaType, data: p.base64 });
    }
  }
  return { content, isError: r.is_error };
}

function parseLine(line: string): Record<string, unknown> | undefined {
  const t = line.trim();
  if (!t.startsWith("{")) return undefined;
  try {
    const v = JSON.parse(t);
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

function parseInitializeResponse(msg: Record<string, unknown>): ClaudeProbeResult {
  const resp = msg.response as Record<string, unknown> | undefined;
  if (resp?.subtype === "error") {
    throw new Error(typeof resp.error === "string" ? resp.error : "Claude Code initialization failed");
  }
  const payload = resp?.response as Record<string, unknown> | undefined;
  if (!payload || typeof payload !== "object") {
    throw new Error("Claude Code initialize control_response missing payload");
  }
  const version = typeof payload.claude_code_version === "string" ? payload.claude_code_version : undefined;
  const account = payload.account && typeof payload.account === "object" ? (payload.account as Record<string, unknown>) : {};
  const models = Array.isArray(payload.models)
    ? payload.models.filter((m): m is ClaudeAdvertisedModel => !!m && typeof m === "object" && typeof (m as { value?: unknown }).value === "string")
    : [];
  return { version, account, models };
}

/**
 * Zero-token startup probe against the local `claude` CLI.
 * Returns `undefined` when no `claude` executable is installed.
 */
export async function probeClaudeCli(opts?: {
  executable?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
}): Promise<ClaudeProbeResult | undefined> {
  const executable = resolveClaudeExecutable(opts?.executable);
  if (!executable) return undefined;
  const probeDir = join(configDir(), CLAUDE_SUB, "probe");
  mkdirSync(probeDir, { recursive: true, mode: 0o700 });
  const proc = Bun.spawn([executable, ...cliArgs(undefined, undefined, false)], {
    cwd: probeDir,
    env: isolationEnv(),
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  const stderrLines: string[] = [];
  const timeoutMs = opts?.timeoutMs ?? INIT_TIMEOUT_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const onAbort = () => {
    try { proc.kill(); } catch { /* ignore */ }
  };
  opts?.signal?.addEventListener("abort", onAbort, { once: true });

  try {
    const req = JSON.stringify(buildInitializeRequest("probe-init", "", []));
    proc.stdin.write(req + "\n");
    proc.stdin.flush();

    void (async () => {
      const dec = new TextDecoder();
      let part = "";
      for await (const chunk of proc.stderr) {
        part += dec.decode(chunk, { stream: true });
        const lines = part.split("\n");
        part = lines.pop() ?? "";
        stderrLines.push(...lines.filter((l) => l.trim()));
        stderrLines.splice(0, Math.max(0, stderrLines.length - STDERR_LINES));
      }
      if (part.trim()) stderrLines.push(part.trim());
    })();

    const readProbe = (async (): Promise<ClaudeProbeResult> => {
      const dec = new TextDecoder();
      let part = "";
      for await (const chunk of proc.stdout) {
        part += dec.decode(chunk, { stream: true });
        const lines = part.split("\n");
        part = lines.pop() ?? "";
        for (const line of lines) {
          const v = parseLine(line);
          if (!v || v.type !== "control_response") continue;
          const r = v.response as Record<string, unknown> | undefined;
          if (r?.request_id === "probe-init") return parseInitializeResponse(v);
        }
      }
      const tail = parseLine(part);
      if (tail?.type === "control_response" && (tail.response as Record<string, unknown> | undefined)?.request_id === "probe-init") {
        return parseInitializeResponse(tail);
      }
      await proc.exited;
      const why = stderrLines.slice(-STDERR_LINES).join("\n");
      throw new Error(`Claude Code exited before answering initialize.${why ? `\n${why}` : ""}`);
    })();

    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`Claude Code probe timed out after ${Math.round(timeoutMs / 1000)}s`)), timeoutMs);
    });

    if (opts?.signal?.aborted) throw opts.signal.reason ?? new Error("Aborted");
    return await Promise.race([readProbe, timeout]);
  } finally {
    clearTimeout(timer);
    opts?.signal?.removeEventListener("abort", onAbort);
    try { proc.stdin.end(); } catch { /* ignore */ }
    try { proc.kill(); } catch { /* ignore */ }
    await proc.exited.catch(() => {});
  }
}

const digest = (value: unknown): string => createHash("sha256").update(JSON.stringify(value)).digest("hex");

type Event = { kind: "json"; value: Record<string, unknown> } | { kind: "exit"; code: number };

class EventQueue {
  private readonly items: Event[] = [];
  private wake: (() => void) | undefined;

  push(e: Event): void {
    this.items.push(e);
    this.wake?.();
  }

  async next(): Promise<Event> {
    while (!this.items.length) {
      await new Promise<void>((resolve) => {
        this.wake = resolve;
      });
      this.wake = undefined;
    }
    return this.items.shift()!;
  }
}

interface PendingMcpCall {
  controlRequestId: string;
  jsonrpcId: unknown;
  toolUseId?: string;
}

interface Live {
  proc: Subprocess<"pipe", "pipe", "pipe">;
  events: EventQueue;
  stderr: string[];
  tools: ToolDefinition[];
  setup: string;
  seen: string;
  seenCount: number;
  waitingToolIds: string[];
  completedMsgIds: Set<string>;
  pendingMcp: PendingMcpCall[];
  queuedResults: Array<{ id: string; result: Record<string, unknown> }>;
  resolveInit?: (v: Record<string, unknown>) => void;
  rejectInit?: (err: Error) => void;
  exited: boolean;
}

interface MsgUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

function updateMsgUsage(map: Map<string, MsgUsage>, msgId: string, raw: unknown): void {
  if (!raw || typeof raw !== "object") return;
  const u = raw as Record<string, unknown>;
  const cur = map.get(msgId) ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  const takeMax = (prev: number, key: string) => (typeof u[key] === "number" ? Math.max(prev, u[key] as number) : prev);
  cur.input = takeMax(cur.input, "input_tokens");
  cur.output = takeMax(cur.output, "output_tokens");
  cur.cacheRead = takeMax(cur.cacheRead, "cache_read_input_tokens");
  cur.cacheWrite = takeMax(cur.cacheWrite, "cache_creation_input_tokens");
  map.set(msgId, cur);
}

function aggregateUsage(map: Map<string, MsgUsage>): Usage {
  const total = emptyUsage();
  for (const u of map.values()) {
    total.inputTokens += u.input;
    total.outputTokens += u.output;
    total.cacheReadTokens += u.cacheRead;
    total.cacheWriteTokens += u.cacheWrite;
  }
  return total;
}

/** Converts CLI tool input (including `__unparsedToolInput`) into a plain `Record<string, unknown>` for Tack. */
function normalizeToolInput(input: unknown): Record<string, unknown> {
  if (input && typeof input === "object" && !Array.isArray(input)) {
    const obj = input as Record<string, unknown>;
    const keys = Object.keys(obj);
    if (keys.length === 1 && keys[0] === "__unparsedToolInput") {
      const wrapper = obj.__unparsedToolInput as Record<string, unknown> | undefined;
      const raw = typeof wrapper?.raw === "string" ? wrapper.raw : JSON.stringify(wrapper ?? "");
      return { _raw: raw, _parseError: "Tool input was not valid JSON" };
    }
    return obj;
  }
  if (typeof input === "string") {
    try {
      const parsed = JSON.parse(input);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
    } catch { /* fall through */ }
    return input.trim() ? { _raw: input, _parseError: "Tool input was not valid JSON" } : {};
  }
  return {};
}

function writeJsonLine(live: Live, payload: Record<string, unknown>): boolean {
  if (live.exited) return false;
  try {
    live.proc.stdin.write(JSON.stringify(payload) + "\n");
    live.proc.stdin.flush();
    return true;
  } catch {
    return false;
  }
}

function sendControlResponse(live: Live, requestId: string, body: Record<string, unknown>): boolean {
  return writeJsonLine(live, {
    type: "control_response",
    response: { subtype: "success", request_id: requestId, response: body },
  });
}

function mcpToolControlResponse(requestId: string, jsonrpcId: unknown, result: Record<string, unknown>): Record<string, unknown> {
  return {
    type: "control_response",
    response: {
      subtype: "success",
      request_id: requestId,
      response: { mcp_response: { jsonrpc: "2.0", id: jsonrpcId, result } },
    },
  };
}

function handleControlRequest(live: Live, msg: Record<string, unknown>): void {
  const requestId = typeof msg.request_id === "string" ? msg.request_id : undefined;
  const req = msg.request as Record<string, unknown> | undefined;
  if (!requestId || !req) return;
  const subtype = typeof req.subtype === "string" ? req.subtype : "";
  if (subtype === "hook_callback") {
    sendControlResponse(live, requestId, {});
    return;
  }
  if (subtype === "can_use_tool") {
    const wireName = typeof req.tool_name === "string" ? req.tool_name : "";
    if (originalToolName(wireName, live.tools)) {
      const updatedInput = req.input && typeof req.input === "object" ? req.input : {};
      sendControlResponse(live, requestId, { behavior: "allow", updatedInput });
    } else {
      sendControlResponse(live, requestId, { behavior: "deny", message: "Tool not available" });
    }
    return;
  }
  if (subtype === "mcp_message") {
    handleMcpMessage(live, requestId, req);
    return;
  }
  sendControlResponse(live, requestId, {});
}

function handleMcpMessage(live: Live, requestId: string, req: Record<string, unknown>): void {
  const rpc = req.message as Record<string, unknown> | undefined;
  if (!rpc) return;
  const method = typeof rpc.method === "string" ? rpc.method : "";
  const jsonrpcId = rpc.id ?? null;
  const replyRpc = (result: Record<string, unknown>) =>
    sendControlResponse(live, requestId, { mcp_response: { jsonrpc: "2.0", id: jsonrpcId, result } });

  switch (method) {
    case "initialize":
      replyRpc({
        protocolVersion: "2025-11-25",
        capabilities: { tools: {} },
        serverInfo: { name: MCP_SERVER_NAME, version: "1.0.0" },
      });
      return;
    case "notifications/initialized":
    case "ping":
      replyRpc({});
      return;
    case "tools/list":
      replyRpc({ tools: mcpToolsList(live.tools) });
      return;
    case "tools/call": {
      const params = rpc.params as Record<string, unknown> | undefined;
      const shortName = typeof params?.name === "string" ? params.name : "";
      const isOffered = live.tools.some((t) => shortToolName(t.name) === shortName);
      if (!isOffered) {
        writeJsonLine(live, mcpToolControlResponse(requestId, jsonrpcId, {
          content: [{ type: "text", text: `Unregistered tool: ${shortName}` }],
          isError: true,
        }));
        return;
      }
      const meta = params?._meta as Record<string, unknown> | undefined;
      const toolUseId = typeof meta?.["claudecode/toolUseId"] === "string" ? meta["claudecode/toolUseId"] : undefined;
      const idx = toolUseId
        ? live.queuedResults.findIndex((q) => q.id === toolUseId)
        : (live.queuedResults.length ? 0 : -1);
      if (idx >= 0) {
        const [item] = live.queuedResults.splice(idx, 1);
        writeJsonLine(live, mcpToolControlResponse(requestId, jsonrpcId, item!.result));
      } else {
        live.pendingMcp.push({ controlRequestId: requestId, jsonrpcId, toolUseId });
      }
      return;
    }
    default:
      replyRpc({});
  }
}

export interface ClaudeCliOptions {
  runId: string;
  /** The CLI executable. Default: `$TACK_CLAUDE_CLI`, then `claude` on PATH / standard locations. */
  executable?: string;
}

export class ClaudeCliProvider implements Provider {
  readonly name = CLAUDE_SUB;
  private live: Live | undefined;
  private readonly dir: string;

  constructor(readonly model: string, private readonly opts: ClaudeCliOptions) {
    this.dir = join(configDir(), CLAUDE_SUB, opts.runId);
    process.once("exit", this.close);
  }

  close = (): void => {
    process.off("exit", this.close);
    this.stop();
  };

  /** Ends the CLI process, if one is running. */
  stop(): void {
    const live = this.live;
    if (!live) return;
    this.live = undefined;
    live.rejectInit?.(new Error("The Claude Code CLI stopped before finishing initialization."));
    live.resolveInit = undefined;
    live.rejectInit = undefined;
    try { live.proc.stdin.end(); } catch { /* ignore */ }
    if (!live.exited) {
      try { live.proc.kill(); } catch { /* ignore */ }
    }
  }

  async call(systemPrompt: string, messages: Message[], tools: ToolDefinition[], effort?: string, stream?: StreamHandlers): Promise<ModelResponse> {
    const setup = digest({ systemPrompt, tools, effort });
    const live = this.live;
    if (live && !live.exited && live.setup === setup) {
      if (live.waitingToolIds.length > 0 && this.deliverToolResults(live, messages)) {
        return this.readTurn(live, messages, stream);
      }
      if (live.waitingToolIds.length === 0 && this.deliverUserMessages(live, messages)) {
        return this.readTurn(live, messages, stream);
      }
    }
    this.stop();
    const next = await this.spawnAndInit(systemPrompt, tools, setup, effort);
    const checkpoint = messages.length !== 1 || messages[0]!.role !== "user" || !!messages[0]!.toolResults?.length;
    if (!writeJsonLine(next, encodeUserMessage(messagesToClaudeBlocks(messages, checkpoint)))) {
      this.stop();
      throw new Error(`Failed to send prompt to the Claude Code CLI.\n${INSTALL_HINT}`);
    }
    return this.readTurn(next, messages, stream);
  }

  /** Hands Tack's tool results to the calls the CLI is waiting on when the history only grew by them. */
  private deliverToolResults(live: Live, messages: Message[]): boolean {
    if (messages.length < live.seenCount + 2 || digest(messages.slice(0, live.seenCount)) !== live.seen) return false;
    const asked = messages[live.seenCount]!;
    const answered = messages[live.seenCount + 1]!;
    const trailing = messages.slice(live.seenCount + 2);
    if (asked.role !== "assistant" || answered.role !== "user") return false;
    if (JSON.stringify((asked.toolCalls ?? []).map((c) => c.id)) !== JSON.stringify(live.waitingToolIds)) return false;
    if (!trailing.every((m) => m.role === "user" && !m.toolResults?.length)) return false;
    const results = new Map((answered.toolResults ?? []).map((r) => [r.tool_call_id, r]));
    if (!live.waitingToolIds.every((id) => results.has(id))) return false;

    const extraParts: ContentPart[] = [...answered.content, ...trailing.flatMap((m) => m.content)];
    for (let i = 0; i < live.waitingToolIds.length; i++) {
      const id = live.waitingToolIds[i]!;
      const r = results.get(id)!;
      const last = i === live.waitingToolIds.length - 1;
      const mcpResult = toolResultToMcp(r, last ? extraParts : undefined);
      let matchIdx = live.pendingMcp.findIndex((p) => p.toolUseId === id);
      if (matchIdx === -1) matchIdx = live.pendingMcp.findIndex((p) => p.toolUseId === undefined);
      if (matchIdx >= 0) {
        const [pending] = live.pendingMcp.splice(matchIdx, 1);
        if (!writeJsonLine(live, mcpToolControlResponse(pending!.controlRequestId, pending!.jsonrpcId, mcpResult))) {
          return false;
        }
      } else {
        live.queuedResults.push({ id, result: mcpResult });
      }
    }
    live.waitingToolIds = [];
    return true;
  }

  /** Sends new follow-up user chat messages to an open idle CLI process when history only grew by its answer and user messages. */
  private deliverUserMessages(live: Live, messages: Message[]): boolean {
    if (messages.length < live.seenCount + 2 || digest(messages.slice(0, live.seenCount)) !== live.seen) return false;
    const answer = messages[live.seenCount]!;
    const added = messages.slice(live.seenCount + 1);
    if (answer.role !== "assistant" || answer.toolCalls?.length) return false;
    if (!added.length || !added.every((m) => m.role === "user" && !m.toolResults?.length)) return false;
    return writeJsonLine(live, encodeUserMessage(messagesToClaudeBlocks(added, false)));
  }

  private async spawnAndInit(
    systemPrompt: string,
    tools: ToolDefinition[],
    setup: string,
    effort?: string,
  ): Promise<Live> {
    const executable = resolveClaudeExecutable(this.opts.executable);
    if (!executable) throw new Error(`The Claude Code CLI was not found. ${INSTALL_HINT}`);
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const proc = Bun.spawn([executable, ...cliArgs(this.model, effort, true)], {
      cwd: this.dir,
      env: isolationEnv(),
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });

    const live: Live = {
      proc,
      events: new EventQueue(),
      stderr: [],
      tools,
      setup,
      seen: "",
      seenCount: 0,
      waitingToolIds: [],
      completedMsgIds: new Set(),
      pendingMcp: [],
      queuedResults: [],
      exited: false,
    };
    this.live = live;

    let timer: ReturnType<typeof setTimeout> | undefined;
    const initPromise = new Promise<Record<string, unknown>>((resolve, reject) => {
      live.resolveInit = resolve;
      live.rejectInit = reject;
      timer = setTimeout(() => {
        reject(new Error(`Claude Code CLI did not respond to initialize within ${Math.round(INIT_TIMEOUT_MS / 1000)}s.`));
      }, INIT_TIMEOUT_MS);
    });

    void this.pump(live);

    if (!writeJsonLine(live, buildInitializeRequest("init-0", systemPrompt, tools))) {
      clearTimeout(timer);
      this.stop();
      throw new Error(`Failed to send initialize request to Claude Code CLI.\n${INSTALL_HINT}`);
    }

    let initMsg: Record<string, unknown>;
    try {
      initMsg = await initPromise;
    } catch (e) {
      clearTimeout(timer);
      this.stop();
      throw e;
    }
    clearTimeout(timer);
    live.resolveInit = undefined;
    live.rejectInit = undefined;

    const probe = parseInitializeResponse(initMsg);
    if (!probe.version || !versionAtLeast(probe.version, MINIMUM_VERSION)) {
      this.stop();
      throw new Error(`Claude Code ${probe.version ?? "unknown"} is too old; ${MINIMUM_VERSION} or later is required. Run \`claude update\`.`);
    }
    if (!isClaudeLoggedIn(probe.account)) {
      this.stop();
      throw new Error(`Claude Code is not signed in. ${INSTALL_HINT}`);
    }
    return live;
  }

  /** Reads stdout/stderr continuously so control requests and MCP messages are answered immediately. */
  private async pump(live: Live): Promise<void> {
    void (async () => {
      const dec = new TextDecoder();
      let partial = "";
      for await (const chunk of live.proc.stderr) {
        partial += dec.decode(chunk, { stream: true });
        const lines = partial.split("\n");
        partial = lines.pop() ?? "";
        live.stderr.push(...lines.filter((l) => l.trim()));
        live.stderr.splice(0, Math.max(0, live.stderr.length - STDERR_LINES));
      }
      if (partial.trim()) {
        live.stderr.push(partial.trim());
        live.stderr.splice(0, Math.max(0, live.stderr.length - STDERR_LINES));
      }
    })();

    const dec = new TextDecoder();
    let partial = "";
    const handleParsed = (v: Record<string, unknown>) => {
      if (v.type === "control_request") {
        handleControlRequest(live, v);
        return;
      }
      if (v.type === "control_response") {
        const resp = v.response as Record<string, unknown> | undefined;
        if (resp?.request_id === "init-0" && live.resolveInit) {
          const resolve = live.resolveInit;
          live.resolveInit = undefined;
          live.rejectInit = undefined;
          resolve(v);
        }
        return;
      }
      live.events.push({ kind: "json", value: v });
    };

    for await (const chunk of live.proc.stdout) {
      partial += dec.decode(chunk, { stream: true });
      const lines = partial.split("\n");
      partial = lines.pop() ?? "";
      for (const line of lines) {
        const v = parseLine(line);
        if (v) handleParsed(v);
      }
    }
    const tail = parseLine(partial);
    if (tail) handleParsed(tail);

    const code = await live.proc.exited;
    live.exited = true;
    if (live.rejectInit) {
      const reject = live.rejectInit;
      live.resolveInit = undefined;
      live.rejectInit = undefined;
      const why = live.stderr.slice(-STDERR_LINES).join("\n");
      reject(new Error(`The Claude Code CLI exited (code ${code}) before initializing.${why ? `\n${why}` : ""}\n${INSTALL_HINT}`));
    }
    live.events.push({ kind: "exit", code });
  }

  /** Consumes NDJSON events until Claude Code emits a tool batch (`message_stop`) or finishes the turn (`result`). */
  private async readTurn(live: Live, messages: Message[], stream?: StreamHandlers): Promise<ModelResponse> {
    let currentMsgId = "";
    let stopReason: string | undefined;
    let assistantError: string | undefined;
    let rejectedRateLimit: Record<string, unknown> | undefined;
    const streamedIds = new Set<string>();
    const blockKinds = new Map<number, "text" | "thinking" | "tool_use" | "ignored">();
    const textAccum = new Map<number, string>();
    const toolAccum = new Map<number, { id: string; name: string; raw: string }>();
    const toolOrder: ToolCall[] = [];
    const offeredToolIds = new Set<string>();
    const usageByMsg = new Map<string, MsgUsage>();

    const collectText = () =>
      [...textAccum.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([, t]) => t)
        .filter(Boolean)
        .join("\n");

    const collectTools = (): ToolCall[] => {
      const byId = new Map(toolOrder.map((c) => [c.id, c]));
      const out: ToolCall[] = [];
      const seen = new Set<string>();
      for (const [, t] of [...toolAccum.entries()].sort((a, b) => a[0] - b[0])) {
        seen.add(t.id);
        out.push(byId.get(t.id) ?? { id: t.id, name: t.name, arguments: normalizeToolInput(t.raw) });
      }
      for (const c of toolOrder) {
        if (!seen.has(c.id)) out.push(c);
      }
      return out;
    };

    for (;;) {
      const event = await live.events.next();
      if (event.kind === "exit") {
        this.stop();
        const why = live.stderr.slice(-STDERR_LINES).join("\n");
        throw new Error(`The Claude Code CLI exited (code ${event.code}) before answering.${why ? `\n${why}` : ""}\n${INSTALL_HINT}`);
      }

      const v = event.value;
      const msgType = typeof v.type === "string" ? v.type : "";
      const isRoot = v.parent_tool_use_id === null || v.parent_tool_use_id === undefined;

      if (msgType === "rate_limit_event") {
        const info = v.rate_limit_info as Record<string, unknown> | undefined;
        if (info?.status === "rejected") rejectedRateLimit = info;
        continue;
      }

      if (msgType === "stream_event" && isRoot) {
        const ev = v.event as Record<string, unknown> | undefined;
        if (!ev) continue;
        const kind = typeof ev.type === "string" ? ev.type : "";
        switch (kind) {
          case "message_start": {
            const msg = ev.message as Record<string, unknown> | undefined;
            currentMsgId = typeof msg?.id === "string" ? msg.id : "";
            if (currentMsgId) {
              streamedIds.add(currentMsgId);
              updateMsgUsage(usageByMsg, currentMsgId, msg?.usage);
            }
            blockKinds.clear();
            textAccum.clear();
            toolAccum.clear();
            toolOrder.length = 0;
            offeredToolIds.clear();
            stopReason = undefined;
            break;
          }
          case "content_block_start": {
            const index = typeof ev.index === "number" ? ev.index : 0;
            const b = ev.content_block as Record<string, unknown> | undefined;
            if (!b) break;
            const bType = typeof b.type === "string" ? b.type : "";
            if (bType === "text") {
              blockKinds.set(index, "text");
              const t = typeof b.text === "string" ? b.text : "";
              textAccum.set(index, t);
              if (t) {
                stream?.onText?.(t);
                stream?.onTokens?.(Math.ceil(t.length / 4));
              }
            } else if (bType === "thinking") {
              blockKinds.set(index, "thinking");
              const t = typeof b.thinking === "string" ? b.thinking : "";
              if (t) stream?.onTokens?.(Math.ceil(t.length / 4));
            } else if (bType === "tool_use") {
              const wireName = typeof b.name === "string" ? b.name : "";
              const id = typeof b.id === "string" ? b.id : "";
              const orig = originalToolName(wireName, live.tools);
              if (orig && id) {
                blockKinds.set(index, "tool_use");
                offeredToolIds.add(id);
                const raw = b.input && typeof b.input === "object" && Object.keys(b.input).length ? JSON.stringify(b.input) : "";
                toolAccum.set(index, { id, name: orig, raw });
              } else {
                blockKinds.set(index, "ignored");
              }
            }
            break;
          }
          case "content_block_delta": {
            const index = typeof ev.index === "number" ? ev.index : 0;
            const d = ev.delta as Record<string, unknown> | undefined;
            if (!d) break;
            const dType = typeof d.type === "string" ? d.type : "";
            if (dType === "text_delta" && typeof d.text === "string" && d.text) {
              textAccum.set(index, (textAccum.get(index) ?? "") + d.text);
              stream?.onText?.(d.text);
              stream?.onTokens?.(Math.ceil(d.text.length / 4));
            } else if (dType === "thinking_delta" && typeof d.thinking === "string" && d.thinking) {
              stream?.onTokens?.(Math.ceil(d.thinking.length / 4));
            } else if (dType === "input_json_delta" && blockKinds.get(index) === "tool_use" && typeof d.partial_json === "string") {
              const cur = toolAccum.get(index);
              if (cur) cur.raw += d.partial_json;
              if (d.partial_json) stream?.onTokens?.(Math.ceil(d.partial_json.length / 4));
            }
            break;
          }
          case "message_delta": {
            if (currentMsgId) updateMsgUsage(usageByMsg, currentMsgId, ev.usage);
            const d = ev.delta as Record<string, unknown> | undefined;
            if (typeof d?.stop_reason === "string") stopReason = d.stop_reason;
            break;
          }
          case "message_stop": {
            if (offeredToolIds.size > 0) {
              if (currentMsgId) live.completedMsgIds.add(currentMsgId);
              const toolCalls = collectTools();
              live.seen = digest(messages);
              live.seenCount = messages.length;
              live.waitingToolIds = toolCalls.map((c) => c.id);
              const raw = stopReason ?? "tool_use";
              return {
                text: collectText(),
                toolCalls,
                usage: aggregateUsage(usageByMsg),
                stopReason: raw === "max_tokens" ? "max_tokens" : "end",
                rawStopReason: raw,
              };
            }
            break;
          }
        }
        continue;
      }

      if (msgType === "assistant" && isRoot) {
        if (typeof v.error === "string") {
          assistantError = v.error;
          continue;
        }
        const inner = v.message as Record<string, unknown> | undefined;
        if (!inner) continue;
        const msgId = typeof inner.id === "string" ? inner.id : "";
        if (msgId && live.completedMsgIds.has(msgId)) continue;
        if (msgId) updateMsgUsage(usageByMsg, msgId, inner.usage);
        const alreadyStreamed = !!msgId && streamedIds.has(msgId);
        const content = Array.isArray(inner.content) ? inner.content : [];
        for (let idx = 0; idx < content.length; idx++) {
          const b = content[idx] as Record<string, unknown> | undefined;
          if (!b) continue;
          const bType = typeof b.type === "string" ? b.type : "";
          if (bType === "text" && !alreadyStreamed && typeof b.text === "string" && b.text) {
            textAccum.set(idx, b.text);
            stream?.onText?.(b.text);
            stream?.onTokens?.(Math.ceil(b.text.length / 4));
          } else if (bType === "thinking" && !alreadyStreamed && typeof b.thinking === "string" && b.thinking) {
            stream?.onTokens?.(Math.ceil(b.thinking.length / 4));
          } else if (bType === "tool_use") {
            const wireName = typeof b.name === "string" ? b.name : "";
            const id = typeof b.id === "string" ? b.id : "";
            const orig = originalToolName(wireName, live.tools);
            if (orig && id) {
              offeredToolIds.add(id);
              const args = normalizeToolInput(b.input);
              const existing = toolOrder.find((c) => c.id === id);
              if (existing) existing.arguments = args;
              else toolOrder.push({ id, name: orig, arguments: args });
            }
          }
        }
        continue;
      }

      if (msgType === "result") {
        const subtype = typeof v.subtype === "string" ? v.subtype : "success";
        const isError = v.is_error === true;
        const apiStatus = typeof v.api_error_status === "number" ? v.api_error_status : undefined;
        if (subtype !== "success" || isError || (apiStatus !== undefined && apiStatus >= 400)) {
          this.stop();
          const raw = typeof v.result === "string"
            ? v.result
            : Array.isArray(v.errors)
              ? v.errors.filter((x): x is string => typeof x === "string").join("\n")
              : "";
          const cleaned = raw.replaceAll("Please run /login", "Run `claude auth login` in a terminal").trim();
          if (apiStatus === 400 || apiStatus === 413 || apiStatus === 422) {
            throw new HttpError(apiStatus, cleaned || "Context limit exceeded", "Claude Code");
          }
          if (assistantError === "rate_limit" || (rejectedRateLimit && apiStatus === 429)) {
            const limitType = typeof rejectedRateLimit?.rateLimitType === "string"
              ? rejectedRateLimit.rateLimitType.replaceAll("_", " ")
              : "";
            throw new Error(cleaned || (limitType ? `Claude plan usage limit reached (${limitType}).` : "Claude plan usage limit reached."));
          }
          if (assistantError === "authentication_failed" || apiStatus === 401 || /claude auth login|not logged in/i.test(cleaned)) {
            throw new Error(cleaned || `Claude Code is not signed in. ${INSTALL_HINT}`);
          }
          throw new Error(cleaned || `Claude Code reported an error${apiStatus ? ` (HTTP ${apiStatus})` : ""}`);
        }

        if (v.num_turns === 1 && v.usage) {
          updateMsgUsage(usageByMsg, currentMsgId || "result", v.usage);
        }
        let text = collectText();
        if (!text && typeof v.result === "string" && v.result) {
          text = v.result;
          stream?.onText?.(text);
          stream?.onTokens?.(Math.ceil(text.length / 4));
        }
        if (currentMsgId) live.completedMsgIds.add(currentMsgId);
        live.seen = digest(messages);
        live.seenCount = messages.length;
        live.waitingToolIds = [];
        const raw = typeof v.stop_reason === "string" ? v.stop_reason : (stopReason ?? "end_turn");
        return {
          text,
          toolCalls: [],
          usage: aggregateUsage(usageByMsg),
          stopReason: raw === "max_tokens" ? "max_tokens" : raw === "refusal" ? "refusal" : "end",
          rawStopReason: raw,
        };
      }
    }
  }
}
