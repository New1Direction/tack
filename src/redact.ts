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
  pre?: (text: string) => boolean;
  check?: (secret: string) => boolean;
}

const mixed = (v: string) => /\d/.test(v) && /[A-Za-z]/.test(v);

function hasUrlPasswordCandidate(text: string): boolean {
  let idx = 0;
  while ((idx = text.indexOf("://", idx)) !== -1) {
    const after = idx + 3;
    let colonAt = -1;
    for (let j = after; j < text.length; j++) {
      const c = text.charCodeAt(j);
      if (c === 47 || c <= 32 || (c >= 128 && /\s/.test(text[j]!))) break;
      if (c === 58 && colonAt === -1) colonAt = j;
      else if (c === 64) {
        if (colonAt > after && j - colonAt - 1 >= 3) return true;
        break;
      }
    }
    idx = after;
  }
  return false;
}

const PATTERNS: readonly Pattern[] = [
  { kind: "private_key_pem", group: 0, pre: (s) => s.includes("-----BEGIN "),
    re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|$)/gd },
  { kind: "anthropic_api_key", group: 0, pre: (s) => s.includes("sk-ant-"), re: /\bsk-ant-[A-Za-z0-9_-]{20,}/gd },
  { kind: "openai_api_key", group: 0, pre: (s) => s.includes("sk-"), re: /\bsk-(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{20,}/gd, check: mixed },
  { kind: "aws_access_key_id", group: 0, pre: (s) => s.includes("AKIA") || s.includes("ASIA"), re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/gd },
  { kind: "github_token", group: 0,
    pre: (s) => s.includes("github_pat_") || (s.includes("gh") && (s.includes("ghp_") || s.includes("gho_") || s.includes("ghu_") || s.includes("ghs_") || s.includes("ghr_"))),
    re: /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{40,})/gd },
  { kind: "slack_token", group: 0, pre: (s) => s.includes("xox"), re: /\bxox[baprs]-[A-Za-z0-9-]{10,}/gd },
  { kind: "google_api_key", group: 0, pre: (s) => s.includes("AIza"), re: /\bAIza[0-9A-Za-z_-]{35}/gd },
  { kind: "stripe_secret_key", group: 0, pre: (s) => s.includes("_live_") || s.includes("_test_"), re: /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}/gd },
  { kind: "huggingface_token", group: 0, pre: (s) => s.includes("hf_"), re: /\bhf_[A-Za-z0-9]{30,}/gd },
  { kind: "npm_token", group: 0, pre: (s) => s.includes("npm_"), re: /\bnpm_[A-Za-z0-9]{36}\b/gd },
  { kind: "telegram_bot_token", group: 0, pre: (s) => s.includes(":AA"), re: /\b\d{8,10}:AA[A-Za-z0-9_-]{33}\b/gd },
  { kind: "jwt", group: 0, pre: (s) => s.includes("eyJ"), re: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/gd },
  { kind: "bearer_token", group: 1, pre: (s) => s.length >= 27, re: /\bBearer\s+([A-Za-z0-9_\-.=+/]{20,})/gid, check: mixed },
  // Scan a possible scheme once, even in a long unbroken model response. A prefix of
  // digits or punctuation may precede its first letter. Only the password is replaced.
  { kind: "url_password", group: 1, pre: hasUrlPasswordCandidate, re: /(?<![a-z0-9+.-])[0-9+.-]*[a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:([^@\s/]{3,})@/gd },
  { kind: "hex_private_key", group: 1, pre: (s) => s.length >= 72 && (s.includes(":") || s.includes("=")),
    re: /(?:private[_ -]?key|secret[_ -]?key|priv[_ -]?key|privkey)\w*["']?\s*[:=]\s*["']?(?:0x)?([0-9a-f]{64})\b/gid },
  { kind: "assigned_secret", group: 1, pre: (s) => s.length >= 22 && (s.includes(":") || s.includes("=")), check: mixed,
    re: /(?:api[_-]?key|secret|token|passwd|password|credential)[a-z0-9_-]*["']?\s*[:=]\s*["']?([A-Za-z0-9_\-.+/=]{16,})/gid },
];

const MIN_SEED_WORDS = 12;
const MIN_SEED_CHARS = 47;
const WORD = /[A-Za-z]+/g;
const SEED_CANDIDATE = /(?<![A-Za-z])(?:[A-Za-z]{3,8}[\s\d,.)]+){11,}[A-Za-z]{3,8}(?![A-Za-z])/g;

function hit(kind: string, field: string, secret: string): RedactionHit {
  return { kind, field, length: Buffer.byteLength(secret), fingerprint: createHash("sha256").update(secret).digest("hex").slice(0, 8) };
}

function redactPatterns(text: string, field: string, hits: RedactionHit[]): string {
  let current = text;
  if (current.length < 10) return current;
  for (const p of PATTERNS) {
    if (p.pre && !p.pre(current)) continue;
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
  if (text.length < MIN_SEED_CHARS) return text;
  const spans: Array<[number, number]> = [];
  for (const cand of text.matchAll(SEED_CANDIDATE)) {
    const base = cand.index!;
    let start = 0, end = 0, count = 0;
    for (const m of cand[0].matchAll(WORD)) {
      const word = m[0], at = base + m.index!;
      if (BIP39_ENGLISH.has(word.toLowerCase())) {
        if (count === 0) start = at;
        end = at + word.length;
        count++;
      } else {
        if (count >= MIN_SEED_WORDS) spans.push([start, end]);
        count = 0;
      }
    }
    if (count >= MIN_SEED_WORDS) spans.push([start, end]);
  }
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
