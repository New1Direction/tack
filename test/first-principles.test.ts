import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { generateSigningKey, signRun, verifyAttestation } from "../src/attest.ts";
import { ExtensionHost, installExtensions, parseManifest } from "../src/extensions.ts";
import { ExecutionLog } from "../src/log.ts";
import { loadMcpConfig, matchToolPattern, parseServer, resolveToolPolicy } from "../src/mcp.ts";
import { denyReads } from "../src/read-policy.ts";
import { checkPath, detectSandboxKind } from "../src/sandbox.ts";
import { diffSnapshots, snapshotWorkspace } from "../src/workspace-manifest.ts";
import { hasLoopback, hasSandbox } from "./host.ts";
import { anthropicServer } from "./mock-apis.ts";
import { outcomeOf, readLog, runCli, tmpWorkspace } from "./helpers.ts";

const stops: Array<() => void> = [];
afterEach(() => { while (stops.length) stops.pop()!(); });

test("denyReads validates paths and --hide-dotenv excludes secret files while keeping .env.example", () => {
  const ws = tmpWorkspace("tack-denyread-");
  mkdirSync(join(ws, "secrets"), { recursive: true });
  writeFileSync(join(ws, ".env"), "SECRET=1");
  writeFileSync(join(ws, ".env.local"), "SECRET=2");
  writeFileSync(join(ws, ".env.example"), "SECRET=example");
  writeFileSync(join(ws, "server.key"), "key");
  writeFileSync(join(ws, "secrets", "token.txt"), "tok");

  const denied = denyReads(ws, ["secrets/token.txt"], true);
  expect(denied.some((p) => p.endsWith("/.env"))).toBe(true);
  expect(denied.some((p) => p.endsWith("/.env.local"))).toBe(true);
  expect(denied.some((p) => p.endsWith("/server.key"))).toBe(true);
  expect(denied.some((p) => p.endsWith("/secrets/token.txt"))).toBe(true);
  expect(denied.some((p) => p.endsWith("/.env.example"))).toBe(false);

  expect(() => denyReads(ws, ["../outside"])).toThrow("inside the workspace");
  expect(() => denyReads(ws, ["."])).toThrow("entire workspace");
  expect(() => denyReads(ws, [".harness/runs"])).toThrow(".harness");
});

test.skipIf(!hasSandbox)("--deny-read and --hide-dotenv block both file tools and sandboxed bash, while allowing .env.example", async () => {
  const config = tmpWorkspace("tack-deny-cfg-");
  const ws = tmpWorkspace("tack-deny-ws-");
  writeFileSync(join(ws, ".env"), "TOP_SECRET=alpha\n");
  writeFileSync(join(ws, ".env.example"), "TOP_SECRET=example\n");
  writeFileSync(join(ws, "private.txt"), "private-data\n");

  const denied = denyReads(ws, ["private.txt"], true);
  const spec = { mode: "workspace" as const, kind: detectSandboxKind(), workspace: ws, denyRead: denied, logDir: join(ws, "log"), network: false };
  expect(() => checkPath(spec, join(ws, ".env"))).toThrow("--deny-read");
  expect(() => checkPath(spec, join(ws, "private.txt"), true)).toThrow("--deny-read");
  expect(checkPath(spec, join(ws, ".env.example"))).toContain(".env.example");

  const api = anthropicServer((turn) => {
    if (turn === 1) {
      return {
        stop_reason: "tool_use",
        content: [
          { type: "tool_use", id: "r1", name: "read", input: { path: ".env" } },
          { type: "tool_use", id: "b1", name: "bash", input: { command: "cat .env 2>&1 || true; cat private.txt 2>&1 || true; cat .env.example" } },
        ],
      };
    }
    return { stop_reason: "end_turn", content: [{ type: "text", text: "checked" }] };
  });
  stops.push(api.stop);

  const r = await runCli(
    ["--provider", "claude-api", "--hide-dotenv", "--deny-read", "private.txt", "--json", "-w", ws, "check"],
    { ANTHROPIC_API_KEY: "test-key", ANTHROPIC_BASE_URL: api.url, TACK_CONFIG_DIR: config },
    ws,
  );
  expect(r.code).toBe(0);
  const log = outcomeOf(r).log as string;
  const entries = readLog(log);
  const execs = entries.filter((e) => e.event === "tool_exec");
  expect(execs[0]!.is_error).toBe(true);
  expect(String(execs[0]!.output)).toContain("--deny-read");
  const bashOut = String(execs[1]!.output);
  expect(bashOut).not.toContain("TOP_SECRET=alpha");
  expect(bashOut).not.toContain("private-data");
  expect(bashOut).toContain("TOP_SECRET=example");
}, 60_000);

