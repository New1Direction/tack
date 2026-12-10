import { expect, test } from "bun:test";
import { parseSandboxCommand } from "../src/sandbox-command.ts";

test("only the exact /sandbox commands are recognized", () => {
  expect(parseSandboxCommand("/sandbox off")).toBe("off");
  expect(parseSandboxCommand("  /sandbox ON ")).toBe("on");
  expect(parseSandboxCommand("/sandbox")).toBe("status");
  expect(parseSandboxCommand("/sandbox offline")).toBeNull();
  expect(parseSandboxCommand("please run /sandbox off")).toBeNull();
  expect(parseSandboxCommand("/sandbox off now")).toBeNull();
});
