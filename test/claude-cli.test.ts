import { afterEach, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isOverflow } from "../src/context-window.ts";
import { AccountModels, parseClaudeModels } from "../src/providers/account-models.ts";
import {
  buildInitializeRequest,
  CLAUDE_CLI_ENV,
  ClaudeCliProvider,
  cliArgs,
  isClaudeLoggedIn,
  isolationEnv,
  originalToolName,
  probeClaudeCli,
  resolveClaudeExecutable,
  shortToolName,
  TOOL_PREFIX,
  versionAtLeast,
} from "../src/providers/claude-cli.ts";
import type { Message, ToolDefinition } from "../src/types.ts";
import { outcomeOf, PNG_1X1, readLog, ROOT, runCli, tmpWorkspace } from "./helpers.ts";
import { hasSandbox } from "./host.ts";

const FAKE = join(ROOT, "test", "fixtures", "fake-claude");
const READ_TOOL: ToolDefinition = {
  name: "read",
  description: "Read a file.",
  input_schema: { type: "object", properties: { path: { type: "string" } } },
};
const user = (text: string): Message => ({ role: "user", content: [{ type: "text", text }] });

const envBackup = new Map<string, string | undefined>();
function setEnv(k: string, v: string | undefined) {
  if (!envBackup.has(k)) envBackup.set(k, process.env[k]);
  if (v === undefined) delete process.env[k];
  else process.env[k] = v;
}

afterEach(() => {
  for (const [k, v] of envBackup) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  envBackup.clear();
});

function setup(model = "default") {
  const log = join(tmpWorkspace("claude-log-"), "events.jsonl");
  writeFileSync(log, "");
  setEnv("FAKE_CLAUDE_LOG", log);
  const provider = new ClaudeCliProvider(model, { runId: `t${Math.random().toString(36).slice(2)}`, executable: FAKE });
  const events = () => readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, any>);
  const starts = () => events().filter((e) => e.kind === "start");
  const stdinMessages = () => events().filter((e) => e.kind === "stdin").map((e) => e.msg as Record<string, any>);
  const permissions = () => events().filter((e) => e.kind === "can_use_tool");
  return { provider, starts, stdinMessages, permissions };
}

test("cliArgs and isolationEnv lock down Claude Code and strip API/cloud credentials", () => {
  const args = cliArgs("sonnet", "high", true);
  expect(args).toContain("--tools=");
  expect(args).toContain("--setting-sources=");
  expect(args).toContain("--strict-mcp-config");
  expect(args).toContain("--permission-mode=dontAsk");
  expect(args).toContain("--no-session-persistence");
  expect(args).toContain("--disable-slash-commands");
  expect(args).toContain("--no-chrome");
  expect(args).toContain(`--allowedTools=${TOOL_PREFIX}*`);
  expect(args).toContain("--include-partial-messages");
  expect(args).toContain("--model=sonnet");
  expect(args).toContain("--effort=high");

  expect(cliArgs("default", undefined, false).some((a) => a.startsWith("--model="))).toBe(false);
  expect(cliArgs("default", undefined, false)).not.toContain("--include-partial-messages");

  const env = isolationEnv({
    PATH: "/usr/bin",
    ANTHROPIC_API_KEY: "sk-ant-nope",
    ANTHROPIC_AUTH_TOKEN: "tok-nope",
    ANTHROPIC_BASE_URL: "https://evil.invalid",
    CLAUDE_CODE_USE_BEDROCK: "1",
    CLAUDE_CODE_USE_VERTEX: "1",
    CLAUDE_CODE_USE_FOUNDRY: "1",
    CLAUDECODE: "1",
  });
  for (const k of [
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_AUTH_TOKEN",
    "ANTHROPIC_BASE_URL",
    "CLAUDE_CODE_USE_BEDROCK",
    "CLAUDE_CODE_USE_VERTEX",
    "CLAUDE_CODE_USE_FOUNDRY",
    "CLAUDECODE",
  ]) {
    expect(env[k]).toBeUndefined();
  }
  expect(env.CLAUDE_CODE_DISABLE_CLAUDE_MDS).toBe("1");
  expect(env.DISABLE_AUTO_COMPACT).toBe("1");
  expect(env.ENABLE_TOOL_SEARCH).toBe("false");
  expect(env.CLAUDE_CODE_ENTRYPOINT).toBe("tack");
});

