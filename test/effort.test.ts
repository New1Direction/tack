import { expect, test } from "bun:test";
import { modelChoices, readChatMessage } from "../src/chat-commands.ts";
import { AccountModels, parseAccountModels } from "../src/providers/account-models.ts";
import { effortLevels, geminiThinking, reasoningFields } from "../src/providers/effort.ts";
import { cliSettings } from "../src/providers/gemini-cli.ts";
import { catalogModel, CATALOG } from "../src/providers/catalog.ts";
import { estimateCostUsd } from "../src/pricing.ts";
import { emptyUsage } from "../src/types.ts";

test("ChatGPT preserves server order and hidden models stay hidden, including local fallback IDs", () => {
  const current = { model: "gpt-6.2-sol", provider: "chatgpt-sub" };
  const list = parseAccountModels({ models: [
    { slug: "gpt-6.3-astra", display_name: "Astra", visibility: "list", supported_reasoning_levels: [{ effort: "low" }, { effort: "max" }] },
    { slug: "gpt-6.2-sol", visibility: "hide" },
    { slug: "alpha", visibility: "list", supported_reasoning_levels: [] },
    { slug: "bad\nid", visibility: "list" }, { slug: "hidden" }, null,
  ] }, current.provider);
  expect(list.map(m => m.model)).toEqual(["gpt-6.3-astra", "alpha"]);
  expect(list[0]?.levels).toEqual(["low", "max"]);
  expect(list[1]?.levels).toEqual([]);
  expect(modelChoices(current, list).filter(c => c.provider === current.provider).map(c => c.model))
    .toEqual(["gpt-6.3-astra", "alpha"]);
  expect(modelChoices(current).filter(c => c.provider === current.provider).map(c => c.model)).toContain("gpt-6.3-astra");
});

test("provider catalog formats filter unsupported capabilities", async () => {
  expect(parseAccountModels({ data: [{ id: "gpt-6.3-astra" }, { id: "gpt-image-1" }, { id: "tts-1" }] }, "openai-api")
    .map(m => m.model)).toEqual(["gpt-6.3-astra"]);
  const effort = { supported: true, high: { supported: false }, medium: { supported: true }, max: { supported: true } };
  expect(parseAccountModels({ data: [{ id: "claude-test", capabilities: { effort } }] }, "claude-api")[0]?.levels)
    .toEqual(["medium", "max"]);
  const reasoning = { supported_efforts: ["max", "none", "high"], mandatory: true };
  const id = Object.entries(CATALOG.openrouter!.models).find(([, m]) => m.reasoning && !m.wire)![0];
  expect(parseAccountModels({ data: [{ id, reasoning }] }, "openrouter")[0]?.levels).toEqual(["high", "max"]);
  expect(await new AccountModels(true).list("chatgpt-sub", true)).toBeUndefined();
});

test("a failed lookup falls back locally without exposing the failure or sending a command as a prompt", async () => {
  class Offline extends AccountModels {
    override async list(): Promise<never> { throw new Error("private details"); }
  }
  const input = ["/model", "/effort high", "/effort default", "A message"];
  const output: string[] = [], levels: (string | undefined)[] = [];
  const message = await readChatMessage({
    read: async () => input.shift() ?? null, activity: s => output.push(s),
    chooseModel: async choices => choices.find(c => c.model === "gpt-6.3-astra")!,
  }, { current: { provider: "chatgpt-sub", model: "gpt-6.2-sol" }, account: new Offline(false),
    select: () => "", setEffort: value => levels.push(value), sandbox: () => "" });
  expect(message).toBe("A message");
  expect(output.join(" ")).toContain("gpt-6.3-astra");
  expect(output.join(" ")).not.toContain("private details");
  expect(levels).toEqual(["high", undefined]);
});

