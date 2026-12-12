import { afterAll, beforeAll, expect, test } from "bun:test";
import { hasLoopback } from "./host.ts";
import { connect } from "node:net";
import { hostAllowed, NetProxy, parseHostRule, type NetEvent } from "../src/net-proxy.ts";

test("allow-list rules: exact hosts, subdomain wildcards, ports", () => {
  const rules = ["registry.npmjs.org", "*.pypi.org", "example.com:8443", "10.1.2.3"].map(parseHostRule);
  expect(hostAllowed(rules, "registry.npmjs.org", 443)).toBe(true);
  expect(hostAllowed(rules, "REGISTRY.npmjs.org.", 80)).toBe(true);
  expect(hostAllowed(rules, "registry.npmjs.org", 22)).toBe(false);
  expect(hostAllowed(rules, "evil-registry.npmjs.org", 443)).toBe(false);
  expect(hostAllowed(rules, "registry.npmjs.org.evil.com", 443)).toBe(false);
  expect(hostAllowed(rules, "files.pypi.org", 443)).toBe(true);
  expect(hostAllowed(rules, "pypi.org", 443)).toBe(false);
  expect(hostAllowed(rules, "notpypi.org", 443)).toBe(false);
  expect(hostAllowed(rules, "example.com", 8443)).toBe(true);
  expect(hostAllowed(rules, "example.com", 443)).toBe(false);
  expect(hostAllowed(rules, "10.1.2.3", 443)).toBe(true);
  for (const bad of ["", "*", "*.com", "http://x.com", "a..b", "x.com:99999", "x.com/path", "*.10.1.2.3"]) {
    expect(() => parseHostRule(bad)).toThrow();
  }
});

// A local upstream, listed by IP (local addresses are only allowed that way).
const proxyTest = test.skipIf(!hasLoopback);
const events: NetEvent[] = [];
let upstreamPort: number, endpoint: Awaited<ReturnType<NetProxy["start"]>>;
let upstream: ReturnType<typeof Bun.serve> | undefined, proxy: NetProxy | undefined;
beforeAll(async () => {
  if (!hasLoopback) return;
  upstream = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (r) => new Response(`upstream saw ${new URL(r.url).pathname}`) });
  upstreamPort = upstream.port!;
  proxy = new NetProxy(["127.0.0.1:" + upstreamPort, "localhost:" + upstreamPort].map(parseHostRule), (e) => events.push(e));
  endpoint = await proxy.start(false);
});
afterAll(() => { proxy?.stop(); upstream?.stop(); });

/** Sends raw bytes to the proxy and returns everything it answers. */
function raw(request: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const s = connect(endpoint.port, "127.0.0.1", () => s.write(request));
    let out = "";
    s.on("data", (d) => {
      out += d.toString();
      if (out.startsWith("HTTP/1.1 200 Connection Established\r\n\r\n") && !out.includes("upstream")) {
        s.write(`GET /tunneled HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`);
      }
    });
    s.on("end", () => resolve(out));
    s.on("error", reject);
  });
}

proxyTest("plain HTTP to an allowed host goes through; the request is rewritten to origin form", async () => {
  const r = await raw(`GET http://127.0.0.1:${upstreamPort}/hello?x=1 HTTP/1.1\r\nHost: 127.0.0.1\r\nProxy-Authorization: x\r\n\r\n`);
  expect(r).toContain("200 OK");
  expect(r).toContain("upstream saw /hello");
});

proxyTest("CONNECT to an allowed host opens a tunnel", async () => {
  const r = await raw(`CONNECT 127.0.0.1:${upstreamPort} HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n`);
  expect(r).toContain("200 Connection Established");
  expect(r).toContain("upstream saw /tunneled");
});

proxyTest("hosts not on the list, other ports and names that resolve to local addresses are refused and logged", async () => {
  events.length = 0;
  expect(await raw(`CONNECT example.invalid:443 HTTP/1.1\r\n\r\n`)).toContain("403 Forbidden");
  expect(await raw(`CONNECT 127.0.0.1:${upstreamPort + 1} HTTP/1.1\r\n\r\n`)).toContain("not on the allow-list");
  // localhost is listed by name, but it resolves to a loopback address: refused (DNS-rebinding guard).
  expect(await raw(`GET http://localhost:${upstreamPort}/ HTTP/1.1\r\n\r\n`)).toContain("resolves to a local address");
  expect(await raw(`GET https://127.0.0.1/ HTTP/1.1\r\n\r\n`)).toContain("400 Bad Request");
  expect(events.map((e) => [e.host, e.allowed])).toEqual([["example.invalid", false], ["127.0.0.1", false], ["localhost", false]]);
});

proxyTest("a socket-file endpoint works too (what Linux uses)", async () => {
  const p = new NetProxy([parseHostRule("127.0.0.1:" + upstreamPort)], () => {});
  const ep = await p.start(true);
  try {
    expect(ep.socket).toBeTruthy();
    const r = await new Promise<string>((resolve) => {
      const s = connect(ep.socket!, () => s.write(`GET http://127.0.0.1:${upstreamPort}/via-socket HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n`));
      let out = "";
      s.on("data", (d) => { out += d; });
      s.on("end", () => resolve(out));
    });
    expect(r).toContain("upstream saw /via-socket");
  } finally {
    p.stop();
  }
});