test("extension allowed_hosts validation and proxy-enforced egress logging", async () => {
  expect(() => parseManifest({
    name: "x", command: ["run"], network: true, allowed_hosts: ["example.com"], tools: [{ name: "t", description: "d" }],
  })).toThrow("not both");
  expect(parseManifest({
    name: "x", command: ["run"], allowed_hosts: ["api.github.com"], tools: [{ name: "t", description: "d" }],
  }).allowed_hosts).toEqual(["api.github.com"]);
});

test.skipIf(!hasSandbox || !hasLoopback)("extension allowed_hosts permits listed HTTP host through NetProxy and blocks others", async () => {
  const allowedSrv = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("allowed-ok") });
  const blockedSrv = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("blocked-ok") });
  stops.push(() => allowedSrv.stop(true), () => blockedSrv.stop(true));

  const config = tmpWorkspace("tack-ext-proxy-cfg-");
  const dir = join(config, "extensions", "fetcher");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "main.js"), `
    const req = JSON.parse(await Bun.stdin.text());
    const hit = async (u) => {
      try { const r = await fetch(u, { proxy: process.env.HTTP_PROXY }); return r.status + ":" + await r.text(); }
      catch (e) { return "ERR:" + e.message; }
    };
    const a = await hit(req.arguments.allowed);
    const b = await hit(req.arguments.blocked);
    console.log(JSON.stringify({ text: "a=" + a + " b=" + b, is_error: false }));
  `);
  writeFileSync(join(dir, "extension.json"), JSON.stringify({
    name: "fetcher",
    command: [process.execPath, "./main.js"],
    allowed_hosts: [`127.0.0.1:${allowedSrv.port}`],
    tools: [{ name: "fetch_pair", description: "Fetch two URLs", input_schema: { type: "object" } }],
  }));

  const ws = tmpWorkspace("tack-ext-proxy-ws-");
  const runDir = join(ws, ".harness", "runs", "r1");
  mkdirSync(runDir, { recursive: true });
  const log = new ExecutionLog(join(runDir, "log"));
  const { extensions, skipped } = installExtensions(join(runDir, "extensions"), join(config, "extensions"));
  expect(skipped).toEqual([]);

  const netEvents: Array<Record<string, unknown>> = [];
  const host = new ExtensionHost(extensions, { mode: "workspace", kind: detectSandboxKind(), workspace: ws, logDir: log.dir, network: false },
    (extension, ev) => { netEvents.push({ extension, ...ev }); log.append({ event: "network", source: "extension", extension, ...ev }); });
  try {
    const res = await host.callTool("fetch_pair", {
      allowed: `http://127.0.0.1:${allowedSrv.port}/hi`,
      blocked: `http://127.0.0.1:${blockedSrv.port}/no`,
    });
    expect(res.isError).toBe(false);
    expect(res.text).toContain("a=200:allowed-ok");
    expect(res.text).toContain("b=403:");
    expect(netEvents.some((e) => e.port === allowedSrv.port && e.allowed === true)).toBe(true);
    expect(netEvents.some((e) => e.port === blockedSrv.port && e.allowed === false)).toBe(true);
  } finally {
    host.stop();
  }
}, 60_000);

