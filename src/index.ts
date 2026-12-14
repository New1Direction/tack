#!/usr/bin/env bun

export async function extensionCommand(...args: Parameters<typeof import("./cli.ts")["extensionCommand"]>) {
  return (await import("./cli.ts")).extensionCommand(...args);
}

export async function run(...args: Parameters<typeof import("./cli.ts")["run"]>) {
  return (await import("./cli.ts")).run(...args);
}

async function dispatch(): Promise<void> {
  const sub = Bun.argv[2];
  if (sub === "__file-worker") {
    const { runFileWorker } = await import("./file-tools.ts");
    await runFileWorker(Bun.argv.slice(3));
    return;
  }
  if (sub === "__file-tool") {
    const { FileTools } = await import("./file-tools.ts");
    const { name, arguments: args, pageLimit } = JSON.parse(await Bun.stdin.text());
    process.stdout.write(await new FileTools(process.cwd(), pageLimit).fileCall(name, args));
    return;
  }
  if (sub === "net-bridge") {
    const { netBridge } = await import("./net-bridge.ts");
    process.exitCode = await netBridge(Bun.argv.slice(3));
    return;
  }
  if (sub === "cut") {
    const { cutCommand } = await import("./cut.ts");
    process.stdout.write(cutCommand(Bun.argv.slice(3)));
    return;
  }
  if (sub === "secret") {
    if (process.env.TACK_LOG) throw new Error("manage secrets outside a run");
    const { secretCli } = await import("./secrets.ts");
    process.exitCode = await secretCli(Bun.argv.slice(3));
    return;
  }
  if (sub === "providers") {
    const { providersCli } = await import("./providers/custom.ts");
    process.exitCode = providersCli(Bun.argv.slice(3));
    return;
  }
  if (sub === "upgrade") {
    if (process.env.TACK_LOG) throw new Error("upgrade Tack outside a run");
    const { upgradeCli } = await import("./upgrade.ts");
    process.exitCode = await upgradeCli(Bun.argv.slice(3));
    return;
  }
  if (sub === "keygen") {
    if (process.env.TACK_LOG) throw new Error("generate signing keys outside a run");
    const { keygenCli } = await import("./attest.ts");
    process.exitCode = keygenCli(Bun.argv.slice(3));
    return;
  }
  if (sub === "mcp") {
    const rest = Bun.argv.slice(3);
    const { mcpClientCli, mcpConfigCli } = await import("./mcp.ts");
    if (process.env.TACK_LOG && !["add", "list", "remove"].includes(rest[0] ?? "")) {
      process.exitCode = await mcpClientCli(rest, process.env.TACK_LOG);
      return;
    }
    if (process.env.TACK_LOG) throw new Error("manage MCP servers outside a run");
    process.exitCode = mcpConfigCli(rest);
    return;
  }
  const { runCliMain } = await import("./cli.ts");
  await runCliMain();
}

if (import.meta.main) {
  dispatch().catch((e) => {
    process.stderr.write(`[harness] fatal: ${e instanceof Error ? e.message : String(e)}\n`);
    process.exit(1);
  });
}
