import { afterAll, afterEach, expect, test } from "bun:test";
import { rmSync, statSync } from "node:fs";
import { join } from "node:path";
import type { Terminal } from "@earendil-works/pi-tui";
import { modelChoices, readChatMessage } from "../src/chat-commands.ts";
import { ADD_CUSTOM_PROVIDER, providerChoices, savedChatModel, saveChatModel } from "../src/chat-providers.ts";
import { contextBudget } from "../src/context-window.ts";
import { ExecutionLog } from "../src/log.ts";
import { AccountModels } from "../src/providers/account-models.ts";
import { CATALOG, catalogModel } from "../src/providers/catalog.ts";
import {
  customProvidersPath,
  headerSecretNames,
  loadCustomProviders,
  mergeHeaders,
  parseHeaderEntry,
  parseHeaders,
  providersCli,
  providersListing,
  resolveHeaders,
  saveCustomProviders,
} from "../src/providers/custom.ts";
import { effortLevels, reasoningFields } from "../src/providers/effort.ts";
import { allProviders, createProvider, defaultModel, PROVIDERS, providerKey } from "../src/providers/index.ts";
import { removeSecret, setSecret } from "../src/secrets.ts";
import { ToolRuntime } from "../src/tools.ts";
import { TuiChat } from "../src/tui/chat.ts";
import { outcomeOf, readLog, runCli, tmpWorkspace } from "./helpers.ts";
import { fixtureSandbox } from "./host.ts";
import { anthropicServer, chatServer, responsesServer } from "./mock-apis.ts";
import { serveMock } from "./mock-transport.ts";

const cli = (args: string[], env: Record<string, string>, cwd: string) =>
  runCli(args, { TACK_CONFIG_DIR: process.env.TACK_CONFIG_DIR!, ...env }, cwd);

const stops: Array<() => void> = [];
afterAll(() => stops.forEach((s) => s()));

const savedFetch = globalThis.fetch;
const envKeysToClean = [
  "DEEPSEEK_API_KEY",
  "ABLITERATION_API_KEY",
  "ABLIT_KEY",
  "CUSTOM_TEST_KEY",
  "UNSAFE_CUSTOM_KEY",
];

afterEach(() => {
  globalThis.fetch = savedFetch;
  rmSync(customProvidersPath(), { force: true });
  rmSync(join(process.env.TACK_CONFIG_DIR!, "chat-default.json"), { force: true });
  for (const k of envKeysToClean) {
    delete process.env[k];
    removeSecret(k);
  }
});

test("DeepSeek V4 catalog entries, future-model fallbacks, and live /models discovery work", async () => {
  const ds = CATALOG.deepseek!;
  expect(ds.baseUrl).toBe("https://api.deepseek.com");
  expect(ds.keyEnv).toBe("DEEPSEEK_API_KEY");
  expect(Object.keys(ds.models)).toEqual(["deepseek-flash", "deepseek-v4-pro"]);
  expect(catalogModel("deepseek", "deepseek-flash")).toMatchObject({
    reasoning: true,
    images: true,
    contextWindow: 1_000_000,
    maxTokens: 384_000,
  });
  expect(catalogModel("deepseek", "deepseek-v4-pro")).toMatchObject({
    reasoning: true,
    images: false,
    contextWindow: 1_000_000,
    maxTokens: 384_000,
  });

  // Forward-compatible effort fallback and reasoning_content replay for new/live DeepSeek models.
  expect(effortLevels("deepseek", "deepseek-flash-2")).toEqual(["off", "low", "high", "max"]);
  expect(effortLevels("deepseek", "deepseek-v4.2-pro")).toEqual(["off", "high", "max"]);
  expect(reasoningFields("deepseek", "deepseek-v4.2-pro", {}, "high")).toEqual({
    thinking: { type: "enabled" },
    reasoning_effort: "high",
  });
  expect(reasoningFields("deepseek", "deepseek-v4.2-pro", {}, "off")).toEqual({
    thinking: { type: "disabled" },
  });

  process.env.DEEPSEEK_API_KEY = "ds-key";
  const provider = createProvider("deepseek", "deepseek-v4.2-pro", {
    maxTokens: 4096,
    onRetry: () => {},
    runId: "r-ds",
  });
  expect((provider as { opts?: { compat?: { requiresReasoningContentOnAssistantMessages?: boolean } } }).opts?.compat)
    .toMatchObject({ maxTokensField: "max_tokens", requiresReasoningContentOnAssistantMessages: true });

  const fetchedUrls: string[] = [];
  globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
    fetchedUrls.push(String(url));
    expect((init?.headers as Record<string, string>)?.authorization).toBe("Bearer ds-key");
    expect(init?.redirect).toBe("error");
    return Response.json({
      data: [{ id: "deepseek-flash" }, { id: "deepseek-v4-pro" }, { id: "deepseek-v4.2-preview" }],
    });
  }) as unknown as typeof fetch;

  const live = await new AccountModels(false).list("deepseek", true);
  expect(fetchedUrls).toEqual(["https://api.deepseek.com/models"]);
  expect(live?.map((m) => m.model)).toEqual(["deepseek-flash", "deepseek-v4-pro", "deepseek-v4.2-preview"]);
});

