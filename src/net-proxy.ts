/**
 * The network allow-list. With `--allow-host`, the model's commands have no network except an HTTP(S)
 * proxy that Tack runs outside the sandbox. The proxy lets a connection through only to an allowed host
 * and logs every attempt. Tools that ignore the proxy settings get no network at all.
 *
 * macOS: the sandbox allows one local TCP port, the proxy's. Linux: the sandbox has its own network
 * namespace, so the proxy listens on a socket file, and `tack net-bridge` relays a port inside the
 * sandbox to it (see net-bridge.ts).
 */
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { connect, createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

const DEFAULT_PORTS = [80, 443];
const MAX_HEAD_BYTES = 64 * 1024;

/** Where the sandbox reaches the proxy: a TCP port on 127.0.0.1, and on Linux a socket file. */
export interface ProxyEndpoint {
  port: number;
  socket?: string;
}

export interface NetEvent {
  host: string;
  port: number;
  method: string;
  allowed: boolean;
  reason?: string;
}

/** A rule is a host (`registry.npmjs.org`), a wildcard (`*.pypi.org`, subdomains only) or an IP, with optional `:port`. */
export interface HostRule {
  host: string;
  wildcard: boolean;
  /** Undefined means 80 and 443. */
  port?: number;
}

export function parseHostRule(text: string): HostRule {
  const t = text.trim().toLowerCase().replace(/\.$/, "");
  const m = /^(\*\.)?([a-z0-9.-]+|\[[0-9a-f:.]+\])(?::(\d{1,5}))?$/.exec(t);
  const host = m?.[2]?.replace(/^\[|\]$/g, "");
  const port = m?.[3] ? Number(m[3]) : undefined;
  if (!m || !host || host.startsWith(".") || host.endsWith(".") || host.includes("..") || (port !== undefined && (port < 1 || port > 65535))) {
    throw new Error(`--allow-host: not a host name: ${text} (use a name like registry.npmjs.org, *.pypi.org or host:port)`);
  }
  if (m[1] && (isIP(host) || !host.includes("."))) throw new Error(`--allow-host: a wildcard needs a domain, like *.example.com: ${text}`);
  return { host, wildcard: !!m[1], port };
}

export function hostAllowed(rules: readonly HostRule[], host: string, port: number): boolean {
  const h = host.toLowerCase().replace(/\.$/, "").replace(/^\[|\]$/g, "");
  return rules.some((r) =>
    (r.wildcard ? h.endsWith("." + r.host) : h === r.host) && (r.port === undefined ? DEFAULT_PORTS.includes(port) : r.port === port));
}

/** Loopback, link-local (cloud metadata) and unspecified addresses: only reachable when listed as an IP. */
function isLocal(address: string): boolean {
  const a = address.toLowerCase();
  return /^(127\.|0\.|169\.254\.)/.test(a) || a === "::1" || a === "::" || a.startsWith("fe80:") || /^::ffff:(127\.|169\.254\.|0\.)/.test(a);
}

/** Checks a destination: on the list, and not secretly local through DNS. Returns the address to connect to. */
async function admit(rules: readonly HostRule[], host: string, port: number): Promise<{ address?: string; reason?: string }> {
  if (!hostAllowed(rules, host, port)) return { reason: "not on the allow-list" };
  const bare = host.replace(/^\[|\]$/g, "");
  if (isIP(bare)) return { address: bare }; // an IP the person listed by name
  try {
    const { address } = await lookup(bare);
    if (isLocal(address)) return { reason: `resolves to a local address (${address}); list the IP to allow it` };
    return { address };
  } catch {
    return { reason: "DNS lookup failed" };
  }
}

/** Splits `host:port` (with [IPv6] support). */
function splitHostPort(text: string, defaultPort: number): { host: string; port: number } | null {
  const m = /^(\[[^\]]+\]|[^:]+)(?::(\d{1,5}))?$/.exec(text);
  if (!m?.[1]) return null;
  return { host: m[1], port: m[2] ? Number(m[2]) : defaultPort };
}

function refuse(client: Socket, status: string, why: string): void {
  const body = `Tack network allow-list: ${why}\n`;
  client.end(`HTTP/1.1 ${status}\r\nContent-Type: text/plain\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`);
}

export class NetProxy {
  private readonly tcp: Server;
  private unix?: Server;
  private socketDir?: string;

  constructor(private readonly rules: readonly HostRule[], private readonly onEvent: (e: NetEvent) => void) {
    this.tcp = createServer((c) => this.handle(c));
  }

