/**
 * Secret scrubbing for the execution log, ported from memxD's redact.rs.
 * Each secret becomes [REDACTED:kind]. A hit records the kind, where it was, its
 * length and the first 8 hex chars of its SHA-256, never the secret itself, so
 * "same key again" can be told from "different key" without keeping either.
 */
import { createHash } from "node:crypto";
import { BIP39_ENGLISH } from "./bip39-english.ts";

export interface RedactionHit {
  kind: string;
  field: string;
  length: number;
  fingerprint: string;
}

interface Pattern {
  kind: string;
  re: RegExp;
  /** Capture group holding the secret (0 = whole match). */
  group: number;
  check?: (secret: string) => boolean;
}

const mixed = (v: string) => /\d/.test(v) && /[A-Za-z]/.test(v);

const PATTERNS: readonly Pattern[] = [
  { kind: "private_key_pem", group: 0,
    re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|$)/gd },
  { kind: "anthropic_api_key", group: 0, re: /\bsk-ant-[A-Za-z0-9_-]{20,}/gd },
  { kind: "openai_api_key", group: 0, re: /\bsk-(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{20,}/gd, check: mixed },
  { kind: "aws_access_key_id", group: 0, re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/gd },
  { kind: "github_token", group: 0, re: /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{40,})/gd },
  { kind: "slack_token", group: 0, re: /\bxox[baprs]-[A-Za-z0-9-]{10,}/gd },
  { kind: "google_api_key", group: 0, re: /\bAIza[0-9A-Za-z_-]{35}/gd },
  { kind: "stripe_secret_key", group: 0, re: /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}/gd },
  { kind: "huggingface_token", group: 0, re: /\bhf_[A-Za-z0-9]{30,}/gd },
  { kind: "npm_token", group: 0, re: /\bnpm_[A-Za-z0-9]{36}\b/gd },
  { kind: "telegram_bot_token", group: 0, re: /\b\d{8,10}:AA[A-Za-z0-9_-]{33}\b/gd },
  { kind: "jwt", group: 0, re: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/gd },
  { kind: "bearer_token", group: 1, re: /\bBearer\s+([A-Za-z0-9_\-.=+/]{20,})/gid, check: mixed },
  // Scan a possible scheme once, even in a long unbroken model response. A prefix of
  // digits or punctuation may precede its first letter. Only the password is replaced.
  { kind: "url_password", group: 1, re: /(?<![a-z0-9+.-])[0-9+.-]*[a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:([^@\s/]{3,})@/gd },
  { kind: "hex_private_key", group: 1,
    re: /(?:private[_ -]?key|secret[_ -]?key|priv[_ -]?key|privkey)\w*["']?\s*[:=]\s*["']?(?:0x)?([0-9a-f]{64})\b/gid },
  { kind: "assigned_secret", group: 1, check: mixed,
    re: /\b[a-z0-9_-]*(?:api[_-]?key|secret|token|passwd|password|credential)[a-z0-9_-]*["']?\s*[:=]\s*["']?([A-Za-z0-9_\-.+/=]{16,})/gid },
];

const MIN_SEED_WORDS = 12;
const WORD = /[A-Za-z]+/g;
const SEED_GAP = /^[\s\d,.)]*$/;

function hit(kind: string, field: string, secret: string): RedactionHit {
  return { kind, field, length: Buffer.byteLength(secret), fingerprint: createHash("sha256").update(secret).digest("hex").slice(0, 8) };
}

function redactPatterns(text: string, field: string, hits: RedactionHit[]): string {
  let current = text;
  for (const p of PATTERNS) {
    let out = "", last = 0;
    for (const m of current.matchAll(p.re)) {
      const secret = m[p.group];
      if (secret === undefined || secret.startsWith("[REDACTED") || (p.check && !p.check(secret))) continue;
      const start = m.indices![p.group]![0];
      hits.push(hit(p.kind, field, secret));
      out += current.slice(last, start) + `[REDACTED:${p.kind}]`;
      last = start + secret.length;
    }
    if (last > 0) current = out + current.slice(last);
  }
  return current;
}

/** 12 or more consecutive BIP-39 words, optionally numbered or comma separated. */
function redactSeedPhrases(text: string, field: string, hits: RedactionHit[]): string {
  const spans: Array<[number, number]> = [];
  let start = 0, end = 0, count = 0;
  const close = () => { if (count >= MIN_SEED_WORDS) spans.push([start, end]); };
  for (const m of text.matchAll(WORD)) {
    const word = m[0], at = m.index!;
    const isWord = word.length >= 3 && word.length <= 8 && BIP39_ENGLISH.has(word.toLowerCase());
    const joined = count > 0 && SEED_GAP.test(text.slice(end, at));
    if (isWord && joined) {
      end = at + word.length;
      count++;
      continue;
    }
    close();
    [start, end, count] = isWord ? [at, at + word.length, 1] : [0, 0, 0];
  }
  close();
  if (!spans.length) return text;
  let out = "", last = 0;
  for (const [a, b] of spans) {
    hits.push(hit("seed_phrase", field, text.slice(a, b)));
    out += text.slice(last, a) + "[REDACTED:seed_phrase]";
    last = b;
  }
  return out + text.slice(last);
}

/** Exact values of secrets given to extensions and MCP servers in this process; scrubbed wherever they appear. */
const configuredSecrets = new Set<string>();
const MIN_SECRET_CHARS = 6;

export function addSecretValues(values: readonly string[]): void {
  for (const v of values) if (v.length >= MIN_SECRET_CHARS) configuredSecrets.add(v);
}

function redactConfigured(text: string, field: string, hits: RedactionHit[]): string {
  let out = text;
  for (const secret of configuredSecrets) {
    if (!out.includes(secret)) continue;
    hits.push(hit("configured_secret", field, secret));
    out = out.split(secret).join("[REDACTED:configured_secret]");
  }
  return out;
}

export function redactText(text: string, field: string): { text: string; hits: RedactionHit[] } {
  const hits: RedactionHit[] = [];
  return { text: redactSeedPhrases(redactPatterns(redactConfigured(text, field, hits), field, hits), field, hits), hits };
}

/** Returns a scrubbed copy of every string inside value; field paths are dot-separated keys. */
export function redactValue<T>(value: T): { value: T; hits: RedactionHit[] } {
  const hits: RedactionHit[] = [];
  const walk = (v: unknown, path: string): unknown => {
    if (typeof v === "string") {
      const r = redactText(v, path);
      hits.push(...r.hits);
      return r.text;
    }
    if (Array.isArray(v)) return v.map((x, i) => walk(x, path ? `${path}.${i}` : String(i)));
    if (v && typeof v === "object") {
      return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x, path ? `${path}.${k}` : k)]));
    }
    return v;
  };
  return { value: walk(value, "") as T, hits };
}