test("Abliteration AI is built into catalog, supports both keys, strips them in sandbox, and runs end-to-end", async () => {
  const ab = CATALOG.abliteration!;
  expect(ab.name).toBe("Abliteration AI");
  expect(ab.baseUrl).toBe("https://api.abliteration.ai/v1");
  expect(ab.anthropicBaseUrl).toBe("https://api.abliteration.ai");
  expect(ab.keyEnv).toBe("ABLITERATION_API_KEY");
  expect(defaultModel("abliteration")).toBe("abliterated-model-large-v2");
  expect(Object.keys(ab.models)).toEqual([
    "abliterated-model-large-v2",
    "abliterated-model-large-flash",
    "abliterated-model",
    "abliterated-model-large",
  ]);
  expect(effortLevels("abliteration", "abliterated-model-large-v2")).toEqual(["low", "medium", "high", "xhigh", "max"]);
  expect(effortLevels("abliteration", "abliterated-model-large-flash")).toEqual(["none", "low", "medium", "high", "xhigh", "max"]);
  expect(reasoningFields("abliteration", "abliterated-model-large-v2", {}, "high")).toEqual({ reasoning_effort: "high" });

  setSecret("ABLIT_KEY", "test-key");
  expect(providerChoices().find((c) => c.provider === "abliteration")).toMatchObject({
    ready: true,
    keyEnv: "ABLITERATION_API_KEY",
  });
  expect(() => createProvider("abliteration", "abliterated-model-large-v2", {
    maxTokens: 4096,
    onRetry: () => {},
    runId: "r-ab",
  })).not.toThrow();

  globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
    expect(String(url)).toBe("https://api.abliteration.ai/v1/models");
    expect((init?.headers as Record<string, string>)?.authorization).toBe("Bearer test-key");
    return Response.json({
      data: [{ id: "abliterated-model-large-v2", context_length: 1_000_000 }],
    });
  }) as unknown as typeof fetch;
  const listed = await new AccountModels(false).list("abliteration", true);
  expect(listed?.map((m) => m.model)).toEqual(["abliterated-model-large-v2"]);

  // Verify bash strips both ABLITERATION_API_KEY and ABLIT_KEY even with --keep-env.
  process.env.ABLITERATION_API_KEY = "secret-abliteration-env";
  process.env.ABLIT_KEY = "secret-ablit-env";
  const wsEnv = tmpWorkspace("tack-ab-env-");
  try {
    const rt = new ToolRuntime({
      workspace: wsEnv,
      log: new ExecutionLog(join(wsEnv, ".harness", "runs", "r1", "log")),
      sandbox: { mode: "none", kind: null, workspace: wsEnv, logDir: join(wsEnv, ".harness", "runs", "r1", "log"), network: false },
      bashTimeoutMs: 5000,
      maxResultChars: 10_000,
      maxCaptureBytes: 50_000,
      keepEnv: ["ABLITERATION_API_KEY", "ABLIT_KEY"],
    });
    const envOut = await rt.execute({ id: "b1", name: "bash", arguments: { command: "env" } });
    expect(envOut.content).not.toContain("secret-abliteration-env");
    expect(envOut.content).not.toContain("secret-ablit-env");
  } finally {
    delete process.env.ABLITERATION_API_KEY;
    delete process.env.ABLIT_KEY;
    removeSecret("ABLIT_KEY");
  }

  const api = chatServer((turn) => turn === 1
    ? { toolCalls: [{ id: "c1", name: "bash", arguments: { command: "echo ab-ok" } }] }
    : { content: "Abliterated done." }, "test-key");
  stops.push(api.stop);
  const ws = tmpWorkspace("tack-ab-e2e-");
  const r = await cli(
    [...fixtureSandbox, "--provider", "abliteration", "--base-url", api.url, "--json", "-w", ws, "go"],
    { ABLIT_KEY: "test-key" },
    ws,
  );
  expect(api.rec.errors).toEqual([]);
  expect(r.code).toBe(0);
  const outcome = outcomeOf(r);
  expect(outcome).toMatchObject({ reason: "completed", result: "Abliterated done.", log_intact: true });
  expect(outcome.cost_usd).toBeGreaterThan(0);
  expect(api.rec.bodies[0]!.model).toBe("abliterated-model-large-v2");
}, 60_000);