test("shortToolName, originalToolName, versionAtLeast, isClaudeLoggedIn, buildInitializeRequest and parseClaudeModels", () => {
  expect(shortToolName("read")).toBe("read");
  const longName = "a_very_long_tool_name_that_exceeds_the_sixty_four_character_limit_in_claude_code";
  const short = shortToolName(longName);
  expect(TOOL_PREFIX.length + short.length).toBeLessThanOrEqual(64);
  expect(short).not.toBe(longName);
  const longTool: ToolDefinition = { name: longName as any, description: "d", input_schema: { type: "object" } };
  expect(originalToolName(`${TOOL_PREFIX}${short}`, [longTool])).toBe(longName);
  expect(originalToolName("Bash", [READ_TOOL])).toBeUndefined();

  expect(versionAtLeast("2.1.248", "2.1.248")).toBe(true);
  expect(versionAtLeast("2.1.346", "2.1.248")).toBe(true);
  expect(versionAtLeast("2.2.0-beta.1", "2.1.248")).toBe(true);
  expect(versionAtLeast("2.1.247", "2.1.248")).toBe(false);
  expect(versionAtLeast("bad", "2.1.248")).toBe(false);

  expect(isClaudeLoggedIn({})).toBe(false);
  expect(isClaudeLoggedIn({ tokenSource: "none", apiKeySource: "none" })).toBe(false);
  expect(isClaudeLoggedIn({ subscriptionType: "Claude Max" })).toBe(true);
  expect(isClaudeLoggedIn({ email: "a@b.com" })).toBe(true);

  const withTools = buildInitializeRequest("i1", "SYS", [READ_TOOL]) as any;
  expect(withTools.request.sdkMcpServers).toEqual(["tack"]);
  expect(withTools.request.sdkMcpServerManifests.tack.toolsListResult.tools.map((t: any) => t.name)).toEqual(["read"]);
  const noTools = buildInitializeRequest("i2", "SYS", []) as any;
  expect(noTools.request.sdkMcpServers).toBeUndefined();

  const models = parseClaudeModels([
    { value: "default", resolvedModel: "claude-opus-5-5", displayName: "Default", supportsEffort: true, supportedEffortLevels: ["low", "max"] },
    { value: "claude-fable-5-2[1m]", resolvedModel: "claude-fable-5-2", displayName: "Fable", supportsEffort: true, supportedEffortLevels: ["low", "high", "xhigh", "max"] },
  ]);
  expect(models).toEqual([
    { model: "default", label: "Default", levels: ["low", "max"], contextWindow: 200_000 },
    { model: "claude-fable-5-2[1m]", label: "Fable", levels: ["low", "high", "xhigh", "max"], contextWindow: 1_000_000 },
  ]);
});

test("single tool call continues the same CLI process, strips API keys, and streams text and cache usage", async () => {
  const { provider, starts } = setup("sonnet");
  setEnv("ANTHROPIC_API_KEY", "should-not-reach-cli");
  setEnv("CLAUDECODE", "1");
  const streamed: string[] = [];
  let tokenDeltas = 0;
  try {
    const first = [user("READ:notes.txt")];
    const asked = await provider.call("SYSTEM PROMPT", first, [READ_TOOL], "high");
    expect(asked.toolCalls).toEqual([{ id: "tu_1", name: "read", arguments: { path: "notes.txt" } }]);
    expect(asked.usage).toEqual({ inputTokens: 400, cacheReadTokens: 800, cacheWriteTokens: 50, outputTokens: 20 });
    const next: Message[] = [
      ...first,
      { role: "assistant", content: [], toolCalls: asked.toolCalls },
      {
        role: "user",
        content: [{ type: "text", text: "[meter]\nturn 1/100" }],
        toolResults: [{ tool_call_id: "tu_1", name: "read", content: "1| hello from claude-sub", is_error: false }],
      },
    ];
    const done = await provider.call("SYSTEM PROMPT", next, [READ_TOOL], "high", {
      onText: (d) => streamed.push(d),
      onTokens: (n) => { tokenDeltas += n; },
    });
    expect(done.text).toBe("got: hello from claude-sub");
    expect(streamed.join("")).toBe("got: hello from claude-sub");
    expect(tokenDeltas).toBeGreaterThan(0);
    expect(done.toolCalls).toEqual([]);
    // Must not double-count multi-turn cumulative result.usage (99999).
    expect(done.usage).toEqual({ inputTokens: 500, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 30 });
    const s = starts();
    expect(s).toHaveLength(1);
    expect(s[0]!.leakedEnv).toEqual([]);
    expect(s[0]!.cwd).toContain(join("claude-sub", ""));
    expect(s[0]!.argv).toContain("--model=sonnet");
    expect(s[0]!.argv).toContain("--effort=high");
  } finally {
    provider.stop();
  }
});