test("Astra 6.3 has five effort levels and uses long-context pricing above 272k", () => {
  const model = "gpt-6.3-astra";
  for (const provider of ["chatgpt-sub", "openai-api"]) expect(effortLevels(provider, model))
    .toEqual(["low", "medium", "high", "xhigh", "max"]);
  expect(estimateCostUsd(model, { ...emptyUsage(), inputTokens: 272000 })).toBeCloseTo(2.176);
  expect(estimateCostUsd(model, { ...emptyUsage(), inputTokens: 300000, outputTokens: 1000 })).toBeCloseTo(4.86);
  expect(effortLevels("claude-api", "claude-opus-4-6")).toEqual(["low", "medium", "high", "max"]);
  expect(effortLevels("claude-api", "claude-sonnet-5-5")).toContain("xhigh");
  expect(effortLevels("claude-sub", "default")).toEqual(["low", "medium", "high", "xhigh", "max"]);
  expect(effortLevels("claude-sub", "claude-fable-5-2[1m]")).toEqual(["low", "medium", "high", "xhigh", "max"]);
  expect(effortLevels("chatgpt-sub", "gpt-6-sol")).toContain("none");
  expect(effortLevels("gemini-sub", "auto")).toEqual([]);
});

test("switching from a different provider offers the actual account list when its default is absent", async () => {
  class Plan extends AccountModels {
    override async list() { return [{ model: "gpt-6.3-astra" }]; }
  }
  const input = ["/model chatgpt-sub", "/exit"];
  const choices: string[] = [];
  await readChatMessage({
    read: async () => input.shift() ?? null, activity: () => {},
    chooseModel: async rows => rows[0]!,
  }, { current: { provider: "claude-api", model: "claude-sonnet-5-5" }, account: new Plan(false),
    select: next => { choices.push(next.provider + "/" + next.model); return ""; }, sandbox: () => "" });
  expect(choices).toEqual(["chatgpt-sub/gpt-6.3-astra"]);
});

test("Gemini uses thinking budgets or levels in the API and explicit CLI model settings", () => {
  expect(effortLevels("gemini", "gemini-3.1-pro-preview")).toEqual(["low", "medium", "high"]);
  expect(effortLevels("gemini", "gemini-2.5-pro")).not.toContain("off");
  expect(geminiThinking("gemini-2.5-flash", "off")).toEqual({ thinkingBudget: 0 });
  expect(geminiThinking("gemini-3.1-pro-preview", "high")).toEqual({ thinkingLevel: "HIGH" });
  const model = "gemini-3.5-flash";
  expect(cliSettings("url", "stub", model, "minimal")).toMatchObject({
    modelConfigs: { customOverrides: [{ match: { model }, modelConfig: { generateContentConfig: {
      thinkingConfig: { thinkingLevel: "MINIMAL" },
    } } }] },
  });
  expect(cliSettings("url", "stub", "auto", "high")).not.toHaveProperty("modelConfigs");
});

test("Chat Completions uses the host's reasoning controls, including toggle-only models", () => {
  const fields = (provider: string, model: string, level?: string) =>
    reasoningFields(provider, model, catalogModel(provider, model)?.compat ?? {}, level);
  expect(fields("deepseek", "deepseek-v4-pro", "high")).toEqual({ thinking: { type: "enabled" }, reasoning_effort: "high" });
  expect(fields("deepseek", "deepseek-v4-pro", "off")).toEqual({ thinking: { type: "disabled" } });
  expect(fields("openrouter", "openai/gpt-6.2-sol", "xhigh")).toEqual({ reasoning: { effort: "xhigh" } });
  expect(fields("together", "deepseek-ai/DeepSeek-V4.1-Flash", "on")).toEqual({ reasoning: { enabled: true } });
  expect(fields("zai", "glm-4.7", "on")).toEqual({ thinking: { type: "enabled", clear_thinking: false } });
  expect(fields("groq", "openai/gpt-oss-120b", "medium")).toEqual({ reasoning_effort: "medium" });
});

test("every local picker choice has a safe default and every listed chat effort maps to request fields", () => {
  const issues: string[] = [];
  for (const { provider, model } of modelChoices({ provider: "chatgpt-sub", model: "gpt-6.2-sol" })) {
    const levels = effortLevels(provider, model);
    const entry = catalogModel(provider, model);
    if (!entry) continue;
    if (!entry.reasoning && levels.length) issues.push(model);
    if (entry.wire) continue;
    const fields = (value?: string) => reasoningFields(provider, model, entry.compat ?? {}, value);
    if (Object.keys(fields()).length || levels.some(l => !Object.keys(fields(l)).length)) issues.push(provider + "/" + model);
  }
  expect(issues).toEqual([]);
});