test("tack providers add/list/remove supports OpenAI-compatible custom providers, secrets, /models, and e2e runs", async () => {
  const api = chatServer((turn) => turn === 1
    ? { toolCalls: [{ id: "c1", name: "bash", arguments: { command: "echo custom-ok" } }] }
    : { content: "Custom done." }, "test-key");
  stops.push(api.stop);

  const ws = tmpWorkspace("tack-custom-");
  const addRes = await cli([
    "providers", "add", "my-ablit",
    "--base-url", api.url,
    "--model", "uncensored-70b",
    "--key-env", "CUSTOM_TEST_KEY",
    "--name", "My Abliterated API",
    "--context-window", "200000",
    "--max-tokens", "16384",
  ], {}, ws);
  expect(addRes.code).toBe(0);
  expect(addRes.stdout).toContain("added my-ablit");
  expect(addRes.stdout).toContain("tack secret set CUSTOM_TEST_KEY");
  expect(statSync(customProvidersPath()).mode & 0o777).toBe(0o600);
  expect(loadCustomProviders()["my-ablit"]).toMatchObject({
    name: "My Abliterated API",
    baseUrl: api.url,
    wire: "chat",
    keyEnv: "CUSTOM_TEST_KEY",
    models: ["uncensored-70b"],
    contextWindow: 200_000,
    maxTokens: 16_384,
  });

  expect(allProviders()).toContain("my-ablit");
  expect(PROVIDERS).not.toContain("my-ablit");
  expect(defaultModel("my-ablit")).toBe("uncensored-70b");
  expect(contextBudget("my-ablit", "uncensored-70b", undefined)).toMatchObject({ window: 200_000, output: 16_384 });
  expect(providersListing()).toContain("my-ablit\tMy Abliterated API (custom)\tCUSTOM_TEST_KEY\t1 models");
  expect(providersListing("my-ablit")).toContain("uncensored-70b\t200000");

  // Save key in secret store, verify ToolRuntime strips it even if passed via env + --keep-env.
  setSecret("CUSTOM_TEST_KEY", "test-key");
  expect(providerKey("CUSTOM_TEST_KEY")).toBe("test-key");
  process.env.UNSAFE_CUSTOM_KEY = "strip-me-custom";
  saveCustomProviders({
    ...loadCustomProviders(),
    "strip-check": {
      name: "Strip Check",
      baseUrl: "https://example.invalid/v1",
      wire: "chat",
      keyEnv: "UNSAFE_CUSTOM_KEY",
      models: [],
      contextWindow: null,
      maxTokens: null,
    },
  });
  const rt = new ToolRuntime({
    workspace: ws,
    log: new ExecutionLog(join(ws, ".harness", "runs", "r1", "log")),
    sandbox: { mode: "none", kind: null, workspace: ws, logDir: join(ws, ".harness", "runs", "r1", "log"), network: false },
    bashTimeoutMs: 5000,
    maxResultChars: 10_000,
    maxCaptureBytes: 50_000,
    keepEnv: ["UNSAFE_CUSTOM_KEY"],
  });
  const envOut = await rt.execute({ id: "b1", name: "bash", arguments: { command: "env" } });
  expect(envOut.content).not.toContain("strip-me-custom");

  // Query live /models for custom chat provider.
  globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
    expect(String(url)).toBe(`${api.url}/models`);
    expect((init?.headers as Record<string, string>)?.authorization).toBe("Bearer test-key");
    return Response.json({ data: [{ id: "uncensored-70b" }, { id: "uncensored-coder" }] });
  }) as unknown as typeof fetch;
  const discovered = await new AccountModels(false).list("my-ablit", true);
  expect(discovered?.map((m) => m.model)).toEqual(["uncensored-70b", "uncensored-coder"]);
  globalThis.fetch = savedFetch;

  // Full CLI e2e run using the saved custom provider (and secret in secret store).
  const runRes = await cli(
    [...fixtureSandbox, "--provider", "my-ablit", "--json", "-w", ws, "go"],
    {},
    ws,
  );
  expect(api.rec.errors).toEqual([]);
  expect(runRes.code).toBe(0);
  expect(outcomeOf(runRes)).toMatchObject({ reason: "completed", result: "Custom done.", log_intact: true });
  expect(api.rec.bodies[0]!.model).toBe("uncensored-70b");
  expect(readLog(outcomeOf(runRes).log)[0]!.provider).toBe("my-ablit");

  const rmRes = await cli(["providers", "remove", "my-ablit"], {}, ws);
  expect(rmRes.code).toBe(0);
  expect(rmRes.stdout).toContain("removed my-ablit");
  expect(loadCustomProviders()["my-ablit"]).toBeUndefined();
}, 60_000);