test("parallel tool calls work for both sequential (TWICE) and concurrent (CONCURRENT) MCP delivery", async () => {
  for (const prefix of ["TWICE", "CONCURRENT"]) {
    const { provider, starts } = setup();
    try {
      const first = [user(`${prefix}:a.txt,b.txt`)];
      const asked = await provider.call("S", first, [READ_TOOL]);
      expect(asked.toolCalls.map((c) => c.arguments.path)).toEqual(["a.txt", "b.txt"]);
      const next: Message[] = [
        ...first,
        { role: "assistant", content: [], toolCalls: asked.toolCalls },
        {
          role: "user",
          content: [],
          toolResults: [
            { tool_call_id: asked.toolCalls[0]!.id, name: "read", content: "1| alpha", is_error: false },
            { tool_call_id: asked.toolCalls[1]!.id, name: "read", content: "1| beta", is_error: false },
          ],
        },
      ];
      const done = await provider.call("S", next, [READ_TOOL]);
      expect(done.text).toBe("got: alpha + beta");
      expect(starts()).toHaveLength(1);
    } finally {
      provider.stop();
    }
  }
});

test("stale assistant event arriving after message_stop is deduplicated cleanly", async () => {
  const { provider, starts } = setup();
  try {
    const first = [user("STALE_ASSISTANT:stale.txt")];
    const asked = await provider.call("S", first, [READ_TOOL]);
    expect(asked.toolCalls).toHaveLength(1);
    const next: Message[] = [
      ...first,
      { role: "assistant", content: [], toolCalls: asked.toolCalls },
      {
        role: "user",
        content: [],
        toolResults: [{ tool_call_id: asked.toolCalls[0]!.id, name: "read", content: "1| fresh", is_error: false }],
      },
    ];
    const done = await provider.call("S", next, [READ_TOOL]);
    expect(done.text).toBe("got: fresh");
    expect(done.toolCalls).toEqual([]);
    expect(starts()).toHaveLength(1);
  } finally {
    provider.stop();
  }
});

test("mixed assistant events split across message_stop preserve all streamed tool calls", async () => {
  const { provider, starts } = setup();
  try {
    const first = [user("MIXED_ASSISTANT:a.txt,b.txt")];
    const asked = await provider.call("S", first, [READ_TOOL]);
    expect(asked.toolCalls.map((c) => c.arguments.path)).toEqual(["a.txt", "b.txt"]);
    const next: Message[] = [
      ...first,
      { role: "assistant", content: [], toolCalls: asked.toolCalls },
      {
        role: "user",
        content: [],
        toolResults: [
          { tool_call_id: asked.toolCalls[0]!.id, name: "read", content: "1| first", is_error: false },
          { tool_call_id: asked.toolCalls[1]!.id, name: "read", content: "1| second", is_error: false },
        ],
      },
    ];
    const done = await provider.call("S", next, [READ_TOOL]);
    expect(done.text).toBe("got: first + second");
    expect(done.toolCalls).toEqual([]);
    expect(starts()).toHaveLength(1);
  } finally {
    provider.stop();
  }
});

test("unoffered tools are ignored and can_use_tool denies non-Tack tools", async () => {
  const { provider, permissions } = setup();
  try {
    const res = await provider.call("S", [user("UNOFFERED")], [READ_TOOL]);
    expect(res.text).toBe("safe-reply (Bash=deny)");
    expect(res.toolCalls).toEqual([]);
    expect(permissions()).toEqual([{ pid: expect.any(Number), kind: "can_use_tool", tool: "Bash", behavior: "deny" }]);
  } finally {
    provider.stop();
  }
});

test("follow-up chat messages reuse the live process; rewritten history starts fresh from a checkpoint", async () => {
  const { provider, starts, stdinMessages } = setup();
  try {
    const first = [user("hi")];
    const a = await provider.call("S", first, [READ_TOOL]);
    expect(a.text).toBe("echo: hi (tools: read)");
    const chat: Message[] = [...first, { role: "assistant", content: [{ type: "text", text: a.text }] }, user("and again")];
    const b = await provider.call("S", chat, [READ_TOOL]);
    expect(b.text).toBe("echo: and again (tools: read)");
    expect(starts()).toHaveLength(1);

    const rewritten = [user("hi (cut)"), ...chat.slice(1)];
    await provider.call("S", rewritten, [READ_TOOL]);
    expect(starts()).toHaveLength(2);
    const secondPid = starts()[1]!.pid;
    const secondStdin = stdinMessages().filter((m) => m.type === "user");
    const lastPrompt = JSON.stringify(secondStdin.at(-1));
    expect(secondPid).not.toBe(starts()[0]!.pid);
    expect(lastPrompt).toContain("<conversation-checkpoint>");
    expect(lastPrompt).toContain("hi (cut)");
  } finally {
    provider.stop();
  }
});

