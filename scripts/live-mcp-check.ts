/**
 * Live smoke check for Tack's MCP broker (`McpBroker` + `mcpClientCli`) against a published MCP server
 * (default: `@modelcontextprotocol/server-everything` from npm) or any custom server command after `--`.
 *
 *   bun scripts/live-mcp-check.ts
 *   bun scripts/live-mcp-check.ts --tool echo --json '{"message":"hi"}' --expect hi -- node /path/to/server.js
 *
 * Runs the server inside Tack's MCP sandbox, discovers tools, executes a tool call, seals the execution log,
 * verifies the hash chain and receipt, and cleans up all temporary files.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ExecutionLog } from "../src/log.ts";
import { McpBroker, mcpClientCli, type McpServerConfig } from "../src/mcp.ts";
import { canonical } from "../src/paths.ts";
import { detectSandboxKind } from "../src/sandbox.ts";

export interface LiveMcpCheckOptions {
  command?: string[];
  tool?: string;
  json?: string;
  expect?: string;
  network?: boolean;
  sandbox?: "workspace" | "none";
  allowRead?: string[];
}

export interface LiveMcpCheckResult {
  toolsOutput: string;
  callOutput: string;
  mcpEvents: number;
  verified: boolean;
}

function captureOutput(fn: () => Promise<number>): Promise<{ code: number; stdout: string; stderr: string }> {
  const origOut = process.stdout.write.bind(process.stdout);
  const origErr = process.stderr.write.bind(process.stderr);
  let stdout = "";
  let stderr = "";
  process.stdout.write = ((chunk: string | Uint8Array) => {
    stdout += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
    return true;
  }) as typeof process.stdout.write;
  process.stderr.write = ((chunk: string | Uint8Array) => {
    stderr += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
    return true;
  }) as typeof process.stderr.write;
  return fn()
    .then((code) => ({ code, stdout, stderr }))
    .finally(() => {
      process.stdout.write = origOut;
      process.stderr.write = origErr;
    });
}

function preparePublishedServer(pkgDir: string): string[] {
  mkdirSync(pkgDir, { recursive: true });
  writeFileSync(join(pkgDir, "package.json"), JSON.stringify({ name: "tack-mcp-smoke", private: true }) + "\n");
  const install = Bun.spawnSync([process.execPath, "add", "--silent", "@modelcontextprotocol/server-everything"], {
    cwd: pkgDir,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (install.exitCode !== 0) {
    throw new Error(`failed to install @modelcontextprotocol/server-everything: ${install.stderr.toString() || install.stdout.toString()}`);
  }
  const modDir = join(pkgDir, "node_modules", "@modelcontextprotocol", "server-everything");
  const pkg = JSON.parse(readFileSync(join(modDir, "package.json"), "utf8")) as {
    bin?: string | Record<string, string>;
    main?: string;
  };
  const rel = typeof pkg.bin === "string" ? pkg.bin
    : pkg.bin ? Object.values(pkg.bin)[0]! : (pkg.main ?? "dist/index.js");
  const entry = join(modDir, rel);
  if (!existsSync(entry)) throw new Error(`missing entrypoint at ${entry}`);
  return [process.execPath, "run", entry, "stdio"];
}

export async function runLiveMcpCheck(opts: LiveMcpCheckOptions = {}): Promise<LiveMcpCheckResult> {
  const root = mkdtempSync(join(tmpdir(), "tack-live-mcp-"));
  const ws = join(root, "ws");
  const receipts = join(root, "receipts");
  const pkgDir = join(root, "mcp-pkg");
  const extraRead = [...(opts.allowRead ?? [])];
  const command = opts.command?.length
    ? opts.command
    : (() => {
        const cmd = preparePublishedServer(pkgDir);
        extraRead.push(pkgDir);
        return cmd;
      })();
  const tool = opts.tool ?? "echo";
  const json = opts.json ?? '{"message":"tack-mcp-live"}';
  const expected = opts.expect ?? "tack-mcp-live";
  const network = opts.network ?? false;
  const kind = detectSandboxKind();
  const mode = opts.sandbox === "none" || !kind ? "none" : "workspace";

  const log = new ExecutionLog(join(ws, ".harness", "runs", "mcp-live", "log"));
  log.append({ event: "run_start", workspace: ws, mode, provider: "live-mcp-check" });

  const configs: Record<string, McpServerConfig> = {
    srv: {
      command,
      description: "Live MCP smoke check server",
      network,
      policy: "allow",
      secrets: [],
    },
  };
  const broker = new McpBroker(
    configs,
    { mode, kind, workspace: ws, allowRead: extraRead.map((p) => canonical(p)), logDir: log.dir, network },
    log,
  );
  broker.start();
  try {
    const listed = await captureOutput(() => mcpClientCli(["srv"], log.path));
    if (listed.code !== 0) {
      throw new Error(`MCP tools/list failed (${listed.code}): ${listed.stderr || listed.stdout}`);
    }
    if (!listed.stdout.includes(`${tool}:`)) {
      throw new Error(`Tool "${tool}" not listed by server:\n${listed.stdout}`);
    }

    const called = await captureOutput(() => mcpClientCli(["srv", tool, "--json", json], log.path));
    if (called.code !== 0) {
      throw new Error(`MCP tool "${tool}" failed (${called.code}): ${called.stderr || called.stdout}`);
    }
    if (expected && !called.stdout.includes(expected)) {
      throw new Error(`Expected "${expected}" in tool output, got:\n${called.stdout}`);
    }

    broker.stop();
    log.append({ event: "run_end", reason: "completed", status: "done" });
    log.seal(receipts);
    const verification = ExecutionLog.verifyFile(log.path, { store: receipts });
    if (!verification.ok) {
      throw new Error(`ExecutionLog verification failed: ${verification.error}`);
    }
    const events = readFileSync(log.path, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    const mcpEvents = events.filter((e) => e.event === "mcp_call").length;
    if (mcpEvents < 2) {
      throw new Error(`Expected >= 2 mcp_call events in log, got ${mcpEvents}`);
    }
    return {
      toolsOutput: listed.stdout,
      callOutput: called.stdout,
      mcpEvents,
      verified: verification.ok,
    };
  } finally {
    broker.stop();
    rmSync(root, { recursive: true, force: true });
  }
}

async function main(): Promise<number> {
  const args = Bun.argv.slice(2);
  const dash = args.indexOf("--");
  const flags = dash >= 0 ? args.slice(0, dash) : args;
  const command = dash >= 0 ? args.slice(dash + 1) : undefined;
  const opts: LiveMcpCheckOptions = { ...(command?.length ? { command } : {}) };
  for (let i = 0; i < flags.length; i++) {
    const f = flags[i]!;
    if (f === "--tool") opts.tool = flags[++i];
    else if (f === "--json") opts.json = flags[++i];
    else if (f === "--expect") opts.expect = flags[++i];
    else if (f === "--network") opts.network = true;
    else if (f === "--no-network") opts.network = false;
    else if (f === "--sandbox") {
      const mode = flags[++i];
      if (mode !== "workspace" && mode !== "none") {
        console.error("--sandbox must be workspace or none");
        return 2;
      }
      opts.sandbox = mode;
    } else if (f === "-h" || f === "--help") {
      console.log("Usage: bun scripts/live-mcp-check.ts [--tool NAME] [--json ARGS] [--expect SUBSTR] [--network|--no-network] [--sandbox workspace|none] [-- <command> [args...]]");
      return 0;
    } else {
      console.error(`Unknown flag: ${f}`);
      return 2;
    }
  }
  const r = await runLiveMcpCheck(opts);
  console.log(`PASS    live-mcp-check   ${r.mcpEvents} logged calls, log sealed & verified, output=${r.callOutput.trim()}`);
  return 0;
}

if (import.meta.main) {
  main().catch((e) => {
    console.error(`FAIL    live-mcp-check   ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  });
}