test("custom Anthropic-wire provider normalizes trailing /v1 and works end-to-end", async () => {
  const api = anthropicServer((turn) => turn === 1
    ? { stop_reason: "tool_use", content: [{ type: "tool_use", id: "t1", name: "bash", input: { command: "echo ant-ok" } }] }
    : { stop_reason: "end_turn", content: [{ type: "text", text: "Anthropic custom ok." }] });
  stops.push(api.stop);

  const ws = tmpWorkspace("tack-custom-ant-");
  const code = providersCli([
    "add", "custom-ant",
    "--base-url", `${api.url}/v1`,
    "--wire", "anthropic",
    "--model", "ablit-claude",
    "--key-env", "CUSTOM_TEST_KEY",
  ]);
  expect(code).toBe(0);
  expect(loadCustomProviders()["custom-ant"]!.baseUrl).toBe(api.url);

  const r = await cli(
    [...fixtureSandbox, "--provider", "custom-ant", "--json", "-w", ws, "go"],
    { CUSTOM_TEST_KEY: "test-key" },
    ws,
  );
  expect(api.rec.errors).toEqual([]);
  expect(r.code).toBe(0);
  expect(outcomeOf(r)).toMatchObject({ reason: "completed", result: "Anthropic custom ok.", log_intact: true });
  expect(api.rec.bodies[0]!.model).toBe("ablit-claude");
}, 60_000);