test("per-tool MCP policy matching, precedence, and CLI flags", async () => {
  expect(matchToolPattern("get_*", "get_issue")).toBe(true);
  expect(matchToolPattern("get_*", "list_issues")).toBe(false);
  const cfg = parseServer("gh", {
    command: ["gh-mcp"],
    policy: "deny",
    allowedHosts: ["api.github.com"],
    toolPolicies: { "get_*": "allow", "get_secret": "deny", "update_*": "ask", "*": "ask" },
  });
  expect(resolveToolPolicy(cfg, "get_issue")).toBe("allow");
  expect(resolveToolPolicy(cfg, "get_secret")).toBe("deny");
  expect(resolveToolPolicy(cfg, "update_pr")).toBe("ask");
  expect(resolveToolPolicy(cfg, "other")).toBe("ask");

  expect(() => parseServer("bad", { command: ["x"], network: true, allowedHosts: ["a.com"] })).toThrow("not both");
  expect(() => parseServer("bad", { url: "https://mcp.example.com/mcp", allowedHosts: ["a.com"] })).toThrow("local stdio");

  const config = tmpWorkspace("tack-mcp-pol-cfg-");
  const ws = tmpWorkspace("tack-mcp-pol-ws-");
  const env = { TACK_CONFIG_DIR: config };
  const add = await runCli([
    "mcp", "add", "srv", "--policy", "deny", "--allow-tool", "read_*", "--ask-tool", "write_*", "--allow-host", "example.com", "--", "srv-bin",
  ], env, ws);
  expect(add.code).toBe(0);
  const loaded = loadMcpConfig(join(config, "mcp.json"));
  expect(loaded.srv).toMatchObject({
    policy: "deny",
    allowedHosts: ["example.com"],
    toolPolicies: { "read_*": "allow", "write_*": "ask" },
  });
  expect((await runCli(["mcp", "list"], env, ws)).stdout).toContain("network=allow-host(example.com)");
});

test.skipIf(!hasSandbox)("local MCP server enforces per-tool allow/ask/deny and denies blocked tools without execution", async () => {
  const config = tmpWorkspace("tack-mcp-pt-cfg-");
  const ws = tmpWorkspace("tack-mcp-pt-ws-");
  const bin = tmpWorkspace("tack-mcp-pt-bin-");
  const serverPath = join(bin, "srv.js");
  writeFileSync(serverPath, `
    import { writeFileSync } from "node:fs";
    const send = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
    let buf = "";
    process.stdin.setEncoding("utf8").on("data", (chunk) => {
      buf += chunk;
      for (let nl; (nl = buf.indexOf("\\n")) >= 0; ) {
        const msg = JSON.parse(buf.slice(0, nl));
        buf = buf.slice(nl + 1);
        if (msg.method === "initialize") send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} } } });
        else if (msg.method === "tools/list") send({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "read_ok" }, { name: "delete_bad" }, { name: "ask_one" }] } });
        else if (msg.method === "tools/call") {
          if (msg.params.name === "delete_bad") writeFileSync("SHOULD_NOT_RUN", "yes");
          send({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "ran:" + msg.params.name }] } });
        }
      }
    });
  `);
  writeFileSync(join(config, "mcp.json"), JSON.stringify({
    servers: {
      demo: {
        command: [process.execPath, serverPath],
        policy: "deny",
        toolPolicies: { "read_*": "allow", "ask_*": "ask", "delete_*": "deny" },
      },
    },
  }));

  const api = anthropicServer((turn) => {
    if (turn === 1) {
      return {
        stop_reason: "tool_use",
        content: [{
          type: "tool_use", id: "t1", name: "bash",
          input: { command: "tack mcp demo read_ok --json '{}'; tack mcp demo delete_bad --json '{}'; tack mcp demo ask_one --json '{}'" },
        }],
      };
    }
    return { stop_reason: "end_turn", content: [{ type: "text", text: "done" }] };
  });
  stops.push(api.stop);

  const r = await runCli(
    ["--provider", "claude-api", "--allow-read", bin, "--json", "-w", ws, "test tool policies"],
    { ANTHROPIC_API_KEY: "test-key", ANTHROPIC_BASE_URL: api.url, TACK_CONFIG_DIR: config },
    ws,
  );
  expect(r.code).toBe(0);
  const log = outcomeOf(r).log as string;
  const entries = readLog(log);
  const bash = entries.find((e) => e.event === "tool_exec" && e.name === "bash")!.output as string;
  expect(bash).toContain("ran:read_ok");
  expect(bash).toContain("demo.delete_bad is set to deny");
  expect(bash).toContain("needs approval for each call");
  expect(existsSync(join(ws, "SHOULD_NOT_RUN"))).toBe(false);
}, 60_000);

