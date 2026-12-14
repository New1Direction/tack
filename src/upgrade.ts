/**
 * Self-update for standalone compiled Tack binaries via GitHub Releases, verifying SHA-256 against
 * each release's SHA256SUMS before atomically replacing the binary.
 */
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname } from "node:path";
import { VERSION } from "./version.ts";

export const DEFAULT_REPO = "New1Direction/tack";
export const GITHUB_API_BASE = "https://api.github.com";

export function platformAsset(platform: string = process.platform, arch: string = process.arch): string {
  const os = platform === "darwin" ? "darwin" : platform === "linux" ? "linux" : "";
  const cpu = arch === "arm64" || arch === "aarch64" ? "arm64" : arch === "x64" || arch === "x86_64" ? "x64" : "";
  if (!os || !cpu) throw new Error(`unsupported platform for standalone binary: ${platform}/${arch}`);
  return `tack-${os}-${cpu}`;
}

export function compareSemver(a: string, b: string): number {
  const parse = (raw: string) => {
    const m = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/.exec(raw.trim());
    if (!m) throw new Error(`invalid version "${raw}"`);
    return { parts: [Number(m[1]), Number(m[2]), Number(m[3])] as const, pre: m[4] ?? "" };
  };
  const x = parse(a);
  const y = parse(b);
  for (let i = 0; i < 3; i++) {
    if (x.parts[i]! < y.parts[i]!) return -1;
    if (x.parts[i]! > y.parts[i]!) return 1;
  }
  if (!x.pre && y.pre) return 1;
  if (x.pre && !y.pre) return -1;
  if (x.pre < y.pre) return -1;
  if (x.pre > y.pre) return 1;
  return 0;
}

export function parseSha256Sums(text: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const m = /^([0-9a-fA-F]{64})\s+[* ]?(.+)$/.exec(trimmed);
    if (!m) continue;
    const name = basename(m[2]!.trim());
    map.set(name, m[1]!.toLowerCase());
  }
  return map;
}

export function verifySha256(bytes: Uint8Array, expectedHex: string): boolean {
  const actual = createHash("sha256").update(bytes).digest("hex");
  return actual === expectedHex.trim().toLowerCase();
}

export function isCompiledBinary(execPath: string = process.execPath, argv1: string = process.argv[1] ?? ""): boolean {
  if (argv1.startsWith("/$bunfs/")) return true;
  const base = basename(execPath).toLowerCase();
  return base !== "bun" && base !== "bun.exe";
}

interface ReleaseAsset { name: string; browser_download_url: string }
interface ReleasePayload { tag_name?: string; assets?: ReleaseAsset[] }

export interface UpgradeOptions {
  check?: boolean;
  version?: string;
  force?: boolean;
  target?: string;
  repo?: string;
  apiBase?: string;
  currentVersion?: string;
  platform?: NodeJS.Platform;
  arch?: string;
  execPath?: string;
  argv1?: string;
  fetchImpl?: typeof fetch;
  skipSmokeCheck?: boolean;
}

export type UpgradeResult =
  | { status: "up_to_date"; current: string; latest: string; asset: string }
  | { status: "available"; current: string; latest: string; asset: string; url: string }
  | { status: "source_install"; current: string; latest: string; asset: string }
  | { status: "upgraded"; current: string; latest: string; asset: string; target: string; sha256: string };