test("custom --no-key local endpoint sends no authorization header and needs no secret", async () => {
  let sawAuthHeader = true;
  const server = serveMock({
    async fetch(req) {
      sawAuthHeader = req.headers.has("authorization");
      if (new URL(req.url).pathname === "/v1/models") {
        return Response.json({ data: [{ id: "local-ablit" }] });
      }
      if (new URL(req.url).pathname === "/v1/chat/completions") {
        const enc = new TextEncoder();
        const stream = new ReadableStream({
          start(ctrl) {
            ctrl.enqueue(enc.encode('data: {"choices":[{"index":0,"delta":{"content":"Local ok."}}]}\n\n'));
            ctrl.enqueue(enc.encode('data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":3}}\n\n'));
            ctrl.enqueue(enc.encode("data: [DONE]\n\n"));
            ctrl.close();
          },
        });
        return new Response(stream, { headers: { "content-type": "text/event-stream" } });
      }
      return new Response("not found", { status: 404 });
    },
  });
  stops.push(server.stop);

  saveCustomProviders({
    "local-llm": {
      name: "Local Server",
      baseUrl: server.url + "/v1",
      wire: "chat",
      keyEnv: "",
      models: ["local-ablit"],
      contextWindow: null,
      maxTokens: null,
    },
  });

  const localChoice = providerChoices().find((c) => c.provider === "local-llm");
  expect(localChoice).toMatchObject({
    ready: true,
    detail: "Custom endpoint (no key)",
  });
  expect(localChoice?.keyEnv).toBeUndefined();

  const ws = tmpWorkspace("tack-local-");
  const r = await cli([...fixtureSandbox, "--provider", "local-llm", "--json", "-w", ws, "hi"], {}, ws);
  expect(r.code).toBe(0);
  expect(outcomeOf(r)).toMatchObject({ reason: "completed", result: "Local ok." });
  expect(sawAuthHeader).toBe(false);
}, 60_000);

test("interactive chat /provider, /model, and chat-default.json work with model-less custom providers", async () => {
  saveCustomProviders({
    "router-x": {
      name: "Router X",
      baseUrl: "https://router-x.example/v1",
      wire: "chat",
      keyEnv: "CUSTOM_TEST_KEY",
      models: [],
      contextWindow: null,
      maxTokens: null,
    },
  });
  setSecret("CUSTOM_TEST_KEY", "k-router");

  globalThis.fetch = (async () => Response.json({
    data: [{ id: "ablit-alpha" }, { id: "ablit-beta" }],
  })) as unknown as typeof fetch;

  const account = new AccountModels(false);
  const input = ["/provider router-x", "/exit"];
  const activities: string[] = [];
  const selected: string[] = [];
  await readChatMessage({
    read: async () => input.shift() ?? null,
    activity: (s) => activities.push(s),
    chooseModel: async (choices) => {
      expect(choices.map((c) => c.model)).toEqual(["ablit-alpha", "ablit-beta"]);
      return choices[1]!;
    },
  }, {
    current: { provider: "chatgpt-sub", model: "gpt-6.2-sol" },
    account,
    setup: {},
    select: (next) => { selected.push(`${next.provider}:${next.model}`); return ""; },
    sandbox: () => "",
  });

  expect(selected).toEqual(["router-x:ablit-beta"]);
  expect(modelChoices({ provider: "router-x", model: "ablit-beta" }).map((c) => `${c.provider}:${c.model}`))
    .toContain("router-x:ablit-beta");
  saveChatModel({ provider: "router-x", model: "ablit-beta" });
  expect(savedChatModel()).toEqual({ provider: "router-x", model: "ablit-beta" });
  expect(activities.join("\n")).toContain("Switched to router-x · ablit-beta.");
});

test("custom provider validation and security boundaries reject unsafe inputs", () => {
  expect(() => providersCli(["add", "openai-api", "--base-url", "https://x.example/v1"]))
    .toThrow("reserved or built in");
  expect(() => providersCli(["add", "deepseek", "--base-url", "https://x.example/v1"]))
    .toThrow("reserved or built in");
  expect(() => providersCli(["add", "abliteration", "--base-url", "https://x.example/v1"]))
    .toThrow("reserved or built in");
  expect(() => providersCli(["add", "bad-creds", "--base-url", "https://user:pass@x.example/v1"]))
    .toThrow("baseUrl must not include credentials");
  expect(() => providersCli(["add", "bad-flags", "--base-url", "https://x.example/v1", "--key-env", "A_KEY", "--no-key"]))
    .toThrow("not both");
  expect(() => providersCli(["remove", "deepseek"]))
    .toThrow("cannot remove built-in or catalog provider");

  const prevLog = process.env.TACK_LOG;
  process.env.TACK_LOG = "/tmp/fake-log";
  try {
    expect(() => providersCli(["add", "inside-run", "--base-url", "https://x.example/v1"]))
      .toThrow("manage providers outside a run");
    expect(() => providersCli(["remove", "inside-run"]))
      .toThrow("manage providers outside a run");
  } finally {
    if (prevLog === undefined) delete process.env.TACK_LOG;
    else process.env.TACK_LOG = prevLog;
  }
});

