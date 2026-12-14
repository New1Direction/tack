import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { runLiveMcpCheck } from "../scripts/live-mcp-check.ts";
import { tmpWorkspace } from "./helpers.ts";
import { hasSandbox } from "./host.ts";

const ECHO_SERVER = `
const send = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
let buf = "";
process.stdin.setEncoding("utf8").on("data", (chunk) => {
  buf += chunk;
  let nl;
  while ((nl = buf.indexOf("\\n")) >= 0) {
    const msg = JSON.parse(buf.slice(0, nl));
    buf = buf.slice(nl + 1);
    if (msg.method === "initialize") {
      send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "echo-check", version: "1" } } });
    } else if (msg.method === "tools/list") {
      send({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "echo", description: "Echo message", inputSchema: { type: "object", properties: { message: { type: "string" } } } }] } });
    } else if (msg.method === "tools/call") {
      send({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "echo: " + msg.params.arguments.message }] } });
    }
  }
});
`;

test.skipIf(!hasSandbox)("runLiveMcpCheck discovers tools, executes echo, and verifies the sealed log", async () => {
  const dir = tmpWorkspace("tack-live-mcp-test-");
  const script = join(dir, "server.js");
  writeFileSync(script, ECHO_SERVER);
  const res = await runLiveMcpCheck({
    command: [process.execPath, script],
    tool: "echo",
    json: '{"message":"smoke-ok"}',
    expect: "echo: smoke-ok",
    network: false,
    sandbox: "workspace",
    allowRead: [dir],
  });
  expect(res.toolsOutput).toContain("echo: Echo message");
  expect(res.callOutput.trim()).toBe("echo: smoke-ok");
  expect(res.mcpEvents).toBe(2);
  expect(res.verified).toBe(true);
});

test("scripts/live-mcp-check.ts prints help without modifying config", () => {
  const r = Bun.spawnSync([process.execPath, join(import.meta.dir, "../scripts/live-mcp-check.ts"), "--help"], {
    stdout: "pipe",
    stderr: "pipe",
  });
  expect(r.exitCode).toBe(0);
  expect(r.stdout.toString()).toContain("--tool NAME");
});
