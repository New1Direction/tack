/**
 * Native Ed25519 run attestations: signs the sealed execution log root, outcome, checks, and
 * workspace diff manifest into runDir/attestation.json so third parties can verify a run offline
 * against a trusted public key without sharing local ~/.config/tack receipts.
 */
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { ExecutionLog } from "./log.ts";
import { configDir } from "./paths.ts";

export const signingKeyPath = () => join(configDir(), "signing.key");
export const signingPubPath = () => join(configDir(), "signing.pub");

export interface AttestationPayload {
  schema: "tack.attestation.v1";
  run_id: string;
  issued_at: string;
  entries: number;
  last_hash: string;
  log_sha256: string;
  provider: string;
  model: string;
  reason: string;
  status: string;
  check: unknown;
  workspace_diff_sha256: string | null;
  pubkey_fingerprint: string;
}

export interface AttestationBundle {
  algorithm: "ed25519";
  payload_json: string;
  payload: AttestationPayload;
  signature: string;
}

function spkiFingerprint(pubDer: Buffer): string {
  return createHash("sha256").update(pubDer).digest("hex");
}

/** Creates an Ed25519 signing key pair in `outDir` (default ~/.config/tack). */
export function generateSigningKey(opts: { outDir?: string; force?: boolean } = {}): {
  privatePath: string;
  publicPath: string;
  fingerprint: string;
} {
  const dir = resolve(opts.outDir ?? configDir());
  const privatePath = join(dir, "signing.key");
  const publicPath = join(dir, "signing.pub");
  if (!opts.force && (existsSync(privatePath) || existsSync(publicPath))) {
    throw new Error(`signing key already exists at ${privatePath} (pass --force to overwrite)`);
  }
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const { publicKey, privateKey } = generateKeyPairSync("ed25519", {
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
  writeFileSync(privatePath, privateKey, { mode: 0o600 });
  chmodSync(privatePath, 0o600);
  writeFileSync(publicPath, publicKey, { mode: 0o644 });
  chmodSync(publicPath, 0o644);
  const pubDer = createPublicKey(publicKey).export({ type: "spki", format: "der" });
  return { privatePath, publicPath, fingerprint: spkiFingerprint(Buffer.from(pubDer)) };
}

/** Signs a sealed execution log and writes runDir/attestation.json (mode 0444). */
export function signRun(logPath: string, keyPath = signingKeyPath()): { path: string; bundle: AttestationBundle } {
  if (!existsSync(keyPath)) {
    throw new Error(`signing key not found at ${keyPath} (create one with: tack keygen)`);
  }
  const bytes = readFileSync(logPath);
  const text = bytes.toString("utf8");
  const chain = ExecutionLog.checkChain(text);
  if (!chain.ok) throw new Error(`cannot sign unverified log: ${chain.error}`);

  const lines = text.split("\n").filter(Boolean);
  const entries = lines.map((l) => JSON.parse(l) as Record<string, unknown>);
  const start = entries[0] ?? {};
  const end = entries.at(-1) ?? {};
  const lastModel = [...entries].reverse().find((e) => e.event === "model_change");

  const privKey = createPrivateKey(readFileSync(keyPath, "utf8"));
  const pubDer = createPublicKey(privKey).export({ type: "spki", format: "der" });
  const fingerprint = spkiFingerprint(Buffer.from(pubDer));
  const runDir = dirname(dirname(resolve(logPath)));

  const payload: AttestationPayload = {
    schema: "tack.attestation.v1",
    run_id: String(start.run_id ?? basename(runDir)),
    issued_at: new Date().toISOString(),
    entries: chain.entries,
    last_hash: String(end.hash ?? ""),
    log_sha256: createHash("sha256").update(bytes).digest("hex"),
    provider: String(lastModel?.provider ?? start.provider ?? ""),
    model: String(lastModel?.model ?? start.model ?? ""),
    reason: String(end.reason ?? ""),
    status: String(end.status ?? ""),
    check: end.check ?? null,
    workspace_diff_sha256: (end.workspace_changes as { manifest_sha256?: string } | undefined)?.manifest_sha256 ?? null,
    pubkey_fingerprint: fingerprint,
  };
  const payloadJson = JSON.stringify(payload);
  const signature = sign(null, Buffer.from(payloadJson, "utf8"), privKey).toString("base64");
  const bundle: AttestationBundle = { algorithm: "ed25519", payload_json: payloadJson, payload, signature };

  const outPath = join(runDir, "attestation.json");
  if (existsSync(outPath)) chmodSync(outPath, 0o600);
  writeFileSync(outPath, JSON.stringify(bundle, null, 2) + "\n", { mode: 0o600 });
  chmodSync(outPath, 0o444);
  return { path: outPath, bundle };
}

/** Verifies attestation.json against a public key PEM and checks the referenced execution log. */
export function verifyAttestation(
  targetPath: string,
  pubkeyPath: string,
): { ok: boolean; error?: string; payload?: AttestationPayload } {
  const resolved = resolve(targetPath);
  const attPath = basename(resolved) === "attestation.json"
    ? resolved
    : join(dirname(dirname(resolved)), "attestation.json");
  const logPath = basename(resolved) === "attestation.json"
    ? join(dirname(resolved), "log", "execution.log.jsonl")
    : resolved;

  if (!existsSync(attPath)) return { ok: false, error: `attestation file not found: ${attPath}` };
  if (!existsSync(logPath)) return { ok: false, error: `execution log not found: ${logPath}` };
  if (!existsSync(pubkeyPath)) return { ok: false, error: `public key not found: ${pubkeyPath}` };

  let bundle: AttestationBundle;
  try {
    bundle = JSON.parse(readFileSync(attPath, "utf8")) as AttestationBundle;
  } catch {
    return { ok: false, error: "attestation.json is not valid JSON" };
  }
  if (bundle?.algorithm !== "ed25519" || typeof bundle.payload_json !== "string" || typeof bundle.signature !== "string") {
    return { ok: false, error: "invalid attestation bundle format" };
  }
  let parsedPayload: AttestationPayload;
  try {
    parsedPayload = JSON.parse(bundle.payload_json) as AttestationPayload;
  } catch {
    return { ok: false, error: "attestation payload_json is not valid JSON" };
  }
  if (parsedPayload.schema !== "tack.attestation.v1") {
    return { ok: false, error: `unsupported attestation schema: ${String(parsedPayload.schema)}` };
  }

  const pubKey = createPublicKey(readFileSync(pubkeyPath, "utf8"));
  const pubFp = spkiFingerprint(Buffer.from(pubKey.export({ type: "spki", format: "der" })));
  if (parsedPayload.pubkey_fingerprint !== pubFp) {
    return { ok: false, error: "public key fingerprint does not match attestation", payload: parsedPayload };
  }
  const sigOk = verify(null, Buffer.from(bundle.payload_json, "utf8"), pubKey, Buffer.from(bundle.signature, "base64"));
  if (!sigOk) return { ok: false, error: "Ed25519 signature verification failed", payload: parsedPayload };

  const bytes = readFileSync(logPath);
  const chain = ExecutionLog.checkChain(bytes.toString("utf8"));
  if (!chain.ok) return { ok: false, error: chain.error, payload: parsedPayload };

  const actualLogSha = createHash("sha256").update(bytes).digest("hex");
  if (actualLogSha !== parsedPayload.log_sha256) {
    return { ok: false, error: "execution log sha256 does not match signed attestation", payload: parsedPayload };
  }
  const last = JSON.parse(bytes.toString("utf8").trim().split("\n").at(-1) ?? "{}") as { hash?: string };
  if (last.hash !== parsedPayload.last_hash || chain.entries !== parsedPayload.entries) {
    return { ok: false, error: "execution log tail hash does not match signed attestation", payload: parsedPayload };
  }
  return { ok: true, payload: parsedPayload };
}

const KEYGEN_USAGE = `usage:
  tack keygen [--force] [--out <dir>]
`;

export function keygenCli(args: string[]): number {
  if (process.env.TACK_LOG) throw new Error("generate signing keys outside a run");
  const { values } = parseArgs({
    args,
    options: {
      force: { type: "boolean" },
      out: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
    allowPositionals: false,
  });
  if (values.help) {
    process.stdout.write(KEYGEN_USAGE);
    return 0;
  }
  const keys = generateSigningKey({ outDir: values.out, force: !!values.force });
  process.stdout.write(`generated Ed25519 key pair:\n  private: ${keys.privatePath}\n  public:  ${keys.publicPath}\n  sha256:  ${keys.fingerprint}\n`);
  return 0;
}