test("custom --wire responses provider with --price and --effort runs e2e, discovers /models, and tracks cost", async () => {
  const api = responsesServer({
    token: (auth) => auth === "Bearer test-key",
    script: (body) => {
      const hasResult = (body.input as Array<{ type?: string }>).some((it) => it.type === "function_call_output");
      if (!hasResult) {
        return [
          { type: "message", content: [{ type: "output_text", text: "Checking." }] },
          { type: "function_call", call_id: "r1", name: "bash", arguments: '{"command":"echo resp-ok"}' },
        ];
      }
      return [{ type: "message", content: [{ type: "output_text", text: "Responses custom ok." }] }];
    },
  });
  stops.push(api.stop);

  const ws = tmpWorkspace("tack-custom-resp-");
  const code = providersCli([
    "add", "resp-custom",
    "--base-url", api.url,
    "--wire", "responses",
    "--model", "ablit-resp-1",
    "--key-env", "CUSTOM_TEST_KEY",
    "--price", "2,6,0.2,2",
    "--effort", "low,high,max",
  ]);
  expect(code).toBe(0);
  expect(effortLevels("resp-custom", "ablit-resp-1")).toEqual(["low", "high", "max"]);
  expect(providersListing("resp-custom")).toContain("effort low,high,max");
  expect(providersListing("resp-custom")).toContain("2/6");

  globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
    expect(String(url)).toBe(`${api.url}/models`);
    expect((init?.headers as Record<string, string>)?.authorization).toBe("Bearer test-key");
    return Response.json({ data: [{ id: "ablit-resp-1" }, { id: "ablit-resp-2" }] });
  }) as unknown as typeof fetch;
  process.env.CUSTOM_TEST_KEY = "test-key";
  const listed = await new AccountModels(false).list("resp-custom", true);
  expect(listed?.map((m) => m.model)).toEqual(["ablit-resp-1", "ablit-resp-2"]);
  globalThis.fetch = savedFetch;

  const r = await cli(
    [...fixtureSandbox, "--provider", "resp-custom", "--effort", "high", "--json", "-w", ws, "go"],
    { CUSTOM_TEST_KEY: "test-key" },
    ws,
  );
  expect(api.rec.errors).toEqual([]);
  expect(api.rec.unauthorized).toBe(0);
  expect(r.code).toBe(0);
  const outcome = outcomeOf(r);
  expect(outcome).toMatchObject({ reason: "completed", result: "Responses custom ok.", log_intact: true });
  expect(outcome.cost_usd).toBeGreaterThan(0);
  expect(api.rec.bodies[0]!.reasoning).toEqual({ effort: "high" });
}, 60_000);

