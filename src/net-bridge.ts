/**
 * Linux only, run inside the sandbox by Tack: `tack net-bridge <socket> <port> -- <command...>`.
 * The sandbox has its own network namespace with only loopback, so this listens on 127.0.0.1:<port>
 * there, relays each connection to the proxy's socket file, and runs the command. The proxy outside
 * decides what gets through; this only carries bytes.
 */
import { connect, createServer } from "node:net";
import { constants } from "node:os";

export async function netBridge(args: string[]): Promise<number> {
  const sep = args.indexOf("--");
  const [socket, portText] = args.slice(0, sep);
  const command = args.slice(sep + 1);
  const port = Number(portText);
  if (sep !== 2 || !socket || !Number.isInteger(port) || port < 1 || port > 65535 || !command.length) {
    throw new Error("usage: tack net-bridge <socket> <port> -- <command...>");
  }
  const server = createServer((client) => {
    const upstream = connect(socket);
    client.pipe(upstream);
    upstream.pipe(client);
    client.on("error", () => upstream.destroy());
    upstream.on("error", () => client.destroy());
  });
  await new Promise<void>((ok, fail) => server.once("error", fail).listen(port, "127.0.0.1", ok));
  const child = Bun.spawn(command, { stdio: ["inherit", "inherit", "inherit"] });
  const forward = (sig: NodeJS.Signals) => () => child.kill(sig);
  for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"] as const) process.on(sig, forward(sig));
  const code = await child.exited;
  server.close();
  if (child.signalCode) return 128 + (constants.signals[child.signalCode as keyof typeof constants.signals] ?? 0);
  return code;
}
