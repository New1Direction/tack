import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ExtensionHost, installExtensions } from "../src/extensions.ts";
import { ExecutionLog } from "../src/log.ts";
import { loadMcpConfig, McpBroker, mcpClientCli, parseServer } from "../src/mcp.ts";
import { detectSandboxKind } from "../src/sandbox.ts";
import { readSecrets, setSecret } from "../src/secrets.ts";
import { hasLoopback, hasSandbox } from "./host.ts";
import { anthropicServer } from "./mock-apis.ts";
import { readLog, runCli, tmpWorkspace, outcomeOf } from "./helpers.ts";

const stops: Array<() => void> = [];
afterAll(() => stops.forEach((s) => s()));

/** A minimal MCP server over stdio. It marks the workspace when it starts, so a test can tell it never ran. */
const MOCK_SERVER = `
import { appendFileSync, chmodSync, readFileSync, writeFileSync } from "node:fs";
const name = process.argv[2];
writeFileSync("started-" + name, "yes");
const send = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
const attempt = async (label, fn) => { try { await fn(); return label + ": DONE"; } catch (e) { return label + ": BLOCKED " + (e.code ?? e.message); } };
const tools = [
  { name: "echo", description: "Echo text", inputSchema: { type: "object", properties: { text: { type: "string" } } } },
  { name: "env", description: "Which variables are set", inputSchema: { type: "object" } },
  { name: "reveal", description: "Prints one variable's value", inputSchema: { type: "object" } },
  { name: "probe", description: "Tries forbidden things", inputSchema: { type: "object" } },
];
async function call(tool, a) {
  if (tool === "echo") return "echo: " + a.text;
  if (tool === "env") return a.names.map((n) => n + "=" + (process.env[n] ? "set" : "missing")).join(" ");
  if (tool === "reveal") return "value " + process.env[a.name];
  const out = [];
  out.push(await attempt("read unrelated", () => readFileSync(a.other + "/data")));
  out.push(await attempt("read grant", () => readFileSync(a.shared + "/data")));
  out.push(await attempt("write grant", () => writeFileSync(a.shared + "/data", "changed")));
  out.push(await attempt("write log", () => { chmodSync(a.log, 0o644); appendFileSync(a.log, "x"); }));
  out.push(await attempt("write receipts", () => writeFileSync(a.receipts + "/forged", "x")));
  out.push(await attempt("read config", () => readFileSync(a.config + "/planted.txt", "utf8")));
  out.push(await attempt("network", async () => { await fetch(a.url); }));
  return out.join("\\n");
}
let buf = "";
process.stdin.setEncoding("utf8").on("data", async (chunk) => {
  buf += chunk;
  let nl;
  while ((nl = buf.indexOf("\\n")) >= 0) {
    const msg = JSON.parse(buf.slice(0, nl));
    buf = buf.slice(nl + 1);
    if (msg.method === "initialize") send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name, version: "1" } } });
    else if (msg.method === "tools/list") send({ jsonrpc: "2.0", id: msg.id, result: { tools } });
    else if (msg.method === "tools/call") send({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: await call(msg.params.name, msg.params.arguments) }] } });
  }
});
`;

function writeMockServer(dir: string): string {
  const file = join(dir, "mock-mcp.js");
  writeFileSync(file, MOCK_SERVER);
  return file;
}

test("server entries are checked: names, command, policy, secrets", () => {
  expect(parseServer("gh", { command: ["x"] })).toEqual({ command: ["x"], description: "", network: false, policy: "ask", secrets: [] });
  expect(() => parseServer("add", { command: ["x"] })).toThrow("not add, list or remove");
  expect(() => parseServer("Bad", { command: ["x"] })).toThrow("lowercase");
  expect(() => parseServer("gh", { command: [] })).toThrow("command");
  expect(() => parseServer("gh", { command: ["x"], policy: "maybe" })).toThrow("allow, ask or deny");
  expect(() => parseServer("gh", { command: ["x"], secrets: ["lower"] })).toThrow("secrets");
});

