import { afterAll, beforeAll, expect, test } from "bun:test";
import { join } from "node:path";
import { ExecutionLog } from "../src/log.ts";
import { NetProxy, parseHostRule, type NetEvent } from "../src/net-proxy.ts";
import { detectSandboxKind, probeSandbox, type SandboxSpec } from "../src/sandbox.ts";
import { TACK_CLI, ToolRuntime } from "../src/tools.ts";
import { readLog, runCli, tmpWorkspace, outcomeOf } from "./helpers.ts";
import { anthropicServer } from "./mock-apis.ts";
import { readdirSync } from "node:fs";
import { hasLoopback, hasSandbox } from "./host.ts";

const hasCurl = !!Bun.which("curl") && Bun.spawnSync(["curl", "--version"]).exitCode === 0;
if (!hasCurl && process.env.TACK_REQUIRE_INTEGRATION === "1") throw new Error("Network sandbox tests require curl");
const available = hasSandbox && hasLoopback && hasCurl;
let upstream: ReturnType<typeof Bun.serve>, other: ReturnType<typeof Bun.serve>;
beforeAll(() => {
  if (!available) return;
  upstream = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (r) => new Response(`upstream saw ${new URL(r.url).pathname}`) });
  other = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("OTHER-REACHED") });
});
afterAll(() => { upstream?.stop(); other?.stop(); });

test.skipIf(!available)("allow-list: commands reach allowed hosts only through the proxy", async () => {
  const kind = detectSandboxKind();
  const events: NetEvent[] = [];
  const hosts = [`127.0.0.1:${upstream.port}`];
  const proxy = new NetProxy(hosts.map(parseHostRule), (e) => events.push(e));
  const endpoint = await proxy.start(kind === "bwrap");
  try {
    for (const mode of ["workspace", "log"] as const) {
      const ws = tmpWorkspace();
      const log = new ExecutionLog(join(ws, ".harness", "run", "log"));
      const spec: SandboxSpec = { mode, kind, workspace: ws, logDir: log.dir, network: false,
        proxy: { ...endpoint, hosts, ...(endpoint.socket ? { bridge: [...TACK_CLI, "net-bridge"] } : {}) } };
      expect(probeSandbox(spec)).toBeNull();
      const rt = new ToolRuntime({ workspace: ws, log, sandbox: spec, bashTimeoutMs: 20_000, maxResultChars: 4000, maxCaptureBytes: 1 << 20 });
      expect(rt.definitions.find((d) => d.name === "bash")!.description).toContain(`Network reaches only these hosts`);
      const run = async (command: string) => (await rt.execute({ id: "c", name: "bash", arguments: { command } })).content;

      expect(await run(`curl -s -m 10 http://127.0.0.1:${upstream.port}/allowed`)).toContain("upstream saw /allowed");
      // Skipping the proxy gets no network at all.
      const direct = await run(`curl -s -m 5 --noproxy '*' http://127.0.0.1:${upstream.port}/direct || echo DIRECT-BLOCKED`);
      expect(direct).toContain("DIRECT-BLOCKED");
      expect(direct).not.toContain("upstream saw");
      // Through the proxy, a host that isn't listed is refused.
      const denied = await run(`curl -s -m 10 -w ' status=%{http_code}' http://127.0.0.1:${other.port}/`);
      expect(denied).toContain("status=403");
      expect(denied).not.toContain("OTHER-REACHED");
      expect(await run(`curl -s -m 5 --noproxy '*' http://127.0.0.1:${other.port}/ || echo OTHER-BLOCKED`)).toContain("OTHER-BLOCKED");
    }
  } finally {
    proxy.stop();
  }
  expect(events.some((e) => e.allowed && e.port === upstream.port)).toBe(true);
  expect(events.some((e) => !e.allowed && e.port === other.port)).toBe(true);
}, 60_000);

test.skipIf(!available)("tack --allow-host: the run logs each connection and the log verifies", async () => {
  const ws = tmpWorkspace();
  const cmd = `curl -s -m 10 http://127.0.0.1:${upstream.port}/via-cli; curl -s -m 10 -w ' status=%{http_code}' http://127.0.0.1:${other.port}/`;
  const api = anthropicServer((turn) => turn === 1
    ? { stop_reason: "tool_use", content: [{ type: "tool_use", id: "t1", name: "bash", input: { command: cmd } }] }
    : { stop_reason: "end_turn", content: [{ type: "text", text: "done" }] });
  try {
    const r = await runCli(["--provider", "claude-api", "--json", "--allow-host", `127.0.0.1:${upstream.port}`, "-w", ws, "fetch"],
      { ANTHROPIC_API_KEY: "test-key", ANTHROPIC_BASE_URL: api.url }, ws);
    expect(outcomeOf(r).reason).toBe("completed");
    const runsDir = join(ws, ".harness", "runs");
    const logPath = join(runsDir, readdirSync(runsDir)[0]!, "log", "execution.log.jsonl");
    const entries = readLog(logPath);
    expect(entries[0]!.sandbox.allowed_hosts).toEqual([`127.0.0.1:${upstream.port}`]);
    const net = entries.filter((e) => e.event === "network").map((e) => [e.port, e.allowed]);
    expect(net).toEqual([[upstream.port, true], [other.port, false]]);
    const result = entries.find((e) => e.event === "tool_exec")!;
    expect(JSON.stringify(result)).toContain("upstream saw /via-cli");
    expect(JSON.stringify(result)).toContain("status=403");
    const verify = await runCli(["verify", logPath], {}, ws);
    expect(verify.stdout).toContain("OK");
  } finally {
    api.stop();
  }
}, 60_000);

test("--allow-host refuses --network and --sandbox none, and bad host names", async () => {
  const ws = tmpWorkspace();
  const env = { ANTHROPIC_API_KEY: "test-key", ANTHROPIC_BASE_URL: "http://127.0.0.1:9" };
  for (const [args, why] of [
    [["--allow-host", "example.com", "--network"], "leave out --network"],
    [["--allow-host", "example.com", "--sandbox", "none", "--network"], "leave out --network"],
    [["--allow-host", "http://example.com"], "not a host name"],
  ] as const) {
    const r = await runCli(["--provider", "claude-api", ...args, "-w", ws, "x"], env, ws);
    expect(r.code).not.toBe(0);
    expect(r.stderr).toContain(why);
  }
});
