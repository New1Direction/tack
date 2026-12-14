/**
 * Custom OpenAI- and Anthropic-compatible API providers stored in ~/.config/tack/providers.json (mode 600).
 * Keeps endpoints and credentials out of agent-readable workspace configs and lets custom APIs work across
 * CLI runs, chat /provider, /model, /login, and sandbox credential stripping.
 */
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { migrateConfig } from "../config-migrate.ts";
import { configDir } from "../paths.ts";
import { parsePriceFlag, type Rates } from "../pricing.ts";
import { SECRET_NAME_RE, storedSecret } from "../secrets.ts";
import { BUILTIN_PROVIDERS } from "../types.ts";
import { CATALOG, OPENAI_COMPATIBLE, catalogModel, catalogRates, type CatalogModel, type CatalogProvider } from "./catalog.ts";

export type CustomWire = "chat" | "anthropic" | "responses";

export interface CustomCost {
  in: number;
  out: number;
  cacheRead: number;
  cacheWrite: number;
}

export interface CustomProviderConfig {
  name: string;
  baseUrl: string;
  wire: CustomWire;
  keyEnv: string;
  models: string[];
  contextWindow: number | null;
  maxTokens: number | null;
  cost?: CustomCost | null;
  efforts?: string[];
}

const PROVIDER_ID_RE = /^[a-z][a-z0-9-]{0,39}$/;
const RESERVED_IDS = new Set(["add", "list", "remove", ...BUILTIN_PROVIDERS, OPENAI_COMPATIBLE]);
const MODEL_ID_BAD = /[\s\x00-\x1f\x7f]/;
const ALLOWED_EFFORTS = new Set(["off", "on", "none", "minimal", "low", "medium", "high", "xhigh", "max"]);

export const customProvidersPath = (): string => join(configDir(), "providers.json");

const defaultKeyEnv = (id: string) => `${id.toUpperCase().replaceAll("-", "_")}_API_KEY`;

function normalizeBaseUrl(raw: unknown, wire: CustomWire): string {
  if (typeof raw !== "string" || !raw.trim()) throw new Error("--base-url must be a non-empty http(s) URL");
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    throw new Error(`invalid --base-url: ${raw}`);
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error(`--base-url must use https:// or http:// (got ${parsed.protocol})`);
  }
  if (parsed.username || parsed.password) {
    throw new Error("baseUrl must not include credentials; store keys with tack secret set");
  }
  let base = parsed.toString().replace(/\/+$/, "");
  if (wire === "anthropic") base = base.replace(/\/v1$/, "");
  return base;
}

function parsePositiveInt(raw: unknown, label: string): number | null {
  if (raw === undefined || raw === null || raw === "") return null;
  const n = typeof raw === "number" ? raw : Number(String(raw).trim());
  if (!Number.isSafeInteger(n) || n <= 0) throw new Error(`${label} must be a positive integer`);
  return n;
}

function parseCost(raw: unknown, label: string): CustomCost | null {
  if (raw === undefined || raw === null || raw === "") return null;
  if (typeof raw === "string") {
    const r = parsePriceFlag(raw);
    return { in: r.in, out: r.out, cacheRead: r.cacheRead, cacheWrite: r.cacheWrite };
  }
  if (typeof raw !== "object" || Array.isArray(raw)) throw new Error(`${label} must be "in,out[,cacheRead[,cacheWrite]]"`);
  const c = raw as Record<string, unknown>;
  const nums = [c.in, c.out, c.cacheRead ?? 0, c.cacheWrite ?? 0];
  if (nums.some((n) => typeof n !== "number" || !Number.isFinite(n) || n < 0)) {
    throw new Error(`${label} rates must be non-negative finite numbers`);
  }
  return { in: c.in as number, out: c.out as number, cacheRead: (c.cacheRead ?? 0) as number, cacheWrite: (c.cacheWrite ?? 0) as number };
}