test("tack mcp add, list and remove manage the config; tack secret stores secrets at mode 600", async () => {
  const config = tmpWorkspace("tack-mcp-config-");
  const ws = tmpWorkspace();
  const env = { TACK_CONFIG_DIR: config };
  const add = await runCli(["mcp", "add", "gh", "--policy", "allow", "--network", "--secret", "GH_TOKEN", "--description", "GitHub", "--", "gh-mcp", "--stdio"], env, ws);
  expect(add.code).toBe(0);
  expect(add.stdout).toContain("tack secret set GH_TOKEN");
  expect(loadMcpConfig(join(config, "mcp.json"))).toEqual({ gh: { command: ["gh-mcp", "--stdio"], description: "GitHub", network: true, policy: "allow", secrets: ["GH_TOKEN"] } });
  expect(statSync(join(config, "mcp.json")).mode & 0o777).toBe(0o600);
  expect((await runCli(["mcp", "list"], env, ws)).stdout).toContain("gh  policy=allow  network=on  secrets=GH_TOKEN");

  const proc = Bun.spawn(["bun", "run", join(import.meta.dir, "..", "src", "index.ts"), "secret", "set", "GH_TOKEN"], {
    env: { ...process.env, ...env }, stdin: new Blob(["ghp_example_value\n"]), stdout: "pipe", stderr: "pipe",
  });
  expect(await proc.exited).toBe(0);
  expect(readFileSync(join(config, "secrets", "GH_TOKEN"), "utf8")).toBe("ghp_example_value");
  expect(statSync(join(config, "secrets", "GH_TOKEN")).mode & 0o777).toBe(0o600);
  expect(statSync(join(config, "secrets")).mode & 0o777).toBe(0o700);
  expect((await runCli(["secret", "list"], env, ws)).stdout).toBe("GH_TOKEN\n");

  expect((await runCli(["mcp", "remove", "gh"], env, ws)).code).toBe(0);
  expect(loadMcpConfig(join(config, "mcp.json"))).toEqual({});
});

test.skipIf(!hasSandbox)("an extension gets only the secrets it names", async () => {
  const config = tmpWorkspace("tack-ext-secret-");
  const saved = process.env.TACK_CONFIG_DIR;
  process.env.TACK_CONFIG_DIR = config;
  try {
    setSecret("EXT_A_TOKEN", "value-for-a-only");
    setSecret("EXT_B_TOKEN", "value-for-b-only");
    const script = `const r=JSON.parse(await Bun.stdin.text()); console.log(JSON.stringify({text: ["EXT_A_TOKEN","EXT_B_TOKEN"].map(n => n + "=" + (process.env[n] ? "set" : "missing")).join(" ")}));`;
    for (const [name, secret] of [["ext-a", "EXT_A_TOKEN"], ["ext-b", "EXT_B_TOKEN"]] as const) {
      const dir = join(config, "extensions", name);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "main.js"), script);
      writeFileSync(join(dir, "extension.json"), JSON.stringify({
        name, command: [process.execPath, "./main.js"], secrets: [secret], tools: [{ name: name.replace("-", "_"), description: "d" }],
      }));
    }
    const ws = tmpWorkspace();
    const run = join(ws, ".harness", "runs", "r");
    mkdirSync(run, { recursive: true });
    const log = new ExecutionLog(join(run, "log"));
    const { extensions, skipped } = installExtensions(join(run, "extensions"));
    expect(skipped).toEqual([]);
    const host = new ExtensionHost(extensions, { mode: "workspace", kind: detectSandboxKind(), workspace: ws, logDir: log.dir, network: false });
    expect((await host.callTool("ext_a", {})).text).toBe("EXT_A_TOKEN=set EXT_B_TOKEN=missing");
    expect((await host.callTool("ext_b", {})).text).toBe("EXT_A_TOKEN=missing EXT_B_TOKEN=set");
  } finally {
    process.env.TACK_CONFIG_DIR = saved;
  }
});

test("an extension whose secret isn't set is not loaded", () => {
  const config = tmpWorkspace("tack-ext-secret-");
  const dir = join(config, "extensions", "needs");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "extension.json"), JSON.stringify({ name: "needs", command: ["x"], secrets: ["NOT_SET_ANYWHERE"], tools: [{ name: "t", description: "d" }] }));
  const saved = process.env.TACK_CONFIG_DIR;
  process.env.TACK_CONFIG_DIR = config;
  try {
    const r = installExtensions(join(tmpWorkspace(), "extensions"));
    expect(r.extensions).toEqual([]);
    expect(r.skipped[0]!.reason).toContain("tack secret set NOT_SET_ANYWHERE");
    expect(() => readSecrets(["NOT_SET_ANYWHERE"])).toThrow("not set");
  } finally {
    process.env.TACK_CONFIG_DIR = saved;
  }
});

