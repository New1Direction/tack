import { expect, test } from "bun:test";
import { parseResponse } from "../src/providers/responses.ts";
import { contextTokens } from "../src/types.ts";

test("Responses usage distinguishes an omitted count, an explicit miss and a cache hit", () => {
  const response = (details?: { cached_tokens?: number; cache_write_tokens?: number }) => parseResponse({
    status: "completed", usage: { input_tokens: 10000, output_tokens: 40, input_tokens_details: details },
  });
  expect(response().reportedCache?.cached_tokens).toBeNull();
  expect(response({ cached_tokens: 0 }).reportedCache?.cached_tokens).toBe(0);
  const hit = response({ cached_tokens: 8000, cache_write_tokens: 1200 });
  expect(hit.reportedCache).toEqual({ cached_tokens: 8000, cache_write_tokens: 1200 });
  expect(hit.usage).toEqual({ inputTokens: 800, cacheReadTokens: 8000, cacheWriteTokens: 1200, outputTokens: 40 });
  expect(contextTokens(hit.usage)).toBe(10000);
});
