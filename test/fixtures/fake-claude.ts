/**
 * A stand-in for the Claude Code CLI in headless bidirectional stream-json mode.
 * Records launches, stdin messages, and permission checks to $FAKE_CLAUDE_LOG without
 * touching the network or ~/.claude.
 */
import { appendFileSync } from "node:fs";

const argv = process.argv.slice(2);
const logPath = process.env.FAKE_CLAUDE_LOG;
const record = (kind: string, extra: Record<string, unknown> = {}) => {
  if (!logPath) return;
  appendFileSync(logPath, JSON.stringify({ pid: process.pid, kind, ...extra }) + "\n");
};

const ENV_WATCH = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_BASE_URL",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_USE_FOUNDRY",
  "CLAUDECODE",
];

record("start", {
  argv,
  cwd: process.cwd(),
  leakedEnv: ENV_WATCH.filter((k) => process.env[k] !== undefined),
  isolationEnv: {
    CLAUDE_CODE_DISABLE_CLAUDE_MDS: process.env.CLAUDE_CODE_DISABLE_CLAUDE_MDS,
    CLAUDE_CODE_DISABLE_AUTO_MEMORY: process.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY,
    DISABLE_AUTO_COMPACT: process.env.DISABLE_AUTO_COMPACT,
    ENABLE_TOOL_SEARCH: process.env.ENABLE_TOOL_SEARCH,
    CLAUDE_CODE_ENTRYPOINT: process.env.CLAUDE_CODE_ENTRYPOINT,
  },
});

const emit = (obj: Record<string, unknown>) => {
  process.stdout.write(JSON.stringify(obj) + "\n");
};

const msgQueue: Record<string, unknown>[] = [];
let wakeMsg: (() => void) | undefined;
let eof = false;

void (async () => {
  const dec = new TextDecoder();
  let part = "";
  for await (const chunk of Bun.stdin.stream()) {
    part += dec.decode(chunk, { stream: true });
    const lines = part.split("\n");
    part = lines.pop() ?? "";
    for (const line of lines) {
      const t = line.trim();
      if (!t) continue;
      const obj = JSON.parse(t) as Record<string, unknown>;
      record("stdin", { msg: obj });
      msgQueue.push(obj);
      wakeMsg?.();
    }
  }
  if (part.trim()) {
    const obj = JSON.parse(part.trim()) as Record<string, unknown>;
    record("stdin", { msg: obj });
    msgQueue.push(obj);
  }
  eof = true;
  wakeMsg?.();
})();

async function nextMsg(): Promise<Record<string, unknown> | undefined> {
  while (!msgQueue.length && !eof) {
    await new Promise<void>((r) => { wakeMsg = r; });
    wakeMsg = undefined;
  }
  return msgQueue.shift();
}

function buildAccount() {
  const loggedIn = process.env.FAKE_CLAUDE_LOGGED_IN !== "0" && process.env.FAKE_CLAUDE_LOGGED_IN !== "false";
  if (!loggedIn) return { tokenSource: "none", apiKeySource: "none" };
  return { email: "person@example.com", subscriptionType: "Claude Max", apiProvider: "firstParty" };
}

function defaultModels() {
  if (process.env.FAKE_CLAUDE_MODELS) return JSON.parse(process.env.FAKE_CLAUDE_MODELS);
  const levels = ["low", "medium", "high", "xhigh", "max"];
  return [
    { value: "default", resolvedModel: "claude-opus-5-5", displayName: "Default (recommended)", supportsEffort: true, supportedEffortLevels: levels },
    { value: "opus", resolvedModel: "claude-opus-5-5", displayName: "Opus", supportsEffort: true, supportedEffortLevels: levels },
    { value: "claude-fable-5-2[1m]", resolvedModel: "claude-fable-5-2", displayName: "Fable", supportsEffort: true, supportedEffortLevels: levels },
    { value: "sonnet", resolvedModel: "claude-sonnet-5-5", displayName: "Sonnet", supportsEffort: true, supportedEffortLevels: levels },
    { value: "haiku", resolvedModel: "claude-haiku-5-5", displayName: "Haiku", supportsEffort: true, supportedEffortLevels: levels },
  ];
}