test("in-chat /provider add wizard configures custom provider + hidden key, and TuiChat.readPrompt skips Input hidden", async () => {
  const pickerSeen: string[] = [];
  const prompts: Array<[string, boolean | undefined]> = [];
  const privates: string[] = [];
  const selected: string[] = [];
  const activities: string[] = [];
  const wizardAnswers = ["https://ablit-wiz.example/v1", "chat", "wiz-70b", "CUSTOM_TEST_KEY", "1,3"];
  const input = ["/provider", "/exit"];

  await readChatMessage({
    read: async () => input.shift() ?? null,
    activity: (s) => activities.push(s),
    chooseProvider: async (choices) => {
      pickerSeen.push(...choices.map((c) => c.provider));
      expect(choices[0]!.provider).toBe("chatgpt-sub");
      expect(choices.at(-1)!.provider).toBe(ADD_CUSTOM_PROVIDER);
      return ADD_CUSTOM_PROVIDER;
    },
    readPrompt: async (title, _hint, opts) => {
      prompts.push([title, opts?.optional]);
      if (title.includes("ID")) return "my-wiz";
      return wizardAnswers.shift() ?? null;
    },
    readPrivate: async (title) => {
      privates.push(title);
      return "wiz-secret-value";
    },
  }, {
    current: { provider: "chatgpt-sub", model: "gpt-6.2-sol" },
    setup: {},
    select: (next) => { selected.push(`${next.provider}:${next.model}`); return ""; },
    sandbox: () => "",
  });

  expect(pickerSeen).toContain(ADD_CUSTOM_PROVIDER);
  expect(prompts.map(([t]) => t)).toEqual([
    "Add custom provider · ID",
    "Add my-wiz · Base URL",
    "Add my-wiz · Wire format",
    "Add my-wiz · Default model",
    "Add my-wiz · API key variable",
    "Add my-wiz · Price per 1M tokens (optional)",
  ]);
  expect(privates).toEqual(["my-wiz · CUSTOM_TEST_KEY"]);
  expect(providerKey("CUSTOM_TEST_KEY")).toBe("wiz-secret-value");
  expect(selected).toEqual(["my-wiz:wiz-70b"]);
  expect(loadCustomProviders()["my-wiz"]).toMatchObject({
    baseUrl: "https://ablit-wiz.example/v1",
    wire: "chat",
    models: ["wiz-70b"],
    cost: { in: 1, out: 3 },
  });
  expect(activities.join("\n")).toContain("Switched to my-wiz · wiz-70b.");

  // Verify TuiChat.readPrompt renders optional non-hidden hint without exposing "Input hidden".
  let rendered = "";
  const terminal = new Proxy({} as Record<string | symbol, unknown>, {
    get(_, key) {
      if (key === "write") return (data: string) => { rendered += data; };
      if (key === "columns") return 100;
      if (key === "rows") return 30;
      if (key === "kittyProtocolActive") return false;
      if (key === "drainInput") return async () => {};
      return () => {};
    },
  }) as unknown as Terminal;
  const chat = new TuiChat("/tmp/ws", "test-model", undefined, terminal);
  try {
    const pending = chat.readPrompt("Add custom · Wire", "chat or anthropic", { optional: true });
    await Bun.sleep(40);
    expect(rendered).toContain("Add custom · Wire");
    expect(rendered).toContain("Optional");
    expect(rendered).not.toContain("Input hidden");
    // Cancel via Esc resolves cleanly to null.
    (chat as unknown as { onInput: (data: string) => void }).onInput("\x1b");
    expect(await pending).toBeNull();
  } finally {
    chat.close();
  }
});