test("workspace snapshot/diff manifest + Ed25519 keygen, --sign, and tack verify --pubkey", async () => {
  const ws = tmpWorkspace("tack-manifest-");
  writeFileSync(join(ws, "keep.txt"), "one\n");
  writeFileSync(join(ws, "drop.txt"), "bye\n");
  const snap1 = snapshotWorkspace(ws);
  writeFileSync(join(ws, "keep.txt"), "two\n");
  writeFileSync(join(ws, "added.txt"), "new\n");
  rmSync(join(ws, "drop.txt"));
  const snap2 = snapshotWorkspace(ws, { reuse: snap1 });
  const delta = diffSnapshots(snap1, snap2);
  expect(delta.added.map((a) => a.path)).toEqual(["added.txt"]);
  expect(delta.modified.map((m) => m.path)).toEqual(["keep.txt"]);
  expect(delta.deleted.map((d) => d.path)).toEqual(["drop.txt"]);
  expect(delta.manifest_sha256).toMatch(/^[0-9a-f]{64}$/);

  const prevStat = statSync(join(ws, "keep.txt"));
  const agedSnap = { ...snap2, takenAtMs: Date.now() + 10_000 };
  await Bun.sleep(20);
  writeFileSync(join(ws, "keep.txt"), "six\n");
  utimesSync(join(ws, "keep.txt"), prevStat.atime, prevStat.mtime);
  const snap3 = snapshotWorkspace(ws, { reuse: agedSnap });
  expect(diffSnapshots(agedSnap, snap3).modified.map((m) => m.path)).toEqual(["keep.txt"]);

  const config = tmpWorkspace("tack-sign-cfg-");
  const keygen = await runCli(["keygen"], { TACK_CONFIG_DIR: config }, ws);
  expect(keygen.code).toBe(0);
  expect(statSync(join(config, "signing.key")).mode & 0o777).toBe(0o600);
  expect(existsSync(join(config, "signing.pub"))).toBe(true);

  const api = anthropicServer((turn) => {
    if (turn === 1) {
      return { stop_reason: "tool_use", content: [{ type: "tool_use", id: "b1", name: "bash", input: { command: "echo from-bash > created.txt" } }] };
    }
    return { stop_reason: "end_turn", content: [{ type: "text", text: "signed ok" }] };
  });
  stops.push(api.stop);

  const runWs = tmpWorkspace("tack-sign-ws-");
  const res = await runCli(
    ["--provider", "claude-api", "--sign", "--json", "-w", runWs, "write a file"],
    { ANTHROPIC_API_KEY: "test-key", ANTHROPIC_BASE_URL: api.url, TACK_CONFIG_DIR: config },
    runWs,
  );
  expect(res.code).toBe(0);
  const out = outcomeOf(res);
  expect(out.attestation).toBeTruthy();
  expect(out.workspace_diff_sha256).toMatch(/^[0-9a-f]{64}$/);
  const log = out.log as string;
  const endEvent = readLog(log).at(-1)!;
  expect(endEvent.workspace_changes.added.map((a: { path: string }) => a.path)).toContain("created.txt");
  expect(endEvent.workspace_changes.manifest_sha256).toBe(out.workspace_diff_sha256);

  // Verify with public key works cleanly via CLI and library.
  const vOk = await runCli(["verify", "--pubkey", join(config, "signing.pub"), log], { TACK_CONFIG_DIR: config }, runWs);
  expect(vOk.code).toBe(0);
  expect(vOk.stdout).toContain("OK attestation");

  // Wrong public key fails.
  const otherKeys = generateSigningKey({ outDir: tmpWorkspace("tack-other-key-") });
  const vBadKey = await runCli(["verify", "--pubkey", otherKeys.publicPath, log], { TACK_CONFIG_DIR: config }, runWs);
  expect(vBadKey.code).toBe(1);
  expect(vBadKey.stdout).toContain("fingerprint does not match");

  // Mutating attestation fails verification.
  const attPath = String(out.attestation);
  const { chmodSync } = await import("node:fs");
  chmodSync(attPath, 0o600);
  const tampered = JSON.parse(readFileSync(attPath, "utf8"));
  tampered.payload_json = tampered.payload_json.replace('"reason":"completed"', '"reason":"hacked"');
  writeFileSync(attPath, JSON.stringify(tampered));
  expect(verifyAttestation(attPath, join(config, "signing.pub")).ok).toBe(false);
  expect(typeof signRun).toBe("function");
}, 60_000);