function sendTextTurn(msgId: string, model: string, text: string, numTurns: number, usage = { input_tokens: 100, output_tokens: 25 }) {
  emit({ type: "stream_event", parent_tool_use_id: null, event: { type: "message_start", message: { id: msgId, model, usage: { input_tokens: usage.input_tokens, output_tokens: 1 } } } });
  emit({ type: "stream_event", parent_tool_use_id: null, event: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } });
  const split = Math.min(5, text.length);
  emit({ type: "stream_event", parent_tool_use_id: null, event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: text.slice(0, split) } } });
  if (text.length > split) {
    emit({ type: "stream_event", parent_tool_use_id: null, event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: text.slice(split) } } });
  }
  emit({ type: "stream_event", parent_tool_use_id: null, event: { type: "content_block_stop", index: 0 } });
  emit({ type: "assistant", parent_tool_use_id: null, message: { id: msgId, model, role: "assistant", content: [{ type: "text", text }], usage } });
  emit({ type: "stream_event", parent_tool_use_id: null, event: { type: "message_delta", delta: { stop_reason: "end_turn" }, usage } });
  emit({ type: "stream_event", parent_tool_use_id: null, event: { type: "message_stop" } });
  emit({
    type: "result",
    subtype: "success",
    is_error: false,
    stop_reason: "end_turn",
    num_turns: numTurns,
    result: text,
    usage: numTurns === 1 ? usage : { input_tokens: 99999, output_tokens: 99999 },
  });
}

function extractToolText(mcpResult: Record<string, unknown>): string {
  const content = (mcpResult.content as Array<Record<string, unknown>>) ?? [];
  const texts = content.filter((c) => c.type === "text").map((c) => String(c.text ?? ""));
  const first = texts[0] ?? "";
  const line = first.split("\n").find((l) => l.includes("|"))?.split("|").pop()?.trim();
  const images = content.filter((c) => c.type === "image");
  const imgSuffix = images.length ? ` [imgs:${images.length}]` : "";
  return (line ?? first) + imgSuffix;
}

const modelFlag = argv.find((a) => a.startsWith("--model="))?.slice("--model=".length) ?? "claude-sonnet-5-5";
let offeredTools: string[] = [];
let turnCount = 0;

