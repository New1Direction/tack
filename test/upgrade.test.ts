import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { compareSemver, isCompiledBinary, parseSha256Sums, platformAsset, runUpgrade, verifySha256 } from "../src/upgrade.ts";
import { runCli, tmpWorkspace } from "./helpers.ts";

const stops: Array<() => void> = [];
afterEach(() => { while (stops.length) stops.pop()!(); });

test("platformAsset, compareSemver, parseSha256Sums, verifySha256 and isCompiledBinary work cleanly", () => {
  expect(platformAsset("darwin", "arm64")).toBe("tack-darwin-arm64");
  expect(platformAsset("darwin", "x64")).toBe("tack-darwin-x64");
  expect(platformAsset("linux", "x86_64")).toBe("tack-linux-x64");
  expect(platformAsset("linux", "aarch64")).toBe("tack-linux-arm64");
  expect(() => platformAsset("win32", "x64")).toThrow("unsupported platform");

  expect(compareSemver("0.9.0", "0.10.0")).toBe(-1);
  expect(compareSemver("v0.9.0", "0.9.0")).toBe(0);
  expect(compareSemver("1.0.0", "1.0.0-rc1")).toBe(1);

  const bytes = new TextEncoder().encode("hello tack binary");
  const digest = createHash("sha256").update(bytes).digest("hex");
  const sums = parseSha256Sums(`${digest}  tack-linux-x64\n${"0".repeat(64)} *dist/tack-darwin-arm64\n`);
  expect(sums.get("tack-linux-x64")).toBe(digest);
  expect(sums.get("tack-darwin-arm64")).toBe("0".repeat(64));
  expect(verifySha256(bytes, digest)).toBe(true);
  expect(verifySha256(bytes, "f".repeat(64))).toBe(false);

  expect(isCompiledBinary("/usr/local/bin/bun", "/Users/me/tack/src/index.ts")).toBe(false);
  expect(isCompiledBinary("/usr/local/bin/tack", "/$bunfs/root/src/index.ts")).toBe(true);
  expect(isCompiledBinary("/usr/local/bin/tack", "")).toBe(true);
});

test("runUpgrade handles --check, up_to_date, checksum mismatch, and verified atomic replacement", async () => {
  const fakeScript = new TextEncoder().encode("#!/bin/sh\necho 0.10.0\n");
  const goodDigest = createHash("sha256").update(fakeScript).digest("hex");
  let serveBadSum = false;
  let requestedPath = "";

  const server: ReturnType<typeof Bun.serve> = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req: Request): Response {
      const p = new URL(req.url).pathname;
      requestedPath = p;
      const base = `http://127.0.0.1:${server.port}`;
      if (p === "/repos/New1Direction/tack/releases/latest" || p === "/repos/New1Direction/tack/releases/tags/v0.10.0") {
        return Response.json({
          tag_name: "v0.10.0",
          assets: [
            { name: "tack-linux-x64", browser_download_url: `${base}/dl/tack-linux-x64` },
            { name: "tack-darwin-arm64", browser_download_url: `${base}/dl/tack-darwin-arm64` },
            { name: "SHA256SUMS", browser_download_url: `${base}/dl/SHA256SUMS` },
          ],
        });
      }
      if (p === "/dl/SHA256SUMS") {
        const h = serveBadSum ? "a".repeat(64) : goodDigest;
        return new Response(`${h}  tack-linux-x64\n${h}  tack-darwin-arm64\n`);
      }
      if (p.startsWith("/dl/tack-")) return new Response(fakeScript);
      return new Response("not found", { status: 404 });
    },
  });
  stops.push(() => server.stop(true));
  const apiBase = `http://127.0.0.1:${server.port}`;

  expect(await runUpgrade({ apiBase, currentVersion: "0.10.0", platform: "linux", arch: "x64" })).toEqual({
    status: "up_to_date", current: "0.10.0", latest: "0.10.0", asset: "tack-linux-x64",
  });
  expect(await runUpgrade({ apiBase, currentVersion: "0.9.0", platform: "linux", arch: "x64", check: true })).toMatchObject({
    status: "available", current: "0.9.0", latest: "0.10.0", asset: "tack-linux-x64",
  });
  expect(await runUpgrade({
    apiBase, currentVersion: "0.9.0", platform: "linux", arch: "x64", execPath: "/opt/bin/bun", argv1: "/app/src/index.ts",
  })).toEqual({
    status: "source_install", current: "0.9.0", latest: "0.10.0", asset: "tack-linux-x64",
  });

  const dir = tmpWorkspace("tack-upgrade-");
  const target = join(dir, "tack");
  mkdirSync(dir, { recursive: true });
  writeFileSync(target, "old-binary");
  chmodSync(target, 0o755);

  serveBadSum = true;
  await expect(runUpgrade({ apiBase, currentVersion: "0.9.0", platform: "linux", arch: "x64", target })).rejects.toThrow("checksum mismatch");
  expect(readFileSync(target, "utf8")).toBe("old-binary");

  serveBadSum = false;
  const res = await runUpgrade({
    apiBase, currentVersion: "0.9.0", platform: "linux", arch: "x64", version: "0.10.0", target, skipSmokeCheck: true,
  });
  expect(requestedPath).toBe("/dl/tack-linux-x64");
  expect(res).toEqual({
    status: "upgraded", current: "0.9.0", latest: "0.10.0", asset: "tack-linux-x64", target: realpathSync(target), sha256: goodDigest,
  });
  expect(new Uint8Array(readFileSync(target))).toEqual(fakeScript);
  expect(statSync(target).mode & 0o755).toBe(0o755);
});

test("tack upgrade refuses to run inside a sandboxed run (TACK_LOG set)", async () => {
  const ws = tmpWorkspace("tack-upgrade-cli-");
  const r = await runCli(["upgrade", "--check"], { TACK_LOG: "/tmp/fake.log.jsonl" }, ws);
  expect(r.code).toBe(1);
  expect(r.stderr).toContain("upgrade Tack outside a run");
});