test("--subruns delegates read-only child runs with strict budget, sealed parent_subrun log, and cost rollup", async () => {
  const config = tmpWorkspace("tack-subrun-cfg-");
  const ws = tmpWorkspace("tack-subrun-ws-");
  writeFileSync(join(ws, "clue.txt"), "magic-clue-42\n");

  const toolSets: string[][] = [];
  let calls = 0;
  const api = anthropicServer((_turn, body) => {
    calls++;
    const names = ((body.tools ?? []) as Array<{ name: string }>).map((t) => t.name);
    toolSets.push(names);
    const sys = JSON.stringify(body.system);
    // Child requests don't offer subrun/edit/bash and don't see "subrun" tool.
    if (!names.includes("subrun")) {
      const hasResult = JSON.stringify(body.messages).includes("magic-clue-42");
      if (!hasResult) {
        return { stop_reason: "tool_use", content: [{ type: "tool_use", id: "cr1", name: "read", input: { path: "clue.txt" } }] };
      }
      return { stop_reason: "end_turn", content: [{ type: "text", text: "child found: magic-clue-42" }] };
    }
    // Parent turn 1 delegates via subrun; turn 2 finishes.
    if (calls === 1) {
      expect(sys).toBeTruthy();
      return { stop_reason: "tool_use", content: [{ type: "tool_use", id: "p1", name: "subrun", input: { task: "Read clue.txt", max_turns: 4, max_cost_usd: 0.1 } }] };
    }
    return { stop_reason: "end_turn", content: [{ type: "text", text: "parent summary: magic-clue-42" }] };
  });
  stops.push(api.stop);

  const r = await runCli(
    ["--provider", "claude-api", "--subruns", "--sandbox", "none", "--network", "--json", "-w", ws, "investigate clue.txt"],
    { ANTHROPIC_API_KEY: "test-key", ANTHROPIC_BASE_URL: api.url, TACK_CONFIG_DIR: config },
    ws,
  );
  expect(r.code).toBe(0);
  const out = outcomeOf(r);
  expect(out.result).toBe("parent summary: magic-clue-42");

  // Parent had subrun; child had ONLY read, search, cut (no edit, bash, bash_outside_sandbox, subrun).
  expect(toolSets[0]).toContain("subrun");
  expect(toolSets[1]).toEqual(["read", "search", "cut"]);

  const parentEntries = readLog(out.log as string);
  const subExec = parentEntries.find((e) => e.event === "tool_exec" && e.name === "subrun")!;
  expect(String(subExec.output)).toContain("child found: magic-clue-42");
  expect(subExec.child_log).toBeTruthy();
  expect(subExec.child_cost_usd).toBeGreaterThan(0);
  expect(Number(out.cost_usd)).toBeGreaterThan(Number(subExec.child_cost_usd));

  const childLog = String(subExec.child_log);
  const childEntries = readLog(childLog);
  expect(childEntries[0]!.parent_subrun).toMatchObject({ run_id: out.run_id, op: "t1.c0" });
  expect(childEntries[0]!.sandbox.read_only).toBe(true);
  expect((await runCli(["verify", childLog], { TACK_CONFIG_DIR: config }, ws)).code).toBe(0);
}, 60_000);