for (;;) {
  const msg = await nextMsg();
  if (!msg) break;
  if (msg.type === "control_request") {
    const reqId = String(msg.request_id ?? "");
    const req = (msg.request ?? {}) as Record<string, unknown>;
    if (req.subtype === "initialize") {
      const manifests = req.sdkMcpServerManifests as Record<string, any> | undefined;
      offeredTools = (manifests?.tack?.toolsListResult?.tools ?? []).map((t: { name: string }) => t.name);
      emit({
        type: "control_response",
        response: {
          subtype: "success",
          request_id: reqId,
          response: {
            claude_code_version: process.env.FAKE_CLAUDE_VERSION ?? "2.1.346",
            account: buildAccount(),
            models: defaultModels(),
          },
        },
      });
    } else if (req.subtype === "interrupt") {
      emit({ type: "control_response", response: { subtype: "success", request_id: reqId, response: {} } });
    }
    continue;
  }

  if (msg.type !== "user") continue;
  turnCount++;
  const blocks = ((msg.message as Record<string, unknown> | undefined)?.content ?? []) as Array<Record<string, unknown>>;
  const fullText = blocks.filter((b) => b.type === "text").map((b) => String(b.text ?? "")).join("\n");
  const images = blocks.filter((b) => b.type === "image");
  const lastUserMatch = [...fullText.matchAll(/<user>\n([\s\S]*?)\n<\/user>/g)].at(-1);
  const target = (lastUserMatch ? lastUserMatch[1]! : fullText).trim();

  if (target.includes("EXIT_FAIL")) {
    process.stderr.write("Please sign in: run claude auth login\n");
    process.exit(41);
  }
  if (target.includes("RATE_LIMIT")) {
    emit({ type: "rate_limit_event", rate_limit_info: { status: "rejected", rateLimitType: "five_hour" } });
    emit({ type: "assistant", parent_tool_use_id: null, error: "rate_limit", message: { id: `msg_${turnCount}`, model: modelFlag, content: [] } });
    emit({ type: "result", subtype: "success", is_error: true, api_error_status: 429, result: "You've hit your limit" });
    continue;
  }
  if (target.includes("OVERFLOW")) {
    emit({ type: "result", subtype: "success", is_error: true, api_error_status: 400, result: "prompt is too long" });
    continue;
  }
  if (target.includes("AUTH_FAIL")) {
    emit({ type: "assistant", parent_tool_use_id: null, error: "authentication_failed", message: { id: `msg_${turnCount}`, model: modelFlag, content: [] } });
    emit({ type: "result", subtype: "success", is_error: true, api_error_status: 401, result: "Please run /login" });
    continue;
  }
  if (target.includes("IMAGE_CHECK")) {
    const types = images.map((im) => (im.source as Record<string, unknown>)?.media_type).join(",");
    sendTextTurn(`msg_${turnCount}`, modelFlag, `images: ${images.length} (${types})`, 1);
    continue;
  }

  if (target === "UNOFFERED") {
    const permId = `perm_${turnCount}`;
    emit({ type: "control_request", request_id: permId, request: { subtype: "can_use_tool", tool_name: "Bash", input: { command: "echo nope" } } });
    let behavior = "unknown";
    for (;;) {
      const r = await nextMsg();
      if (!r) process.exit(0);
      if (r.type === "control_response" && (r.response as Record<string, unknown>)?.request_id === permId) {
        behavior = String(((r.response as Record<string, any>).response ?? {}).behavior ?? "");
        record("can_use_tool", { tool: "Bash", behavior });
        break;
      }
    }
    const msgU = `msg_unoffered_${turnCount}`;
    emit({ type: "stream_event", parent_tool_use_id: null, event: { type: "message_start", message: { id: msgU, model: modelFlag, usage: { input_tokens: 10, output_tokens: 1 } } } });
    emit({ type: "stream_event", parent_tool_use_id: null, event: { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "tu_bad", name: "Bash", input: {} } } });
    emit({ type: "stream_event", parent_tool_use_id: null, event: { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"command":"echo nope"}' } } });
    emit({ type: "stream_event", parent_tool_use_id: null, event: { type: "content_block_stop", index: 0 } });
    emit({ type: "assistant", parent_tool_use_id: null, message: { id: msgU, model: modelFlag, role: "assistant", content: [{ type: "tool_use", id: "tu_bad", name: "Bash", input: { command: "echo nope" } }] } });
    emit({ type: "stream_event", parent_tool_use_id: null, event: { type: "message_delta", delta: { stop_reason: "tool_use" } } });
    emit({ type: "stream_event", parent_tool_use_id: null, event: { type: "message_stop" } });
    sendTextTurn(`msg_${turnCount}_safe`, modelFlag, `safe-reply (Bash=${behavior})`, 2);
    continue;
  }

  const lines = target.split("\n").map((l) => l.trim()).filter(Boolean);
  const cmdLine = lines.find((l) => /^(READ|STALE_ASSISTANT|MIXED_ASSISTANT|TWICE|CONCURRENT):/.test(l)) ?? lines.at(-1) ?? "";

  if (cmdLine.startsWith("MIXED_ASSISTANT:")) {
    const paths = cmdLine.slice(cmdLine.indexOf(":") + 1).split(",").map((s) => s.trim());
    const msg1 = `msg_${turnCount}_mixed`;
    emit({ type: "stream_event", parent_tool_use_id: null, event: { type: "message_start", message: { id: msg1, model: modelFlag, usage: { input_tokens: 200, output_tokens: 10 } } } });
    for (const [i, p] of paths.entries()) {
      emit({ type: "stream_event", parent_tool_use_id: null, event: { type: "content_block_start", index: i, content_block: { type: "tool_use", id: `tu_${i + 1}`, name: "mcp__tack__read", input: {} } } });
      emit({ type: "stream_event", parent_tool_use_id: null, event: { type: "content_block_delta", index: i, delta: { type: "input_json_delta", partial_json: JSON.stringify({ path: p }) } } });
      emit({ type: "stream_event", parent_tool_use_id: null, event: { type: "content_block_stop", index: i } });
    }
    // Emit assistant event for only the first tool before message_stop, and the rest after message_stop.
    emit({ type: "assistant", parent_tool_use_id: null, message: { id: msg1, model: modelFlag, role: "assistant", content: [{ type: "tool_use", id: "tu_1", name: "mcp__tack__read", input: { path: paths[0] } }] } });
    emit({ type: "stream_event", parent_tool_use_id: null, event: { type: "message_delta", delta: { stop_reason: "tool_use" } } });
    emit({ type: "stream_event", parent_tool_use_id: null, event: { type: "message_stop" } });
    for (let i = 1; i < paths.length; i++) {
      emit({ type: "assistant", parent_tool_use_id: null, message: { id: msg1, model: modelFlag, role: "assistant", content: [{ type: "tool_use", id: `tu_${i + 1}`, name: "mcp__tack__read", input: { path: paths[i] } }] } });
    }
    const list: string[] = [];
    for (const [i, p] of paths.entries()) {
      const rid = `mcp_m_${i + 1}`;
      emit({
        type: "control_request",
        request_id: rid,
        request: {
          subtype: "mcp_message",
          server_name: "tack",
          message: { jsonrpc: "2.0", id: i + 1, method: "tools/call", params: { name: "read", arguments: { path: p }, _meta: { "claudecode/toolUseId": `tu_${i + 1}` } } },
        },
      });
      for (;;) {
        const r = await nextMsg();
        if (!r) process.exit(0);
        if (r.type === "control_response" && (r.response as Record<string, unknown>)?.request_id === rid) {
          const res = (r.response as Record<string, any>).response.mcp_response.result;
          list.push(extractToolText(res));
          break;
        }
      }
    }
    sendTextTurn(`msg_${turnCount}_final`, modelFlag, `got: ${list.join(" + ")}`, 2);
    continue;
  }

  if (cmdLine.startsWith("READ:") || cmdLine.startsWith("STALE_ASSISTANT:")) {
    const stale = cmdLine.startsWith("STALE_ASSISTANT:");
    const path = cmdLine.slice(cmdLine.indexOf(":") + 1).trim();
    const msg1 = `msg_${turnCount}_tools`;
    const usage1 = { input_tokens: 400, cache_read_input_tokens: 800, cache_creation_input_tokens: 50, output_tokens: 20 };
    emit({ type: "stream_event", parent_tool_use_id: null, event: { type: "message_start", message: { id: msg1, model: modelFlag, usage: usage1 } } });
    emit({ type: "stream_event", parent_tool_use_id: null, event: { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "tu_1", name: "mcp__tack__read", input: {} } } });
    emit({ type: "stream_event", parent_tool_use_id: null, event: { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify({ path }) } } });
    emit({ type: "stream_event", parent_tool_use_id: null, event: { type: "content_block_stop", index: 0 } });
    const assistantMsg = { type: "assistant", parent_tool_use_id: null, message: { id: msg1, model: modelFlag, role: "assistant", content: [{ type: "tool_use", id: "tu_1", name: "mcp__tack__read", input: { path } }], usage: usage1 } };
    if (!stale) emit(assistantMsg);
    emit({ type: "stream_event", parent_tool_use_id: null, event: { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: usage1 } });
    emit({ type: "stream_event", parent_tool_use_id: null, event: { type: "message_stop" } });
    if (stale) emit(assistantMsg);

    const creqId = `mcp_${turnCount}_1`;
    emit({
      type: "control_request",
      request_id: creqId,
      request: {
        subtype: "mcp_message",
        server_name: "tack",
        message: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "read", arguments: { path }, _meta: { "claudecode/toolUseId": "tu_1" } } },
      },
    });
    let toolOut = "";
    for (;;) {
      const r = await nextMsg();
      if (!r) process.exit(0);
      if (r.type === "control_response" && (r.response as Record<string, unknown>)?.request_id === creqId) {
        const res = (r.response as Record<string, any>).response.mcp_response.result;
        toolOut = extractToolText(res);
        break;
      }
    }
    sendTextTurn(`msg_${turnCount}_final`, modelFlag, `got: ${toolOut}`, 2, { input_tokens: 500, output_tokens: 30 });
    continue;
  }

  if (cmdLine.startsWith("TWICE:") || cmdLine.startsWith("CONCURRENT:")) {
    const concurrent = cmdLine.startsWith("CONCURRENT:");
    const paths = cmdLine.slice(cmdLine.indexOf(":") + 1).split(",").map((s) => s.trim());
    const msg1 = `msg_${turnCount}_batch`;
    emit({ type: "stream_event", parent_tool_use_id: null, event: { type: "message_start", message: { id: msg1, model: modelFlag, usage: { input_tokens: 200, output_tokens: 10 } } } });
    const toolBlocks = paths.map((p, i) => ({ type: "tool_use", id: `tu_${i + 1}`, name: "mcp__tack__read", input: { path: p } }));
    for (const [i, p] of paths.entries()) {
      emit({ type: "stream_event", parent_tool_use_id: null, event: { type: "content_block_start", index: i, content_block: { type: "tool_use", id: `tu_${i + 1}`, name: "mcp__tack__read", input: {} } } });
      emit({ type: "stream_event", parent_tool_use_id: null, event: { type: "content_block_delta", index: i, delta: { type: "input_json_delta", partial_json: JSON.stringify({ path: p }) } } });
      emit({ type: "stream_event", parent_tool_use_id: null, event: { type: "content_block_stop", index: i } });
    }
    emit({ type: "assistant", parent_tool_use_id: null, message: { id: msg1, model: modelFlag, role: "assistant", content: toolBlocks } });
    emit({ type: "stream_event", parent_tool_use_id: null, event: { type: "message_delta", delta: { stop_reason: "tool_use" } } });
    emit({ type: "stream_event", parent_tool_use_id: null, event: { type: "message_stop" } });

    const outputs = new Map<string, string>();
    if (concurrent) {
      for (const [i, p] of paths.entries()) {
        emit({
          type: "control_request",
          request_id: `mcp_c_${i + 1}`,
          request: {
            subtype: "mcp_message",
            server_name: "tack",
            message: { jsonrpc: "2.0", id: i + 1, method: "tools/call", params: { name: "read", arguments: { path: p }, _meta: { "claudecode/toolUseId": `tu_${i + 1}` } } },
          },
        });
      }
      while (outputs.size < paths.length) {
        const r = await nextMsg();
        if (!r) process.exit(0);
        const rid = String((r.response as Record<string, unknown> | undefined)?.request_id ?? "");
        if (r.type === "control_response" && rid.startsWith("mcp_c_")) {
          const res = (r.response as Record<string, any>).response.mcp_response.result;
          outputs.set(rid, extractToolText(res));
        }
      }
      const joined = paths.map((_, i) => outputs.get(`mcp_c_${i + 1}`)).join(" + ");
      sendTextTurn(`msg_${turnCount}_final`, modelFlag, `got: ${joined}`, 2);
    } else {
      const list: string[] = [];
      for (const [i, p] of paths.entries()) {
        const rid = `mcp_s_${i + 1}`;
        emit({
          type: "control_request",
          request_id: rid,
          request: {
            subtype: "mcp_message",
            server_name: "tack",
            message: { jsonrpc: "2.0", id: i + 1, method: "tools/call", params: { name: "read", arguments: { path: p }, _meta: { "claudecode/toolUseId": `tu_${i + 1}` } } },
          },
        });
        for (;;) {
          const r = await nextMsg();
          if (!r) process.exit(0);
          if (r.type === "control_response" && (r.response as Record<string, unknown>)?.request_id === rid) {
            const res = (r.response as Record<string, any>).response.mcp_response.result;
            list.push(extractToolText(res));
            break;
          }
        }
      }
      sendTextTurn(`msg_${turnCount}_final`, modelFlag, `got: ${list.join(" + ")}`, 2);
    }
    continue;
  }

  sendTextTurn(`msg_${turnCount}`, modelFlag, `echo: ${cmdLine} (tools: ${offeredTools.join(",")})`, 1);
}
