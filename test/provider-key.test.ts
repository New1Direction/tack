import { afterEach, expect, test } from "bun:test";
import { createProvider, providerKey } from "../src/providers/index.ts";
import { removeSecret, setSecret } from "../src/secrets.ts";

const opts = { maxTokens: 1000, runId: "r", onRetry: () => {} };

afterEach(() => {
  delete process.env.DEEPSEEK_API_KEY;
  removeSecret("DEEPSEEK_API_KEY");
});

test("a provider key can come from the secret store instead of the environment", () => {
  expect(providerKey("DEEPSEEK_API_KEY")).toBeUndefined();
  expect(() => createProvider("deepseek", "deepseek-v4-pro", opts)).toThrow("tack secret set DEEPSEEK_API_KEY");
  setSecret("DEEPSEEK_API_KEY", "from-store");
  expect(providerKey("DEEPSEEK_API_KEY")).toBe("from-store");
  expect(() => createProvider("deepseek", "deepseek-v4-pro", opts)).not.toThrow();
});

test("the environment wins over the store", () => {
  setSecret("DEEPSEEK_API_KEY", "from-store");
  process.env.DEEPSEEK_API_KEY = "from-env";
  expect(providerKey("DEEPSEEK_API_KEY")).toBe("from-env");
});
