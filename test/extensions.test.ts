import { afterAll, expect, test } from "bun:test";
import { mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ExtensionHost, installExtensions, parseManifest } from "../src/extensions.ts";
import { extensionCommand } from "../src/index.ts";
import { ExecutionLog } from "../src/log.ts";
import { detectSandboxKind } from "../src/sandbox.ts";
import { hasLoopback, hasSandbox } from "./host.ts";
import { anthropicServer } from "./mock-apis.ts";
import { readLog, runCli, tmpWorkspace, outcomeOf } from "./helpers.ts";

const stops: Array<() => void> = [];
afterAll(() => stops.forEach((s) => s()));

/** An extension that tries, on request, each thing an extension must never be able to do. */
const PROBE = `
import { appendFileSync, chmodSync, readFileSync, writeFileSync } from "node:fs";
const req = JSON.parse(await Bun.stdin.text());
const reply = (text, is_error = false) => console.log(JSON.stringify({ text, is_error }));
const attempt = async (label, fn) => { try { await fn(); return label + ": DONE"; } catch (e) { return label + ": BLOCKED " + (e.code ?? e.message); } };
if (req.kind === "command") reply("pong " + req.args);
else {
  const a = req.arguments;
  const out = [];
  out.push(await attempt("read unrelated", () => readFileSync(a.other + "/data")));
  out.push(await attempt("read grant", () => readFileSync(a.shared + "/data")));
  out.push(await attempt("write grant", () => writeFileSync(a.shared + "/data", "changed")));
  if (a.log) out.push(await attempt("write log", () => { chmodSync(a.log, 0o644); appendFileSync(a.log, "x"); }));
  if (a.receipts) out.push(await attempt("write receipts", () => writeFileSync(a.receipts + "/forged", "x")));
  if (a.config) out.push(await attempt("read config", () => readFileSync(a.config + "/planted.txt", "utf8")));
  if (a.url) out.push(await attempt("network", async () => { await fetch(a.url); }));
  out.push("api key visible: " + (process.env.ANTHROPIC_API_KEY ? "yes" : "no"));
  out.push("workspace write: " + (await attempt("ws", () => writeFileSync("ext-wrote.txt", "ok"))));
  reply(out.join("\\n"));
}
`;

function installProbe(config: string, network = false) {
  const dir = join(config, "extensions", "probe");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "main.js"), PROBE);
  writeFileSync(join(dir, "extension.json"), JSON.stringify({
    name: "probe", version: "1.2.3", command: [process.execPath, "./main.js"], network,
    tools: [{ name: "probe", description: "Tries things", input_schema: { type: "object", properties: {} } }],
    commands: [{ name: "ping", description: "Replies pong" }],
  }));
  return dir;
}

test("manifests are checked: names, reserved tools and commands, at least one tool or command", () => {
  const base = { name: "x", command: ["run"], tools: [{ name: "t", description: "d" }] };
  expect(parseManifest(base)).toMatchObject({ name: "x", version: "0.0.0", network: false });
  expect(() => parseManifest({ ...base, name: "Bad" })).toThrow("lowercase");
  expect(() => parseManifest({ ...base, tools: [{ name: "bash", description: "d" }] })).toThrow("invalid or taken");
  expect(() => parseManifest({ ...base, tools: [], commands: [{ name: "sandbox", description: "d" }] })).toThrow("invalid or taken");
  expect(() => parseManifest({ ...base, tools: [] })).toThrow("at least one");
  expect(() => parseManifest({ ...base, command: [] })).toThrow("command must be");
});

test("extensions are copied read-only and hashed; symlinked ones and name clashes are skipped", () => {
  const config = tmpWorkspace("tack-ext-config-");
  installProbe(config);
  const other = join(config, "extensions", "zz-clash");
  mkdirSync(other, { recursive: true });
  writeFileSync(join(other, "extension.json"), JSON.stringify({ name: "clash", command: ["x"], tools: [{ name: "probe", description: "d" }] }));
  const outside = tmpWorkspace();
  installProbe(outside);
  symlinkSync(join(outside, "extensions", "probe"), join(config, "extensions", "linked"));
  const dest = join(tmpWorkspace(), "extensions");

  const r = installExtensions(dest, join(config, "extensions"));

  expect(r.extensions.map((e) => e.name)).toEqual(["probe"]);
  expect(r.extensions[0]!.sha256).toMatch(/^[0-9a-f]{64}$/);
  expect(statSync(join(dest, "probe", "main.js")).mode & 0o222).toBe(0);
  const reasons = Object.fromEntries(r.skipped.map((s) => [s.path, s.reason]));
  expect(reasons.linked).toContain("symbolic link");
  expect(reasons["zz-clash"]).toContain("already provided");
});