function parseEfforts(raw: unknown, label: string): string[] {
  if (raw === undefined || raw === null || raw === "") return [];
  const items = Array.isArray(raw)
    ? raw.flatMap((v) => (typeof v === "string" ? v.split(",") : [String(v)]))
    : typeof raw === "string" ? raw.split(",") : (() => { throw new Error(`${label} must be a comma-separated list`); })();
  const out: string[] = [];
  for (const item of items) {
    const v = item.trim().toLowerCase();
    if (!v) continue;
    if (!ALLOWED_EFFORTS.has(v)) {
      throw new Error(`${label} level "${v}" must be one of ${[...ALLOWED_EFFORTS].join(", ")}`);
    }
    if (!out.includes(v)) out.push(v);
  }
  return out;
}

/** Validates one custom provider record from providers.json or CLI options. */
export function parseCustomProvider(id: string, raw: unknown): CustomProviderConfig {
  if (!PROVIDER_ID_RE.test(id)) {
    throw new Error(`provider name must be lowercase letters, digits and dashes (${id})`);
  }
  if (RESERVED_IDS.has(id) || id in CATALOG) {
    throw new Error(`provider name ${id} is reserved or built in`);
  }
  const o = (raw ?? {}) as Record<string, unknown>;
  const wireRaw = o.wire ?? "chat";
  if (wireRaw !== "chat" && wireRaw !== "anthropic" && wireRaw !== "responses") {
    throw new Error(`${id}: --wire must be chat, anthropic, or responses`);
  }
  const wire: CustomWire = wireRaw;
  const baseUrl = normalizeBaseUrl(o.baseUrl, wire);
  let keyEnv: string;
  if (o.keyEnv === undefined) {
    keyEnv = defaultKeyEnv(id);
  } else if (o.keyEnv === "") {
    keyEnv = "";
  } else if (typeof o.keyEnv === "string" && SECRET_NAME_RE.test(o.keyEnv)) {
    keyEnv = o.keyEnv;
  } else {
    throw new Error(`key variable name must be capitals, digits and _ (like ${defaultKeyEnv(id)}): ${String(o.keyEnv)}`);
  }
  const models: string[] = [];
  if (o.models !== undefined) {
    if (!Array.isArray(o.models)) throw new Error(`${id}: models must be a list of model IDs`);
    for (const item of o.models) {
      if (typeof item !== "string") throw new Error(`${id}: model IDs must be strings`);
      const m = item.trim();
      if (!m || m.length > 160 || MODEL_ID_BAD.test(m)) {
        throw new Error(`${id}: invalid model ID "${item}"`);
      }
      if (!models.includes(m)) models.push(m);
    }
  }
  const cleanName = typeof o.name === "string"
    ? o.name.replace(/[\x00-\x1f\x7f]/g, "").trim().slice(0, 80)
    : "";
  const cost = parseCost(o.cost, `${id}: price`);
  const efforts = parseEfforts(o.efforts, `${id}: effort`);
  return {
    name: cleanName || id,
    baseUrl,
    wire,
    keyEnv,
    models,
    contextWindow: parsePositiveInt(o.contextWindow, `${id}: contextWindow`),
    maxTokens: parsePositiveInt(o.maxTokens, `${id}: maxTokens`),
    ...(cost ? { cost } : {}),
    ...(efforts.length ? { efforts } : {}),
  };
}

export function loadCustomProviders(path = customProvidersPath()): Record<string, CustomProviderConfig> {
  if (!existsSync(path)) return {};
  const raw = JSON.parse(readFileSync(path, "utf8")) as { providers?: Record<string, unknown> };
  return Object.fromEntries(Object.entries(raw.providers ?? {}).map(([id, cfg]) => [id, parseCustomProvider(id, cfg)]));
}

export function saveCustomProviders(providers: Record<string, CustomProviderConfig>): void {
  const dir = configDir();
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const path = customProvidersPath();
  const tmp = `${path}.${randomUUID()}`;
  try {
    writeFileSync(tmp, JSON.stringify({ providers }, null, 2) + "\n", { mode: 0o600, flag: "wx" });
    chmodSync(tmp, 0o600);
    renameSync(tmp, path);
  } finally {
    rmSync(tmp, { force: true });
  }
}

export function customProviderToCatalog(p: CustomProviderConfig): CatalogProvider {
  const modelBase: CatalogModel = {
    ...(p.wire === "chat" ? {} : { wire: p.wire }),
    reasoning: true,
    images: true,
    contextWindow: p.contextWindow,
    maxTokens: p.maxTokens,
    cost: p.cost ?? null,
  };
  return {
    name: p.name,
    baseUrl: p.baseUrl,
    ...(p.wire === "anthropic" ? { anthropicBaseUrl: p.baseUrl } : {}),
    keyEnv: p.keyEnv,
    models: Object.fromEntries(p.models.map((m) => [m, modelBase])),
  };
}