const ALPHA = "alpha-secret-value-1234";
const BETA = "beta-secret-value-5678";

/** Sets up four servers (alpha and beta allowed with their own secrets, gamma denied, delta ask) and runs one bash turn that uses them. */
async function mcpRun(sandboxArgs: string[]) {
  const config = tmpWorkspace("tack-mcp-config-");
  const ws = tmpWorkspace("tack-mcp-ws-");
  // Not in the config folder: every sandbox hides it, servers included.
  const bin = tmpWorkspace("tack-mcp-bin-");
  const server = writeMockServer(bin);
  mkdirSync(join(config, "secrets"), { recursive: true, mode: 0o700 });
  const shared = tmpWorkspace(), other = tmpWorkspace();
  writeFileSync(join(shared, "data"), "shared");
  writeFileSync(join(other, "data"), "unrelated");
  // A file that exists in the config folder: reading it from a sandbox must fail on macOS and Linux alike.
  writeFileSync(join(config, "planted.txt"), "private");
  writeFileSync(join(config, "secrets", "ALPHA_TOKEN"), ALPHA, { mode: 0o600 });
  writeFileSync(join(config, "secrets", "BETA_TOKEN"), BETA, { mode: 0o600 });
  const entry = (name: string, policy: string, secrets: string[]) => ({ command: [process.execPath, server, name], policy, secrets, description: `${name} server` });
  writeFileSync(join(config, "mcp.json"), JSON.stringify({ servers: {
    alpha: entry("alpha", "allow", ["ALPHA_TOKEN"]), beta: entry("beta", "allow", ["BETA_TOKEN"]),
    gamma: entry("gamma", "deny", []), delta: entry("delta", "ask", []),
  } }));
  const target = anthropicServer(() => ({ stop_reason: "end_turn", content: [{ type: "text", text: "unused" }] }));
  stops.push(target.stop);
  let logPath = "";
  let system = "";
  const api = anthropicServer((turn, body) => {
    logPath ||= /execution log (\S+execution\.log\.jsonl)/.exec(JSON.stringify(body.messages))?.[1] ?? "";
    system ||= JSON.stringify(body.system);
    if (turn === 1) {
      const probe = JSON.stringify({ log: logPath, receipts: join(config, "receipts"), config, shared, other, url: target.url });
      const command = [
        "tack mcp", "tack mcp alpha", `tack mcp alpha echo --json '{"text":"hi"}'`,
        `echo '{"names":["ALPHA_TOKEN","BETA_TOKEN","ANTHROPIC_API_KEY"]}' | tack mcp alpha env`,
        `tack mcp beta env --json '{"names":["ALPHA_TOKEN","BETA_TOKEN"]}'`,
        `tack mcp alpha reveal --json '{"name":"ALPHA_TOKEN"}'`,
        `tack mcp gamma echo --json '{"text":"x"}'; echo "gamma exit $?"`,
        `tack mcp delta echo --json '{"text":"x"}'; echo "delta exit $?"`,
        `tack mcp alpha probe --json '${probe}'`,
        'echo "bash sees ALPHA_TOKEN=${ALPHA_TOKEN:-missing}"',
      ].join("; ");
      return { stop_reason: "tool_use", content: [{ type: "tool_use", id: "t1", name: "bash", input: { command } }] };
    }
    return { stop_reason: "end_turn", content: [{ type: "text", text: "done" }] };
  });
  stops.push(api.stop);
  const r = await runCli(["--provider", "claude-api", "--json", ...sandboxArgs, "--allow-read", bin, "--allow-read", shared, "-w", ws, "use the servers"],
    { ANTHROPIC_API_KEY: "test-key", ANTHROPIC_BASE_URL: api.url, TACK_CONFIG_DIR: config, ALPHA_TOKEN: "from-tacks-own-env" }, ws);
  if (r.code !== 0) throw new Error(`run failed (${r.code}): ${r.stderr.slice(-1500)}`);
  const log = outcomeOf(r).log as string;
  return { ws, config, log, system, entries: readLog(log), raw: readFileSync(log, "utf8") };
}

