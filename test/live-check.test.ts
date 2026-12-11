import { expect, test } from "bun:test";
import { CAP_USD, CHECKS } from "../scripts/live-check.ts";
import { catalogModel } from "../src/providers/catalog.ts";

test("every live check names a priced catalog model, so --max-cost can hold it to the cap", () => {
  expect(CAP_USD).toBe(0.1);
  for (const c of CHECKS) {
    const m = catalogModel(c.provider, c.model);
    expect(m, `${c.id}: ${c.provider} ${c.model}`).toBeDefined();
    expect(m!.cost, `${c.id} has no price`).not.toBeNull();
  }
  expect(new Set(CHECKS.map((c) => c.id)).size).toBe(CHECKS.length);
});