export function lookupProvider(name: string): CatalogProvider | undefined {
  const builtIn = CATALOG[name];
  if (builtIn) return builtIn;
  const custom = loadCustomProviders()[name];
  return custom ? customProviderToCatalog(custom) : undefined;
}

export function lookupModel(provider: string, model: string): CatalogModel | undefined {
  const builtIn = catalogModel(provider, model);
  if (builtIn) return builtIn;
  const custom = loadCustomProviders()[provider];
  if (!custom) return undefined;
  return {
    ...(custom.wire === "chat" ? {} : { wire: custom.wire }),
    reasoning: true,
    images: true,
    contextWindow: custom.contextWindow,
    maxTokens: custom.maxTokens,
    cost: custom.cost ?? null,
  };
}

/** Price rates from the catalog, or else the custom provider's configured rates. */
export function lookupRatesForProvider(provider: string, model: string): Rates | undefined {
  const builtIn = catalogRates(provider, model);
  if (builtIn) return builtIn;
  const c = loadCustomProviders()[provider]?.cost;
  if (!c) return undefined;
  return { in: c.in, out: c.out, cacheRead: c.cacheRead || c.in, cacheWrite: c.cacheWrite || c.in };
}

/** `tack providers`: every provider with its key variable, or one catalog/custom provider's models and prices. */
export function providersListing(name?: string): string {
  const custom = loadCustomProviders();
  if (!name) {
    const ids = [...BUILTIN_PROVIDERS, ...Object.keys(CATALOG).sort(), ...Object.keys(custom).sort(), OPENAI_COMPATIBLE];
    const rows = ids.map((p) => {
      const cat = CATALOG[p];
      if (cat) return `${p}\t${cat.name}\t${cat.keyEnv}\t${Object.keys(cat.models).length} models`;
      const cus = custom[p];
      if (cus) {
        const modelsLabel = cus.models.length ? `${cus.models.length} models` : "dynamic (/models)";
        return `${p}\t${cus.name} (custom)\t${cus.keyEnv || "(no key)"}\t${modelsLabel}`;
      }
      const key = p === "claude-api" ? "ANTHROPIC_API_KEY"
        : p === "claude-sub" ? "signed-in Claude Code CLI"
        : p === "openai-api" ? "OPENAI_API_KEY"
        : p === "chatgpt-sub" ? "tack login chatgpt"
        : p === "gemini-sub" ? "signed-in Gemini CLI"
        : "--base-url, OPENAI_COMPATIBLE_API_KEY";
      return `${p}\tbuilt in\t${key}\t`;
    });
    return `provider\tname\tkey\tmodels\n${rows.join("\n")}\n`;
  }
  const c = CATALOG[name];
  if (c) {
    const rows = Object.entries(c.models).map(([id, m]) => `${id}\t${m.contextWindow ?? "?"}\t${m.cost ? `${m.cost.in}/${m.cost.out}` : "?"}\t${m.images ? "images" : ""}`);
    return `${c.name} (${c.baseUrl}, key in ${c.keyEnv})\nmodel\tcontext\tUSD per M in/out\tinput\n${rows.join("\n")}\n`;
  }
  const cus = custom[name];
  if (cus) {
    const effortNote = cus.efforts?.length ? `, effort ${cus.efforts.join(",")}` : "";
    const header = `${cus.name} (${cus.baseUrl}, wire ${cus.wire}, key ${cus.keyEnv ? `in ${cus.keyEnv}` : "none"}${effortNote})`;
    if (!cus.models.length) {
      const priceNote = cus.cost ? ` · price ${cus.cost.in}/${cus.cost.out} USD/M` : "";
      return `${header}\n(no pinned models; use --model <id> or /model${cus.wire === "anthropic" ? "" : " to query /models"}${priceNote})\n`;
    }
    const priceCol = cus.cost ? `${cus.cost.in}/${cus.cost.out}` : "?";
    const rows = cus.models.map((id) => `${id}\t${cus.contextWindow ?? "?"}\t${priceCol}\ttext/images`);
    return `${header}\nmodel\tcontext\tUSD per M in/out\tinput\n${rows.join("\n")}\n`;
  }
  throw new Error(`${name} is not a catalog or custom provider; tack providers lists them`);
}