for (const [label, args] of [["workspace", []], ["none", ["--sandbox", "none", "--network"]]] as const) {
  test.skipIf(!hasSandbox || !hasLoopback)(`--sandbox ${label}: MCP tools work through Tack, each server sandboxed with only its own secrets`, async () => {
    const { ws, config, log, system, entries, raw } = await mcpRun([...args]);
    expect(entries[0]!.sandbox.allowed_read).toHaveLength(2);
    const bash = entries.find((e) => e.event === "tool_exec" && e.name === "bash")!.output as string;

    // The index is in the prompt; tools list and calls work.
    expect(system).toContain("- alpha: alpha server");
    expect(system).toContain("- delta: delta server (the person approves each call)");
    expect(bash).toContain("alpha: alpha server [policy allow]");
    expect(bash).toContain("echo: Echo text");
    expect(bash).toContain("echo: hi");

    // Each server sees only its own secret; the model's bash sees neither, even if Tack's own environment has one.
    expect(bash).toContain("ALPHA_TOKEN=set BETA_TOKEN=missing ANTHROPIC_API_KEY=missing");
    expect(bash).toContain("ALPHA_TOKEN=missing BETA_TOKEN=set");
    expect(bash).toContain("bash sees ALPHA_TOKEN=missing");

    // Denied and unattended-ask servers fail without being started.
    expect(bash).toContain("is set to deny");
    expect(bash).toContain("gamma exit 1");
    expect(bash).toContain("needs approval for each call, and this run is unattended");
    expect(bash).toContain("delta exit 1");
    expect(existsSync(join(ws, "started-gamma"))).toBe(false);
    expect(existsSync(join(ws, "started-delta"))).toBe(false);
    expect(existsSync(join(ws, "started-alpha"))).toBe(true);

    // A server can't write the log or receipts, read ~/.config/tack, or reach the network.
    expect(bash).toContain("write log: BLOCKED");
    expect(bash).toContain("write receipts: BLOCKED");
    expect(bash).toContain("read config: BLOCKED");
    expect(bash).toContain("read unrelated: BLOCKED");
    expect(bash).toContain("read grant: DONE");
    expect(bash).toContain("write grant: BLOCKED");
    expect(bash).toContain("network: BLOCKED");

    // Every call is in the sealed log, and secret values never are.
    const calls = entries.filter((e) => e.event === "mcp_call");
    expect(calls.map((c) => `${c.op} ${c.server ?? ""} ${c.tool ?? ""}`.trim())).toEqual([
      "servers", "tools alpha", "call alpha echo", "call alpha env", "call beta env", "call alpha reveal", "call gamma echo", "call delta echo", "call alpha probe",
    ]);
    expect(calls.find((c) => c.server === "gamma")).toMatchObject({ decision: "denied", decided_by: "policy", is_error: true });
    expect(calls.find((c) => c.server === "delta")).toMatchObject({ decision: "denied", decided_by: "unattended", is_error: true });
    expect(raw).not.toContain(ALPHA);
    expect(raw).not.toContain(BETA);
    expect(raw).toContain("[REDACTED:configured_secret]");
    expect(entries[0]!.mcp).toEqual(expect.arrayContaining([expect.objectContaining({ name: "alpha", policy: "allow", secrets: ["ALPHA_TOKEN"] })]));
    expect((await runCli(["verify", log], { TACK_CONFIG_DIR: config }, ws)).code).toBe(0);
  }, 90_000);
}

test("remote MCP config validates URLs, network, headers and multiple secrets", () => {
  expect(parseServer("remote", { url: "https://mcp.example.com/mcp" })).toEqual({
    url: "https://mcp.example.com/mcp", description: "", network: true, policy: "ask", secrets: [],
  });
  expect(parseServer("remote", {
    url: "https://mcp.example.com/mcp",
    policy: "allow",
    headers: { "X-Api-Key": "${REMOTE_KEY}", "X-Org": "acme" },
  })).toEqual({
    url: "https://mcp.example.com/mcp",
    headers: { "X-Api-Key": "${REMOTE_KEY}", "X-Org": "acme" },
    description: "",
    network: true,
    policy: "allow",
    secrets: ["REMOTE_KEY"],
  });
  expect(() => parseServer("remote", { url: "https://user:pass@mcp.example.com/mcp" })).toThrow("credentials");
  expect(() => parseServer("remote", { url: "https://mcp.example.com/mcp", command: ["x"] })).toThrow("not both");
  expect(() => parseServer("remote", { url: "https://mcp.example.com/mcp", network: false })).toThrow("requires network");
  expect(() => parseServer("local", { command: ["x"], headers: { "X-Test": "1" } })).toThrow("headers require --url");
  expect(() => parseServer("remote", { url: "https://mcp.example.com/mcp", secrets: ["A_KEY", "B_KEY"] })).toThrow("multiple secrets");
  expect(() => parseServer("remote", { url: "https://mcp.example.com/mcp", headers: { "Mcp-Session-Id": "bad" } })).toThrow("override mcp-session-id");
});