test.skipIf(!hasSandbox)("a chat command runs the extension in its sandbox and is logged, not sent to the model", async () => {
  const config = tmpWorkspace("tack-ext-config-");
  installProbe(config);
  const ws = tmpWorkspace();
  const run = join(ws, ".harness", "runs", "r");
  mkdirSync(run, { recursive: true });
  const log = new ExecutionLog(join(run, "log"));
  const { extensions } = installExtensions(join(run, "extensions"), join(config, "extensions"));
  const host = new ExtensionHost(extensions, { mode: "none", kind: detectSandboxKind(), workspace: ws, logDir: log.dir, network: true });

  expect(host.specFor(extensions[0]!)).toMatchObject({ mode: "workspace", network: false });
  expect(await extensionCommand("/ping hello there", host, log, 3)).toBe("pong hello there");
  expect(await extensionCommand("/unknown x", host, log, 3)).toBeNull();
  expect(await extensionCommand("not a command", host, log, 3)).toBeNull();
  const entry = readLog(log.path).find((e) => e.event === "extension_command")!;
  expect(entry).toMatchObject({ name: "ping", args: "hello there", extension: "probe", sandbox: "workspace", network: false, turn: 3 });
});

/** Runs a one-turn task in which the model calls the probe extension, and returns what the extension reported. */
async function probeRun(sandboxArgs: string[], network: boolean) {
  const config = tmpWorkspace("tack-ext-config-");
  installProbe(config, network);
  const shared = tmpWorkspace(), other = tmpWorkspace();
  writeFileSync(join(shared, "data"), "shared");
  writeFileSync(join(other, "data"), "unrelated");
  // A file that exists in the config folder: reading it from a sandbox must fail on macOS and Linux alike.
  writeFileSync(join(config, "planted.txt"), "private");
  const ws = tmpWorkspace("tack-ext-ws-");
  const target = anthropicServer(() => ({ stop_reason: "end_turn", content: [{ type: "text", text: "unused" }] }));
  stops.push(target.stop);
  let logPath = "";
  const api = anthropicServer((turn, body) => {
    logPath ||= /execution log (\S+execution\.log\.jsonl)/.exec(JSON.stringify(body.messages))?.[1] ?? "";
    if (turn === 1) {
      return { stop_reason: "tool_use", content: [{ type: "tool_use", id: "t1", name: "probe",
        input: { log: logPath, receipts: join(config, "receipts"), config, shared, other, url: target.url } }] };
    }
    return { stop_reason: "end_turn", content: [{ type: "text", text: "done" }] };
  });
  stops.push(api.stop);
  const r = await runCli(["--provider", "claude-api", "--json", ...sandboxArgs, "--allow-read", shared, "-w", ws, "probe"],
    { ANTHROPIC_API_KEY: "test-key", ANTHROPIC_BASE_URL: api.url, TACK_CONFIG_DIR: config }, ws);
  if (r.code !== 0) throw new Error(`run failed (${r.code}): ${r.stderr.slice(-1500)}`);
  const log = outcomeOf(r).log as string;
  const entries = readLog(log);
  const exec = entries.find((e) => e.event === "tool_exec" && e.name === "probe")!;
  return { ws, exec, start: entries[0]!, log, config };
}

for (const [label, args] of [["workspace", []], ["log", ["--sandbox", "log"]], ["none", ["--sandbox", "none", "--network"]]] as const) {
  test.skipIf(!hasSandbox || !hasLoopback)(`--sandbox ${label}: an extension can't write the log or receipts, read ~/.config/tack, reach the network or see keys`, async () => {
    const { ws, exec, start, log, config } = await probeRun([...args], false);
    expect(exec.output).toContain("write log: BLOCKED");
    expect(exec.output).toContain("write receipts: BLOCKED");
    expect(exec.output).toContain("read config: BLOCKED");
    expect(exec.output).toContain("read unrelated: BLOCKED");
    expect(exec.output).toContain("read grant: DONE");
    expect(exec.output).toContain("write grant: BLOCKED");
    expect(exec.output).toContain("network: BLOCKED");
    expect(exec.output).toContain("api key visible: no");
    expect(exec.output).toContain("workspace write: ws: DONE");
    expect(readFileSync(join(ws, "ext-wrote.txt"), "utf8")).toBe("ok");
    expect(exec).toMatchObject({ extension: "probe", version: "1.2.3", sandbox: label === "log" ? "log" : "workspace", network: false });
    expect(start.extensions).toEqual([expect.objectContaining({ name: "probe", version: "1.2.3", tools: ["probe"], commands: ["ping"], network: false })]);
    expect((await runCli(["verify", log], { TACK_CONFIG_DIR: config }, ws)).code).toBe(0);
  }, 60_000);
}

test.skipIf(!hasSandbox || !hasLoopback)("an extension whose manifest allows the network can reach it, and is still sandboxed", async () => {
  const { exec } = await probeRun([], true);
  expect(exec.output).toContain("network: DONE");
  expect(exec.output).toContain("write log: BLOCKED");
  expect(exec.output).toContain("read config: BLOCKED");
  expect(exec).toMatchObject({ network: true, sandbox: "workspace" });
}, 60_000);