const PROVIDERS_USAGE = `usage:
  tack providers [list]
  tack providers <name>
  tack providers add <id> --base-url <url> [--model <m>]... [--wire chat|anthropic|responses] [--key-env NAME | --no-key] [--name TITLE] [--context-window N] [--max-tokens N] [--price in,out[,cacheRead[,cacheWrite]]] [--effort l1,l2,...]
  tack providers remove <id>
`;

/** `tack providers ...`: lists providers or manages custom providers in ~/.config/tack/providers.json. */
export function providersCli(args: string[]): number {
  if (!process.env.TACK_LOG) {
    try { migrateConfig(); } catch { /* leave listing/management functional if legacy migration warns */ }
  }
  const [op, id] = args;
  if (op === "-h" || op === "--help") {
    process.stdout.write(PROVIDERS_USAGE);
    return 0;
  }
  if (!op || (op === "list" && args.length === 1)) {
    process.stdout.write(providersListing());
    return 0;
  }
  if (op === "add") {
    if (process.env.TACK_LOG) throw new Error("manage providers outside a run");
    if (!id || id.startsWith("-")) {
      process.stderr.write(PROVIDERS_USAGE);
      return 2;
    }
    const opts = args.slice(2);
    const entry: Record<string, unknown> = { models: [] as string[], efforts: [] as string[] };
    let sawNoKey = false;
    let sawKeyEnv = false;
    for (let i = 0; i < opts.length; i++) {
      const flag = opts[i]!;
      const nextValue = () => {
        if (i + 1 >= opts.length) throw new Error(`${flag} needs a value`);
        return opts[++i]!;
      };
      if (flag === "--base-url") entry.baseUrl = nextValue();
      else if (flag === "--model") (entry.models as string[]).push(nextValue());
      else if (flag === "--wire") entry.wire = nextValue();
      else if (flag === "--key-env") { entry.keyEnv = nextValue(); sawKeyEnv = true; }
      else if (flag === "--no-key") { entry.keyEnv = ""; sawNoKey = true; }
      else if (flag === "--name") entry.name = nextValue();
      else if (flag === "--context-window") entry.contextWindow = nextValue();
      else if (flag === "--max-tokens") entry.maxTokens = nextValue();
      else if (flag === "--price") entry.cost = nextValue();
      else if (flag === "--effort") (entry.efforts as string[]).push(nextValue());
      else throw new Error(`unknown option ${flag}\n${PROVIDERS_USAGE}`);
    }
    if (sawNoKey && sawKeyEnv) throw new Error("use --key-env or --no-key, not both");
    const cfg = parseCustomProvider(id, entry);
    const existing = loadCustomProviders();
    saveCustomProviders({ ...existing, [id]: cfg });
    process.stdout.write(`added ${id} (${cfg.baseUrl}, wire ${cfg.wire}, key ${cfg.keyEnv || "none"})\n`);
    if (cfg.keyEnv && !process.env[cfg.keyEnv] && !storedSecret(cfg.keyEnv)) {
      process.stdout.write(`set its key before use: tack secret set ${cfg.keyEnv}  (or use /login ${id} in chat)\n`);
    }
    return 0;
  }
  if (op === "remove") {
    if (process.env.TACK_LOG) throw new Error("manage providers outside a run");
    if (!id || args.length !== 2) {
      process.stderr.write(PROVIDERS_USAGE);
      return 2;
    }
    if (RESERVED_IDS.has(id) || id in CATALOG) {
      throw new Error(`cannot remove built-in or catalog provider ${id}`);
    }
    const existing = loadCustomProviders();
    if (!existing[id]) throw new Error(`no custom provider named ${id}`);
    const { [id]: _, ...rest } = existing;
    saveCustomProviders(rest);
    process.stdout.write(`removed ${id}\n`);
    return 0;
  }
  if (args.length === 1 && !op.startsWith("-")) {
    process.stdout.write(providersListing(op));
    return 0;
  }
  process.stderr.write(PROVIDERS_USAGE);
  return 2;
}