test("images in user messages and tool results are forwarded natively", async () => {
  const { provider } = setup();
  try {
    const imgMsg: Message = {
      role: "user",
      content: [
        { type: "text", text: "IMAGE_CHECK" },
        { type: "image", mediaType: "image/png", base64: PNG_1X1.toString("base64"), path: "dot.png" },
      ],
    };
    const r = await provider.call("S", [imgMsg], [READ_TOOL]);
    expect(r.text).toBe("images: 1 (image/png)");

    const first = [user("READ:pic.png")];
    const asked = await provider.call("S", first, [READ_TOOL]);
    const next: Message[] = [
      ...first,
      { role: "assistant", content: [], toolCalls: asked.toolCalls },
      {
        role: "user",
        content: [{ type: "image", mediaType: "image/png", base64: PNG_1X1.toString("base64"), path: "pic.png" }],
        toolResults: [{ tool_call_id: asked.toolCalls[0]!.id, name: "read", content: "1| image loaded", is_error: false }],
      },
    ];
    const done = await provider.call("S", next, [READ_TOOL]);
    expect(done.text).toBe("got: image loaded [imgs:1]");
  } finally {
    provider.stop();
  }
});

test("error paths report missing CLI, not logged in, outdated version, exit, rate limit, and context overflow", async () => {
  expect(resolveClaudeExecutable("")).toBeUndefined();
  const missing = new ClaudeCliProvider("default", { runId: "x", executable: "" });
  await expect(missing.call("S", [user("hi")], [READ_TOOL])).rejects.toThrow(/not found[\s\S]*claude auth login/);

  const loggedOut = setup();
  setEnv("FAKE_CLAUDE_LOGGED_IN", "0");
  await expect(loggedOut.provider.call("S", [user("hi")], [READ_TOOL])).rejects.toThrow(/not signed in[\s\S]*claude auth login/);

  setEnv("FAKE_CLAUDE_LOGGED_IN", undefined);
  setEnv("FAKE_CLAUDE_VERSION", "2.1.100");
  const outdated = setup();
  await expect(outdated.provider.call("S", [user("hi")], [READ_TOOL])).rejects.toThrow(/too old; 2\.1\.248/);

  setEnv("FAKE_CLAUDE_VERSION", undefined);
  const exitFail = setup();
  await expect(exitFail.provider.call("S", [user("EXIT_FAIL")], [READ_TOOL])).rejects.toThrow(/exited \(code 41\)[\s\S]*claude auth login/);

  const rateLimit = setup();
  await expect(rateLimit.provider.call("S", [user("RATE_LIMIT")], [READ_TOOL])).rejects.toThrow(/You've hit your limit/);

  const overflow = setup();
  let caught: unknown;
  try {
    await overflow.provider.call("S", [user("OVERFLOW")], [READ_TOOL]);
  } catch (e) {
    caught = e;
  }
  expect(isOverflow(caught)).toBe(true);
});

test("zero-token probeClaudeCli and AccountModels.list discover live Claude Code models and 1M windows", async () => {
  setEnv(CLAUDE_CLI_ENV, FAKE);
  const log = join(tmpWorkspace("claude-probe-"), "events.jsonl");
  writeFileSync(log, "");
  setEnv("FAKE_CLAUDE_LOG", log);

  const probe = await probeClaudeCli();
  expect(probe?.version).toBe("2.1.346");
  expect(isClaudeLoggedIn(probe?.account)).toBe(true);

  const account = new AccountModels(false);
  const models = await account.list("claude-sub", true);
  expect(models?.map((m) => m.model)).toEqual(["default", "opus", "claude-fable-5-2[1m]", "sonnet", "haiku"]);
  expect(account.contextWindow("claude-sub", "claude-fable-5-2[1m]")).toBe(1_000_000);
  expect(account.levels("claude-sub", "sonnet")).toEqual(["low", "medium", "high", "xhigh", "max"]);
});

test.skipIf(!hasSandbox)("tack --provider claude-sub runs Tack's own read tool through the CLI and seals the log", async () => {
  const ws = tmpWorkspace();
  writeFileSync(join(ws, "notes.txt"), "the answer is 42\n");
  const log = join(tmpWorkspace("claude-e2e-"), "events.jsonl");
  writeFileSync(log, "");
  const r = await runCli(["--provider", "claude-sub", "--json", "-w", ws, "READ:notes.txt"], {
    [CLAUDE_CLI_ENV]: FAKE,
    FAKE_CLAUDE_LOG: log,
  }, ws);
  const outcome = outcomeOf(r);
  expect(outcome.reason).toBe("completed");
  expect(outcome.result).toBe("got: the answer is 42");
  const events = readLog(outcome.log);
  expect(events.some((e: any) => e.event === "tool_exec" && e.name === "read")).toBe(true);
  const verify = await runCli(["verify", outcome.log], {}, ws);
  expect(verify.code).toBe(0);
  const start = readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l)).find((e) => e.kind === "start");
  expect(start.cwd.startsWith(ws)).toBe(false);
});
