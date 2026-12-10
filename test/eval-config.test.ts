import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { assertSameConfig, EVAL_PROTOCOL, writeConfig, type EvalConfig } from "../eval/cut.ts";
import { tmpWorkspace } from "./helpers.ts";

const started: EvalConfig = { protocol: EVAL_PROTOCOL, provider: "openai-api", model: "gpt-x", max_cost: 30 };
function rootWith(config: EvalConfig): string {
  const root = tmpWorkspace("tack-eval-cfg-");
  writeConfig(root, config);
  return root;
}

test("resume accepts a root started with the same protocol, provider, model and max cost", () => {
  expect(() => assertSameConfig(rootWith(started), { ...started })).not.toThrow();
});

test("resume refuses a root started with a different provider, model or max cost", () => {
  const root = rootWith(started);
  expect(() => assertSameConfig(root, { ...started, provider: "chatgpt-sub" })).toThrow(/refusing to resume/);
  expect(() => assertSameConfig(root, { ...started, model: "gpt-y" })).toThrow(/refusing to resume/);
  expect(() => assertSameConfig(root, { ...started, max_cost: 31 })).toThrow(/--max-cost 30; refusing to resume with .*--max-cost 31/);
});

test("resume refuses a root made by another eval protocol", () => {
  const root = rootWith({ ...started, protocol: EVAL_PROTOCOL - 1 });
  expect(() => assertSameConfig(root, started)).toThrow(/start a new root/);
});

test("roots from before the protocol was saved count as protocol 1 and are refused", () => {
  const withoutProtocol = tmpWorkspace("tack-eval-cfg-");
  writeFileSync(join(withoutProtocol, "eval-config.json"), JSON.stringify({ provider: "openai-api", model: "gpt-x", max_cost: 30 }));
  expect(() => assertSameConfig(withoutProtocol, started)).toThrow(/protocol 1/);
  const withoutConfig = tmpWorkspace("tack-eval-cfg-");
  expect(() => assertSameConfig(withoutConfig, started)).toThrow(/protocol 1/);
});