test("custom provider --header parses, validates, resolves secrets across wires & /models, and strips from bash", async () => {
  expect(parseHeaderEntry("X-Gateway-Auth: Bearer ${GW_SECRET}")).toEqual(["X-Gateway-Auth", "Bearer ${GW_SECRET}"]);
  expect(() => parseHeaderEntry("Content-Type: text/plain")).toThrow("override content-type");
  expect(() => parseHeaderEntry("X-Bad: line1\nline2")).toThrow("single-line");
  expect(() => parseHeaderEntry("X-Bad: ${lowercase}")).toThrow("capitals");
  expect(headerSecretNames(parseHeaders(["X-A: ${ONE}", "X-B: static ${TWO} ${ONE}"]))).toEqual(["ONE", "TWO"]);
  expect(mergeHeaders({ "content-type": "application/json", authorization: "Bearer a" }, { Authorization: "Bearer b", "X-Org": "tack" })).toEqual({
    "content-type": "application/json",
    authorization: "Bearer b",
    "x-org": "tack",
  });
  expect(() => resolveHeaders({ "X-Key": "${MISSING_HDR_SECRET}" }, () => undefined, "--provider gw")).toThrow("MISSING_HDR_SECRET is not set");

  const gwSecret = "gateway-header-secret-7766";
  let sawChatHeaders: Record<string, string> = {};
  const chatApi = serveMock({
    async fetch(req) {
      req.headers.forEach((v, k) => { sawChatHeaders[k] = v; });
      const sse = [
        `data: ${JSON.stringify({ choices: [{ delta: { content: "Headers ok." }, finish_reason: "stop" }], usage: { prompt_tokens: 5, completion_tokens: 2 } })}\n\n`,
        "data: [DONE]\n\n",
      ].join("");
      return new Response(sse, { headers: { "content-type": "text/event-stream" } });
    },
  });
  stops.push(chatApi.stop);

  const ws = tmpWorkspace("tack-custom-hdr-");
  const addCode = providersCli([
    "add", "hdr-gw",
    "--base-url", chatApi.url,
    "--model", "gw-model",
    "--no-key",
    "--header", "X-Gateway-Key: ${GW_HDR_SECRET}",
    "--header", "X-Org-Id: acme",
  ]);
  expect(addCode).toBe(0);
  expect(providersListing("hdr-gw")).toContain("headers X-Gateway-Key, X-Org-Id");
  expect(providersListing("hdr-gw")).not.toContain(gwSecret);

  setSecret("GW_HDR_SECRET", gwSecret);

  globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
    expect(String(url)).toBe(`${chatApi.url}/models`);
    const hdrs = init?.headers as Record<string, string>;
    expect(hdrs["x-gateway-key"]).toBe(gwSecret);
    expect(hdrs["x-org-id"]).toBe("acme");
    return Response.json({ data: [{ id: "gw-model" }] });
  }) as unknown as typeof fetch;
  expect((await new AccountModels(false).list("hdr-gw", true))?.map((m) => m.model)).toEqual(["gw-model"]);
  globalThis.fetch = savedFetch;

  const r = await cli([...fixtureSandbox, "--provider", "hdr-gw", "--json", "-w", ws, "go"], {}, ws);
  expect(r.code).toBe(0);
  expect(sawChatHeaders["x-gateway-key"]).toBe(gwSecret);
  expect(sawChatHeaders["x-org-id"]).toBe("acme");
  expect(sawChatHeaders["content-type"]).toBe("application/json");

  // Also confirm Anthropic & Responses custom providers send configured headers.
  let antHeaders: Record<string, string> = {};
  const antApi = serveMock({
    async fetch(req) {
      req.headers.forEach((v, k) => { antHeaders[k] = v; });
      return new Response(
        `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { usage: { input_tokens: 1 } } })}\n\n` +
        `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })}\n\n` +
        `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } })}\n\n` +
        `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } })}\n\n` +
        `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
        { headers: { "content-type": "text/event-stream" } },
      );
    },
  });
  stops.push(antApi.stop);
  expect(providersCli(["add", "hdr-ant", "--base-url", antApi.url, "--wire", "anthropic", "--model", "m", "--no-key", "--header", "X-Custom-Ant: yes"])).toBe(0);
  await createProvider("hdr-ant", "m", { maxTokens: 100, onRetry: undefined, runId: "r-ant" }).call("sys", [], []);
  expect(antHeaders["x-custom-ant"]).toBe("yes");

  let respHeaders: Record<string, string> = {};
  const respApi = responsesServer({
    token: () => true,
    script: () => [{ type: "message", content: [{ type: "output_text", text: "ok" }] }],
  });
  stops.push(respApi.stop);
  expect(providersCli(["add", "hdr-resp", "--base-url", respApi.url, "--wire", "responses", "--model", "m", "--no-key", "--header", "X-Custom-Resp: ok"])).toBe(0);
  const saved = globalThis.fetch;
  globalThis.fetch = ((url: string | URL | Request, init?: RequestInit) => {
    const h = (init?.headers ?? {}) as Record<string, string>;
    respHeaders = { ...h };
    return saved(url, init);
  }) as typeof fetch;
  try {
    await createProvider("hdr-resp", "m", { maxTokens: 100, onRetry: undefined, runId: "r-resp" }).call("sys", [], []);
  } finally {
    globalThis.fetch = saved;
  }
  expect(respHeaders["x-custom-resp"]).toBe("ok");
});
