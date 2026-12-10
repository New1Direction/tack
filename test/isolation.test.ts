import { expect, test } from "bun:test";
import { realpathSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { configDir } from "../src/paths.ts";
import { TEST_CONFIG } from "./helpers.ts";

test("tests use a temporary config directory, never the real ~/.config/tack", () => {
  const real = join(homedir(), ".config", "tack");
  for (const dir of [configDir(), TEST_CONFIG]) {
    expect(dir).not.toBe(real);
    expect(realpathSync(dir).startsWith(realpathSync(tmpdir()))).toBe(true);
  }
});