export async function runUpgrade(opts: UpgradeOptions = {}): Promise<UpgradeResult> {
  const repo = opts.repo ?? DEFAULT_REPO;
  const apiBase = (opts.apiBase ?? GITHUB_API_BASE).replace(/\/+$/, "");
  const current = (opts.currentVersion ?? VERSION).replace(/^v/, "");
  const platform = opts.platform ?? process.platform;
  const arch = opts.arch ?? process.arch;
  const asset = platformAsset(platform, arch);
  const fetcher = opts.fetchImpl ?? fetch;

  const tag = opts.version ? (opts.version.startsWith("v") ? opts.version : `v${opts.version}`) : undefined;
  const releaseUrl = tag ? `${apiBase}/repos/${repo}/releases/tags/${encodeURIComponent(tag)}` : `${apiBase}/repos/${repo}/releases/latest`;
  const reqHeaders = { accept: "application/vnd.github+json", "user-agent": `tack/${current}` };

  const relResp = await fetcher(releaseUrl, { headers: reqHeaders, redirect: "follow", signal: AbortSignal.timeout(30_000) });
  if (!relResp.ok) {
    throw new Error(`failed to check release (${relResp.status}): ${(await relResp.text()).slice(0, 300)}`);
  }
  const rel = (await relResp.json()) as ReleasePayload;
  const latest = String(rel.tag_name ?? "").replace(/^v/, "");
  if (!latest) throw new Error("release response is missing tag_name");
  compareSemver(latest, "0.0.0");

  const assets = rel.assets ?? [];
  const binAsset = assets.find((a) => a.name === asset);
  const sumsAsset = assets.find((a) => a.name === "SHA256SUMS");
  if (!binAsset) throw new Error(`release v${latest} does not contain ${asset}`);
  if (!sumsAsset) throw new Error(`release v${latest} does not contain SHA256SUMS`);

  const cmp = compareSemver(current, latest);
  if (!opts.force && (tag ? cmp === 0 : cmp >= 0)) {
    return { status: "up_to_date", current, latest, asset };
  }
  if (opts.check) {
    return { status: "available", current, latest, asset, url: binAsset.browser_download_url };
  }

  const compiled = isCompiledBinary(opts.execPath, opts.argv1);
  if (!opts.target && !compiled) {
    return { status: "source_install", current, latest, asset };
  }

  const [sumsResp, binResp] = await Promise.all([
    fetcher(sumsAsset.browser_download_url, { headers: { "user-agent": `tack/${current}` }, redirect: "follow", signal: AbortSignal.timeout(30_000) }),
    fetcher(binAsset.browser_download_url, { headers: { "user-agent": `tack/${current}` }, redirect: "follow", signal: AbortSignal.timeout(120_000) }),
  ]);
  if (!sumsResp.ok) throw new Error(`failed to download SHA256SUMS (${sumsResp.status})`);
  if (!binResp.ok) throw new Error(`failed to download ${asset} (${binResp.status})`);

  const expected = parseSha256Sums(await sumsResp.text()).get(asset);
  if (!expected) throw new Error(`SHA256SUMS has no entry for ${asset}`);
  const bytes = new Uint8Array(await binResp.arrayBuffer());
  if (!verifySha256(bytes, expected)) throw new Error(`checksum mismatch for ${asset}`);

  const rawDest = opts.target ?? opts.execPath ?? process.execPath;
  const dest = existsSync(rawDest) ? realpathSync(rawDest) : rawDest;
  mkdirSync(dirname(dest), { recursive: true });
  const tmp = `${dest}.upgrade.${randomUUID()}`;
  try {
    writeFileSync(tmp, bytes, { mode: 0o755, flag: "wx" });
    chmodSync(tmp, 0o755);
    if (!opts.skipSmokeCheck && platform === process.platform && arch === process.arch) {
      const probe = Bun.spawnSync([tmp, "--version"], { stdout: "pipe", stderr: "pipe" });
      if (probe.exitCode !== 0 || probe.stdout.toString().trim() !== latest) {
        throw new Error(`downloaded binary failed smoke check (exit ${probe.exitCode}, version "${probe.stdout.toString().trim()}")`);
      }
    }
    renameSync(tmp, dest);
  } finally {
    rmSync(tmp, { force: true });
  }
  return { status: "upgraded", current, latest, asset, target: dest, sha256: expected };
}

const UPGRADE_USAGE = `usage:
  tack upgrade [--check] [--version <vX.Y.Z>] [--force] [--target <path>]
`;

export async function upgradeCli(args: string[]): Promise<number> {
  if (process.env.TACK_LOG) throw new Error("upgrade Tack outside a run");
  let check = false;
  let force = false;
  let version: string | undefined;
  let target: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "-h" || a === "--help") {
      process.stdout.write(UPGRADE_USAGE);
      return 0;
    }
    if (a === "--check") check = true;
    else if (a === "--force") force = true;
    else if (a === "--version") {
      if (i + 1 >= args.length) throw new Error("--version needs a value");
      version = args[++i]!;
    } else if (a === "--target") {
      if (i + 1 >= args.length) throw new Error("--target needs a value");
      target = args[++i]!;
    } else {
      throw new Error(`unknown option ${a}\n${UPGRADE_USAGE}`);
    }
  }
  const r = await runUpgrade({ check, version, force, target });
  if (r.status === "up_to_date") {
    process.stdout.write(`Tack v${r.current} is already up to date (latest v${r.latest}).\n`);
    return 0;
  }
  if (r.status === "available") {
    process.stdout.write(`Update available: v${r.current} -> v${r.latest} (${r.asset})\nRun \`tack upgrade\` to install.\n`);
    return 0;
  }
  if (r.status === "source_install") {
    process.stdout.write(`Running from source / Bun runtime (v${r.current}, latest v${r.latest}).\nUpdate with: bun add -g github:${DEFAULT_REPO}#main\nOr pass --target <path> to install ${r.asset}.\n`);
    return 0;
  }
  process.stdout.write(`Upgraded ${r.target}: v${r.current} -> v${r.latest} (${r.asset}, sha256 ${r.sha256.slice(0, 12)}...)\n`);
  return 0;
}