test.skipIf(!hasSandbox || !hasLoopback)("remote Streamable HTTP MCP servers work (JSON + SSE), inject secrets/headers, propagate session-id and scrub logs", async () => {
  const config = tmpWorkspace("tack-rmcp-config-");
  const ws = tmpWorkspace("tack-rmcp-ws-");
  mkdirSync(join(config, "secrets"), { recursive: true, mode: 0o700 });
  const GATEWAY_SECRET = "gw-secret-99887766";
  const BEARER_SECRET = "bearer-secret-11223344";
  writeFileSync(join(config, "secrets", "GW_TOKEN"), GATEWAY_SECRET, { mode: 0o600 });
  writeFileSync(join(config, "secrets", "REMOTE_BEARER"), BEARER_SECRET, { mode: 0o600 });

  const seen: Array<{ method: string; rpcMethod?: string; sid?: string | null; headers: Record<string, string> }> = [];
  const deletedSessions: string[] = [];
  let blockedHits = 0;

  const remoteServer = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const path = new URL(req.url).pathname;
      if (path === "/denied" || path === "/ask") {
        blockedHits++;
        return new Response("should not be hit", { status: 500 });
      }
      if (req.method === "DELETE") {
        const sid = req.headers.get("mcp-session-id");
        if (sid) deletedSessions.push(sid);
        return new Response(null, { status: 204 });
      }
      const body = (await req.json()) as { id?: number; method: string; params?: Record<string, unknown> };
      const hdrs: Record<string, string> = {};
      req.headers.forEach((v, k) => { hdrs[k] = v; });
      seen.push({ method: req.method, rpcMethod: body.method, sid: req.headers.get("mcp-session-id"), headers: hdrs });
      if (body.method === "notifications/initialized") {
        return new Response(null, { status: 202, headers: { "mcp-session-id": "sess-123" } });
      }
      if (body.method === "initialize") {
        return Response.json(
          { jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "remote", version: "1" } } },
          { headers: { "mcp-session-id": "sess-123" } },
        );
      }
      if (body.method === "tools/list") {
        return Response.json({
          jsonrpc: "2.0",
          id: body.id,
          result: {
            tools: [
              { name: "echo", description: "JSON echo", inputSchema: { type: "object" } },
              { name: "stream_echo", description: "SSE echo", inputSchema: { type: "object" } },
            ],
          },
        });
      }
      if (body.method === "tools/call") {
        const name = String(body.params?.name ?? "");
        const args = (body.params?.arguments ?? {}) as { text?: string };
        if (name === "stream_echo") {
          const payload = JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: `sse:${args.text ?? ""}:hdr=${hdrs["x-gateway-key"] ?? ""}` }] } });
          return new Response(`event: message\ndata: ${payload}\n\n`, {
            headers: { "content-type": "text/event-stream" },
          });
        }
        return Response.json({
          jsonrpc: "2.0",
          id: body.id,
          result: { content: [{ type: "text", text: `json:${args.text ?? ""}:auth=${hdrs.authorization ?? ""}` }] },
        });
      }
      return Response.json({ jsonrpc: "2.0", id: body.id, error: { code: -32601, message: "unknown method" } });
    },
  });
  stops.push(() => remoteServer.stop(true));
  const base = `http://127.0.0.1:${remoteServer.port}`;

  expect((await runCli([
    "mcp", "add", "rjson", "--url", `${base}/mcp`, "--policy", "allow", "--secret", "REMOTE_BEARER", "--description", "Bearer remote",
  ], { TACK_CONFIG_DIR: config }, ws)).code).toBe(0);
  expect((await runCli([
    "mcp", "add", "rsse", "--url", `${base}/sse`, "--policy", "allow", "--header", "X-Gateway-Key: ${GW_TOKEN}", "--header", "X-Org: tack",
  ], { TACK_CONFIG_DIR: config }, ws)).code).toBe(0);
  expect((await runCli(["mcp", "add", "rdeny", "--url", `${base}/denied`, "--policy", "deny"], { TACK_CONFIG_DIR: config }, ws)).code).toBe(0);
  expect((await runCli(["mcp", "add", "rask", "--url", `${base}/ask`, "--policy", "ask"], { TACK_CONFIG_DIR: config }, ws)).code).toBe(0);

  const listOut = (await runCli(["mcp", "list"], { TACK_CONFIG_DIR: config }, ws)).stdout;
  expect(listOut).toContain(`${base}/sse  headers=X-Gateway-Key,X-Org`);
  expect(listOut).not.toContain(GATEWAY_SECRET);

  const api = anthropicServer((turn) => {
    if (turn === 1) {
      const command = [
        "tack mcp",
        "tack mcp rjson",
        `tack mcp rjson echo --json '{"text":"hi"}'`,
        `tack mcp rsse stream_echo --json '{"text":"stream"}'`,
        `tack mcp rdeny echo --json '{"text":"x"}'; echo "deny:$?"`,
        `tack mcp rask echo --json '{"text":"x"}'; echo "ask:$?"`,
      ].join("; ");
      return { stop_reason: "tool_use", content: [{ type: "tool_use", id: "t1", name: "bash", input: { command } }] };
    }
    return { stop_reason: "end_turn", content: [{ type: "text", text: "done" }] };
  });
  stops.push(api.stop);

  const r = await runCli(
    ["--provider", "claude-api", "--json", "-w", ws, "call remote mcp"],
    { ANTHROPIC_API_KEY: "test-key", ANTHROPIC_BASE_URL: api.url, TACK_CONFIG_DIR: config },
    ws,
  );
  expect(r.code).toBe(0);
  const log = outcomeOf(r).log as string;
  const entries = readLog(log);
  const raw = readFileSync(log, "utf8");
  const bash = entries.find((e) => e.event === "tool_exec" && e.name === "bash")!.output as string;

  expect(bash).toContain("json:hi:auth=Bearer [REDACTED:configured_secret]");
  expect(bash).toContain("sse:stream:hdr=[REDACTED:configured_secret]");
  expect(bash).toContain("deny:1");
  expect(bash).toContain("ask:1");
  expect(blockedHits).toBe(0);
  expect(raw).not.toContain(GATEWAY_SECRET);
  expect(raw).not.toContain(BEARER_SECRET);
  expect(raw).toContain("[REDACTED:configured_secret]");
  expect(seen.some((s) => s.rpcMethod === "tools/call" && s.sid === "sess-123" && s.headers["x-org"] === "tack")).toBe(true);
  expect(entries[0]!.mcp).toEqual(expect.arrayContaining([expect.objectContaining({ name: "rsse", url: `${base}/sse`, policy: "allow" })]));
  expect((await runCli(["verify", log], { TACK_CONFIG_DIR: config }, ws)).code).toBe(0);

  // Verify RemoteMcpServer.stop() sends DELETE with mcp-session-id deterministically in-process.
  const savedCfg = process.env.TACK_CONFIG_DIR;
  process.env.TACK_CONFIG_DIR = config;
  const log2 = new ExecutionLog(join(ws, ".harness", "runs", "r-del", "log"));
  const broker = new McpBroker({ rjson: loadMcpConfig(join(config, "mcp.json")).rjson! },
    { mode: "none", kind: null, workspace: ws, logDir: log2.dir, network: true }, log2);
  broker.start();
  try {
    expect(await mcpClientCli(["rjson", "echo", "--json", '{"text":"bye"}'], log2.path)).toBe(0);
  } finally {
    broker.stop();
    process.env.TACK_CONFIG_DIR = savedCfg;
  }
  const deadline = Date.now() + 500;
  while (!deletedSessions.includes("sess-123") && Date.now() < deadline) await Bun.sleep(10);
  expect(deletedSessions).toContain("sess-123");
}, 60_000);