  /** Starts listening on 127.0.0.1, and on a socket file too when `withSocket` (Linux). */
  async start(withSocket: boolean): Promise<ProxyEndpoint> {
    await new Promise<void>((ok, fail) => this.tcp.once("error", fail).listen(0, "127.0.0.1", ok));
    const port = (this.tcp.address() as { port: number }).port;
    if (!withSocket) return { port };
    // A short path: socket paths are limited to about 100 bytes. Only this user can reach it.
    this.socketDir = mkdtempSync(join(tmpdir(), "tack-net-"));
    chmodSync(this.socketDir, 0o700);
    const socket = join(this.socketDir, "proxy.sock");
    this.unix = createServer((c) => this.handle(c));
    await new Promise<void>((ok, fail) => this.unix!.once("error", fail).listen(socket, ok));
    return { port, socket };
  }

  stop(): void {
    this.tcp.close();
    this.unix?.close();
    if (this.socketDir) rmSync(this.socketDir, { recursive: true, force: true });
  }

  private handle(client: Socket): void {
    client.on("error", () => client.destroy());
    let head = Buffer.alloc(0);
    const onData = (chunk: Buffer) => {
      head = Buffer.concat([head, chunk]);
      const end = head.indexOf("\r\n\r\n");
      if (end < 0) {
        if (head.length > MAX_HEAD_BYTES) refuse(client, "431 Request Header Fields Too Large", "request head too large");
        return;
      }
      client.off("data", onData);
      client.pause();
      void this.route(client, head.subarray(0, end + 4), head.subarray(end + 4));
    };
    client.on("data", onData);
  }

  private async route(client: Socket, head: Buffer, rest: Buffer): Promise<void> {
    const lines = head.toString("latin1").split("\r\n");
    const [method, target, version] = (lines[0] ?? "").split(" ");
    if (!method || !target || !version?.startsWith("HTTP/")) return refuse(client, "400 Bad Request", "not an HTTP proxy request");

    if (method === "CONNECT") {
      const dest = splitHostPort(target, 443);
      if (!dest) return refuse(client, "400 Bad Request", `bad CONNECT target ${target}`);
      const verdict = await admit(this.rules, dest.host, dest.port);
      this.onEvent({ host: dest.host, port: dest.port, method, allowed: !verdict.reason, reason: verdict.reason });
      if (verdict.reason) return refuse(client, "403 Forbidden", `${dest.host}:${dest.port} ${verdict.reason}`);
      return this.tunnel(client, verdict.address!, dest.port, rest, "HTTP/1.1 200 Connection Established\r\n\r\n");
    }

    let url: URL;
    try { url = new URL(target); } catch { return refuse(client, "400 Bad Request", "use the proxy with an absolute http:// URL"); }
    if (url.protocol !== "http:") return refuse(client, "400 Bad Request", `${url.protocol} goes through CONNECT`);
    const port = url.port ? Number(url.port) : 80;
    const verdict = await admit(this.rules, url.hostname, port);
    this.onEvent({ host: url.hostname, port, method, allowed: !verdict.reason, reason: verdict.reason });
    if (verdict.reason) return refuse(client, "403 Forbidden", `${url.hostname}:${port} ${verdict.reason}`);
    // Origin form, no proxy headers, and one request per connection so a second can't skip the check.
    const headers = lines.slice(1).filter((l) => l && !/^(proxy-[a-z-]+|connection|keep-alive):/i.test(l));
    const forwarded = [`${method} ${url.pathname}${url.search} ${version}`, ...headers, "Connection: close", "", ""].join("\r\n");
    return this.tunnel(client, verdict.address!, port, Buffer.concat([Buffer.from(forwarded, "latin1"), rest]));
  }

  /** Connects to the admitted address (never re-resolving the name) and joins the two sockets. */
  private tunnel(client: Socket, address: string, port: number, first: Buffer, reply?: string): void {
    const upstream = connect({ host: address, port });
    upstream.on("error", () => {
      if (reply && !client.destroyed) refuse(client, "502 Bad Gateway", "could not connect");
      else client.destroy();
    });
    upstream.once("connect", () => {
      if (reply) client.write(reply);
      if (first.length) upstream.write(first);
      client.pipe(upstream);
      upstream.pipe(client);
      client.resume();
    });
    client.on("close", () => upstream.destroy());
    upstream.on("close", () => client.destroy());
  }
}
