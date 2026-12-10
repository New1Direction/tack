import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { assertSameConfig, writeConfig, type EvalConfig } from "../eval/cut.ts";
import { tmpWorkspace } from "./helpers.ts";

const started: EvalConfig = { provider: "openai-api", model: "gpt-x", max_cost: 30 };
function rootWith(config: EvalConfig): string {
  const root = tmpWorkspace("tack-eval-cfg-");
  writeConfig(root, config);
  return root;
}

test("resume accepts a root started with the same provider, model and max cost", () => {
  expect(() => assertSameConfig(rootWith(started), { ...started })).not.toThrow();
});

test("resume refuses a root started with a different provider, model or max cost", () => {
  const root = rootWith(started);
  expect(() => assertSameConfig(root, { ...started, provider: "chatgpt-sub" })).toThrow(/refusing to resume/);
  expect(() => assertSameConfig(root, { ...started, model: "gpt-y" })).toThrow(/refusing to resume/);
  expect(() => assertSameConfig(root, { ...started, max_cost: 31 })).toThrow(/--max-cost 30; refusing to resume with .*--max-cost 31/);
});

test("a config saved without max_cost counts as run()'s old default of 5", () => {
  const root = tmpWorkspace("tack-eval-cfg-");
  writeFileSync(join(root, "eval-config.json"), JSON.stringify({ provider: "openai-api", model: "gpt-x" }));
  expect(() => assertSameConfig(root, { ...started, max_cost: 5 })).not.toThrow();
  expect(() => assertSameConfig(root, started)).toThrow(/refusing to resume/);
});

test("a root from before eval-config.json counts as the old hardcoded defaults", () => {
  const root = tmpWorkspace("tack-eval-cfg-");
  expect(() => assertSameConfig(root, { provider: "chatgpt-sub", model: "gpt-6.2-sol", max_cost: 5 })).not.toThrow();
  expect(() => assertSameConfig(root, { provider: "openai-api", model: "gpt-6.2-sol", max_cost: 5 })).toThrow(/refusing to resume/);
});
