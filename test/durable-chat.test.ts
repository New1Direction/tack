/** Recovering a chat: refused without a terminal, continued in one, with the /sandbox off from before not restored. */
import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ExecutionLog } from "../src/log.ts";
import { sandboxWasOff } from "../src/recover-cli.ts";
import { counter, increment, logOf, recoverArgs, sandboxArgs, startMock, tack, workspace } from "./durable-harness.ts";
import { hasLoopback } from "./host.ts";

const t = hasLoopback ? test : test.skip;
const SLOW = 180_000;
const CLI = join(import.meta.dir, "..", "src", "index.ts");
const DRIVER = join(import.meta.dir, "fixtures", "pty_drive.py");

interface Screen { exit: number | null; signal: number | null; output: string }

/** Runs tack in a pseudo-terminal, typing each step's keys once its text is on screen. */
async function inTerminal(args: string[], steps: [string, string][], env: Record<string, string>): Promise<Screen> {
  const file = join(mkdtempSync(join(tmpdir(), "tack-pty-")), "steps.json");
  writeFileSync(file, JSON.stringify(steps));
  const p = Bun.spawn(["python3", "-I", DRIVER, file, "--", "bun", CLI, ...args], { env: { ...process.env, ...env }, stdout: "pipe", stderr: "pipe" });
  const out = await new Response(p.stdout).text();
  await p.exited;
  return JSON.parse(out) as Screen;
}

t("a chat killed mid-turn recovers in a terminal: the saved tool result is reused and the chat goes on", async () => {
  const ws = workspace();
  const mock = startMock([[{ name: "bash", input: { command: increment("A") } }]]);
  // Its own config folder: the chat view marks a first launch there, which other tests check for.
  const env = { ANTHROPIC_API_KEY: "k", ANTHROPIC_BASE_URL: mock.url, TACK_CONFIG_DIR: mkdtempSync(join(tmpdir(), "tack-chat-config-")) };
  const base = ["--provider", "claude-api", "--model", "claude-sonnet-5-5", "--price", "3,15", "-w", ws];

  const killed = await inTerminal([...base, ...sandboxArgs], [["Enter send", "Follow the steps.\r"]], { ...env, TACK_CRASH_AT: "tool.after-done:1" });
  expect(killed.signal).toBe(9);
  expect(counter(ws, "A")).toBe(1);

  // Without a terminal nobody can answer the chat, so recovery refuses and changes nothing.
  const headless = await tack(["recover", "last", "-w", ws, ...recoverArgs], { ...process.env, ...env }, ws);
  expect(headless.code).toBe(3);
  expect(headless.stderr).toContain("was a chat: recover it in a terminal");

  const recovered = await inTerminal(["recover", "last", "-w", ws, ...recoverArgs], [["All done.", "/exit\r"]], env);
  mock.stop();
  expect(recovered.output).toContain("Recovered run");
  expect(recovered.exit).toBe(0);
  expect(counter(ws, "A")).toBe(1);
  const log = logOf(ws);
  expect(log.find((e) => e.event === "recovery")!.reused).toContain("t1.c0");
  expect(log.at(-1)!.event).toBe("run_end");
  expect(log.find((e) => e.event === "run_end")!.reason).toBe("completed");
}, SLOW);

test("a /sandbox off from the chat counts as off until a later /sandbox on", () => {
  const dir = join(mkdtempSync(join(tmpdir(), "tack-sbx-")), "log");
  const log = new ExecutionLog(dir);
  log.append({ event: "run_start" });
  expect(sandboxWasOff(log)).toBe(false);
  log.append({ event: "sandbox_change", mode: "none", by: "user", turn: 1 });
  expect(sandboxWasOff(log)).toBe(true);
  log.append({ event: "sandbox_change", mode: "workspace", by: "user", turn: 2 });
  expect(sandboxWasOff(log)).toBe(false);
});
