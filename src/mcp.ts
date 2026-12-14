/**
 * MCP servers, dogu-style. The model calls a server's tools as a command inside its own sandbox:
 *
 *   tack mcp                       list servers
 *   tack mcp <server>              list the server's tools and their arguments
 *   tack mcp <server> <tool> --json '<arguments>'   (or the JSON on stdin)
 *
 * The command writes a request into the run's requests/mcp folder and waits for the reply. Tack, outside
 * the sandbox, checks the server's policy (allow, ask, deny), talks to the server, logs the call in the
 * sealed log and writes the reply. The model never talks to a server directly.
 *
 * Every server runs in its own sandbox (as an extension does: logs and receipts read-only or hidden,
 * ~/.config/tack hidden, network only if allowed) with a clean environment holding only its own secrets.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, watch, writeFileSync, type FSWatcher } from "node:fs";
import { dirname, join } from "node:path";
import { isolatedEnv, isolatedSpec, parseSecretNames, startScopedProxy } from "./extensions.ts";
import type { ExecutionLog } from "./log.ts";
import { parseHostRule, type NetEvent, type NetProxy } from "./net-proxy.ts";
import { canonical, configDir } from "./paths.ts";
import { headerSecretNames, mergeHeaders, parseHeaders, resolveHeaders } from "./providers/custom.ts";
import { readSse } from "./providers/http.ts";
import { readRegularFile } from "./transcript-file.ts";
import { killGroup } from "./proc.ts";
import { requestsDir, wrapCommand, type SandboxProxy, type SandboxSpec } from "./sandbox.ts";
import { readSecrets } from "./secrets.ts";
import type { EscapeDecision, EscapeRequest } from "./tools.ts";

export type McpPolicy = "allow" | "ask" | "deny";
const POLICIES: readonly McpPolicy[] = ["allow", "ask", "deny"];

export interface McpServerConfig {
  command?: string[];
  url?: string;
  headers?: Record<string, string>;
  description: string;
  network: boolean;
  allowedHosts?: string[];
  policy: McpPolicy;
  toolPolicies?: Record<string, McpPolicy>;
  secrets: string[];
}

const SERVER_NAME_RE = /^[a-z][a-z0-9-]{0,39}$/;
const TOOL_PATTERN_RE = /^[a-zA-Z0-9_.*:-]{1,80}$/;
const RESERVED_NAMES = new Set(["add", "list", "remove"]);
const MCP_BLOCKED_HEADERS = new Set(["content-type", "accept", "mcp-session-id", "mcp-protocol-version", "content-length", "host"]);
const PROTOCOL_VERSION = "2025-06-18";
const START_TIMEOUT_MS = 30_000;
const CALL_TIMEOUT_MS = 120_000;
/** How long the model's command waits for a reply; covers an approval the person has to type. */
const REPLY_WAIT_MS = 15 * 60_000;
const POLL_MS = 100;
const FAST_POLL_MS = 5;
const BURST_POLL_MS = 10;
const BURST_WINDOW_MS = 250;
const MAX_STDERR = 4096;

export const mcpConfigPath = (): string => join(configDir(), "mcp.json");
const mcpRequests = (logDir: string) => join(requestsDir(logDir), "mcp");

const POLICY_RANK: Record<McpPolicy, number> = { deny: 3, ask: 2, allow: 1 };

export function matchToolPattern(pattern: string, tool: string): boolean {
  if (pattern === tool) return true;
  if (!pattern.includes("*")) return false;
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replaceAll("*", ".*");
  return new RegExp(`^${escaped}$`).test(tool);
}

/** Resolves effective policy for one tool call: exact match -> most specific wildcard (ties -> strictest) -> server default. */
export function resolveToolPolicy(config: McpServerConfig, tool: string): McpPolicy {
  const map = config.toolPolicies;
  if (!map) return config.policy;
  if (Object.hasOwn(map, tool)) return map[tool]!;
  let best: { literal: number; policy: McpPolicy } | undefined;
  for (const [pat, pol] of Object.entries(map)) {
    if (!pat.includes("*") || !matchToolPattern(pat, tool)) continue;
    const literal = pat.replaceAll("*", "").length;
    if (!best || literal > best.literal || (literal === best.literal && POLICY_RANK[pol] > POLICY_RANK[best.policy])) {
      best = { literal, policy: pol };
    }
  }
  return best?.policy ?? config.policy;
}

function parseToolPolicies(raw: unknown, server: string): Record<string, McpPolicy> {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== "object" || Array.isArray(raw)) throw new Error(`${server}: toolPolicies must be an object mapping tool patterns to allow, ask, or deny`);
  const out: Record<string, McpPolicy> = {};
  for (const [pat, pol] of Object.entries(raw as Record<string, unknown>)) {
    if (!TOOL_PATTERN_RE.test(pat)) throw new Error(`${server}: invalid tool pattern "${pat}"`);
    if (typeof pol !== "string" || !POLICIES.includes(pol as McpPolicy)) throw new Error(`${server}: tool policy for ${pat} must be allow, ask or deny`);
    out[pat] = pol as McpPolicy;
  }
  return out;
}

/** Validates one server entry from mcp.json. */
export function parseServer(name: string, raw: unknown): McpServerConfig {
  if (!SERVER_NAME_RE.test(name) || RESERVED_NAMES.has(name)) throw new Error(`server name ${name} must be lowercase letters, digits and dashes, and not add, list or remove`);
  const o = (raw ?? {}) as Record<string, unknown>;
  const policy = (o.policy ?? "ask") as McpPolicy;
  if (!POLICIES.includes(policy)) throw new Error(`${name}: policy must be allow, ask or deny`);
  if (o.network !== undefined && typeof o.network !== "boolean") throw new Error(`${name}: network must be true or false`);
  const description = typeof o.description === "string" ? o.description.slice(0, 160) : "";
  const explicitSecrets = parseSecretNames(o.secrets);
  const toolPolicies = parseToolPolicies(o.toolPolicies, name);

  let allowedHosts: string[] = [];
  if (o.allowedHosts !== undefined) {
    if (!Array.isArray(o.allowedHosts) || !o.allowedHosts.every((h) => typeof h === "string")) {
      throw new Error(`${name}: allowedHosts must be a list of host rules`);
    }
    allowedHosts = o.allowedHosts.map((h) => { parseHostRule(h); return h; });
  }

  if (o.command !== undefined && o.url !== undefined) {
    throw new Error(`${name}: specify command or url, not both`);
  }
  if (o.url !== undefined) {
    if (allowedHosts.length) throw new Error(`${name}: --allow-host applies only to local stdio servers, not remote --url servers`);
    if (typeof o.url !== "string" || !o.url.trim()) throw new Error(`${name}: url must be a non-empty http(s) URL`);
    let parsed: URL;
    try { parsed = new URL(o.url.trim()); } catch { throw new Error(`${name}: invalid url "${o.url}"`); }
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      throw new Error(`${name}: url must use https:// or http:// (got ${parsed.protocol})`);
    }
    if (parsed.username || parsed.password) {
      throw new Error(`${name}: url must not include credentials; store secrets with tack secret set`);
    }
    if (o.network === false) throw new Error(`${name}: remote MCP server requires network`);
    const headers = parseHeaders(o.headers, `${name}: header`, MCP_BLOCKED_HEADERS);
    const headerSecrets = headerSecretNames(headers);
    const secrets = [...new Set([...explicitSecrets, ...headerSecrets])];
    if (secrets.length > 1 && !headerSecrets.length) {
      throw new Error(`${name}: multiple secrets on a remote server require --header templates (e.g. --header "X-Key: \${SECRET}")`);
    }
    return {
      url: parsed.toString(),
      ...(Object.keys(headers).length ? { headers } : {}),
      description,
      network: true,
      policy,
      ...(Object.keys(toolPolicies).length ? { toolPolicies } : {}),
      secrets,
    };
  }

  if (o.headers !== undefined) throw new Error(`${name}: headers require --url`);
  if (o.network === true && allowedHosts.length > 0) throw new Error(`${name}: use --network or --allow-host, not both`);
  if (!Array.isArray(o.command) || !o.command.length || !o.command.every((c) => typeof c === "string" && c)) throw new Error(`${name}: command must be a non-empty list of strings`);
  return {
    command: o.command as string[],
    description,
    network: o.network === true,
    ...(allowedHosts.length ? { allowedHosts } : {}),
    policy,
    ...(Object.keys(toolPolicies).length ? { toolPolicies } : {}),
    secrets: explicitSecrets,
  };
}

export function loadMcpConfig(path = mcpConfigPath()): Record<string, McpServerConfig> {
  if (!existsSync(path)) return {};
  const raw = JSON.parse(readFileSync(path, "utf8")) as { servers?: Record<string, unknown> };
  return Object.fromEntries(Object.entries(raw.servers ?? {}).map(([n, v]) => [n, parseServer(n, v)]));
}

function saveMcpConfig(servers: Record<string, McpServerConfig>): void {
  mkdirSync(configDir(), { recursive: true, mode: 0o700 });
  writeFileSync(mcpConfigPath(), JSON.stringify({ servers }, null, 2) + "\n", { mode: 0o600 });
  chmodSync(mcpConfigPath(), 0o600);
}

const MCP_USAGE = `usage:
  tack mcp add <name> [--policy allow|ask|deny] [--allow-tool PAT]... [--ask-tool PAT]... [--deny-tool PAT]... [--network | --allow-host HOST...] [--secret NAME]... [--description TEXT] -- <command> [args...]
  tack mcp add <name> --url <https://...> [--policy allow|ask|deny] [--allow-tool PAT]... [--ask-tool PAT]... [--deny-tool PAT]... [--secret NAME]... [--header "Name: Value"]... [--description TEXT]
  tack mcp list
  tack mcp remove <name>
`;

/** Server management, run by the person outside a run. */
export function mcpConfigCli(args: string[]): number {
  const [op, name] = args;
  const servers = loadMcpConfig();
  if (op === "list" && args.length === 1) {
    const lines = Object.entries(servers).map(([n, s]) => {
      const target = s.url
        ? `${s.url}${s.headers && Object.keys(s.headers).length ? `  headers=${Object.keys(s.headers).join(",")}` : ""}`
        : s.command!.join(" ");
      const net = s.allowedHosts?.length ? `allow-host(${s.allowedHosts.join(",")})` : s.network ? "on" : "off";
      const tools = s.toolPolicies && Object.keys(s.toolPolicies).length
        ? `  tools=${Object.entries(s.toolPolicies).map(([k, v]) => `${k}:${v}`).join(",")}`
        : "";
      return `${n}  policy=${s.policy}  network=${net}${tools}${s.secrets.length ? `  secrets=${s.secrets.join(",")}` : ""}\n  ${target}${s.description ? `\n  ${s.description}` : ""}\n`;
    });
    process.stdout.write(lines.join("") || "no MCP servers (tack mcp add <name> -- <command>)\n");
    return 0;
  }
  if (op === "remove" && name && args.length === 2) {
    if (!servers[name]) throw new Error(`no MCP server named ${name}`);
    const { [name]: _, ...rest } = servers;
    saveMcpConfig(rest);
    process.stdout.write(`removed ${name}\n`);
    return 0;
  }
  if (op === "add" && name) {
    const dash = args.indexOf("--");
    if (dash === args.length - 1) throw new Error("give the server's command after --");
    const opts = dash >= 0 ? args.slice(2, dash) : args.slice(2);
    const entry: Record<string, unknown> = { secrets: [] as string[], headers: [] as string[], allowedHosts: [] as string[], toolPolicies: {} as Record<string, McpPolicy> };
    for (let i = 0; i < opts.length; i++) {
      const o = opts[i];
      if (o === "--network") entry.network = true;
      else if (o === "--policy") entry.policy = opts[++i];
      else if (o === "--secret") (entry.secrets as string[]).push(opts[++i] ?? "");
      else if (o === "--allow-host") (entry.allowedHosts as string[]).push(opts[++i] ?? "");
      else if (o === "--allow-tool") (entry.toolPolicies as Record<string, McpPolicy>)[opts[++i] ?? ""] = "allow";
      else if (o === "--ask-tool") (entry.toolPolicies as Record<string, McpPolicy>)[opts[++i] ?? ""] = "ask";
      else if (o === "--deny-tool") (entry.toolPolicies as Record<string, McpPolicy>)[opts[++i] ?? ""] = "deny";
      else if (o === "--url") entry.url = opts[++i] ?? "";
      else if (o === "--header") (entry.headers as string[]).push(opts[++i] ?? "");
      else if (o === "--description") entry.description = opts[++i];
      else throw new Error(`unknown option ${o}\n${MCP_USAGE}`);
    }
    if (dash >= 0) {
      if (entry.url !== undefined) throw new Error("use --url or -- <command>, not both");
      entry.command = args.slice(dash + 1);
    } else if (entry.url === undefined) {
      throw new Error("give --url <url> or the server's command after --");
    }
    if (!(entry.headers as string[]).length) delete entry.headers;
    if (!(entry.allowedHosts as string[]).length) delete entry.allowedHosts;
    if (!Object.keys(entry.toolPolicies as Record<string, McpPolicy>).length) delete entry.toolPolicies;
    const server = parseServer(name, entry);
    saveMcpConfig({ ...servers, [name]: server });
    process.stdout.write(`added ${name} (policy ${server.policy}, network ${server.allowedHosts?.length ? `allow-host:${server.allowedHosts.join(",")}` : server.network ? "on" : "off"})\n`);
    const missing = server.secrets.filter((s) => { try { readSecrets([s]); return false; } catch { return true; } });
    if (missing.length) process.stdout.write(`set its secrets before use: ${missing.map((s) => `tack secret set ${s}`).join("; ")}\n`);
    return 0;
  }
  process.stderr.write(MCP_USAGE);
  return 2;
}

interface McpTool { name: string; description?: string; inputSchema?: unknown }

interface McpTransport {
  readonly name: string;
  readonly config: McpServerConfig;
  readonly started: boolean;
  listTools(): Promise<McpTool[]>;
  callTool(name: string, args: Record<string, unknown>): Promise<{ text: string; isError: boolean }>;
  stop(): void;
}

function formatMcpToolResult(r: {
  content?: Array<Record<string, unknown>>;
  structuredContent?: unknown;
  isError?: boolean;
}): { text: string; isError: boolean } {
  const parts = (r.content ?? []).map((c) => {
    if (c.type === "text") return String(c.text ?? "");
    if (c.type === "resource") {
      const res = (c.resource ?? {}) as Record<string, unknown>;
      return typeof res.text === "string" ? res.text : `[resource ${String(res.uri ?? "")}]`;
    }
    if (c.type === "resource_link") return `[resource ${String(c.uri ?? "")}]`;
    return `[${String(c.type)} ${String(c.mimeType ?? "")} omitted]`;
  });
  if (!parts.length && r.structuredContent !== undefined) parts.push(JSON.stringify(r.structuredContent));
  return { text: parts.join("\n"), isError: r.isError === true };
}

/** One running MCP server: a long-lived stdio process in its own sandbox, speaking JSON-RPC lines. */
class McpServer implements McpTransport {
  private proc?: ChildProcess;
  private proxy?: NetProxy;
  private starting?: Promise<void>;
  private nextId = 1;
  private readonly pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: Timer }>();
  private buf = "";
  private stderr = "";
  private tools?: McpTool[];

  constructor(
    readonly name: string,
    readonly config: McpServerConfig,
    private readonly run: SandboxSpec,
    private readonly onNetwork?: (e: NetEvent) => void,
  ) {}

  get started(): boolean { return !!this.proc; }

  private start(): Promise<void> {
    this.starting ??= this.spawnAndInit();
    return this.starting;
  }

  private async spawnAndInit(): Promise<void> {
    let proxySpec: SandboxProxy | undefined;
    if (this.config.allowedHosts?.length) {
      const started = await startScopedProxy(this.config.allowedHosts, this.run.kind, (e) => this.onNetwork?.(e));
      this.proxy = started.proxy;
      proxySpec = started.spec;
    }
    const spec = isolatedSpec(this.run, this.config.network, proxySpec);
    const argv = wrapCommand(spec, this.config.command!);
    const proc = spawn(argv[0]!, argv.slice(1), {
      cwd: spec.workspace, env: isolatedEnv(spec, readSecrets(this.config.secrets)), stdio: ["pipe", "pipe", "pipe"], detached: true,
    });
    this.proc = proc;
    proc.stdout!.setEncoding("utf8").on("data", (chunk: string) => this.onData(chunk));
    proc.stderr!.setEncoding("utf8").on("data", (chunk: string) => { this.stderr = (this.stderr + chunk).slice(-MAX_STDERR); });
    proc.stdin!.on("error", () => { /* reported through the exit handler */ });
    proc.on("exit", (code, signal) => this.failAll(new Error(`server ${this.name} exited (${signal ?? code})${this.stderr.trim() ? `: ${this.stderr.trim().slice(-800)}` : ""}`)));
    proc.on("error", (e) => this.failAll(new Error(`server ${this.name} could not start: ${e.message}`)));
    await this.request("initialize", {
      protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: "tack", version: "0" },
    }, START_TIMEOUT_MS);
    this.send({ jsonrpc: "2.0", method: "notifications/initialized" });
  }

  private onData(chunk: string): void {
    this.buf += chunk;
    let nl: number;
    while ((nl = this.buf.indexOf("\n")) >= 0) {
      const line = this.buf.slice(0, nl).trim();
      this.buf = this.buf.slice(nl + 1);
      if (!line) continue;
      let msg: { id?: unknown; result?: unknown; error?: { message?: string }; method?: string };
      try { msg = JSON.parse(line); } catch { continue; }
      if (typeof msg.id === "number" && this.pending.has(msg.id) && !msg.method) {
        const p = this.pending.get(msg.id)!;
        this.pending.delete(msg.id);
        clearTimeout(p.timer);
        if (msg.error) p.reject(new Error(msg.error.message ?? "server error"));
        else p.resolve(msg.result);
      } else if (msg.method && msg.id !== undefined) {
        // Requests from the server (sampling, roots, elicitation) are not offered.
        this.send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "not supported by this client" } });
      }
    }
  }

  private send(msg: unknown): void {
    this.proc?.stdin?.write(JSON.stringify(msg) + "\n");
  }

  private request(method: string, params: unknown, timeoutMs: number): Promise<unknown> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`server ${this.name} did not answer ${method} within ${timeoutMs / 1000}s`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.send({ jsonrpc: "2.0", id, method, params });
    });
  }

  private failAll(e: Error): void {
    for (const [, p] of this.pending) { clearTimeout(p.timer); p.reject(e); }
    this.pending.clear();
    this.proc = undefined;
    this.proxy?.stop();
    this.proxy = undefined;
    this.starting = undefined;
    this.tools = undefined;
  }

  async listTools(): Promise<McpTool[]> {
    await this.start();
    if (this.tools) return this.tools;
    const tools: McpTool[] = [];
    let cursor: string | undefined;
    do {
      const r = (await this.request("tools/list", cursor ? { cursor } : {}, CALL_TIMEOUT_MS)) as { tools?: McpTool[]; nextCursor?: string };
      tools.push(...(r.tools ?? []));
      cursor = r.nextCursor;
    } while (cursor);
    this.tools = tools;
    return tools;
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<{ text: string; isError: boolean }> {
    await this.start();
    const r = (await this.request("tools/call", { name, arguments: args }, CALL_TIMEOUT_MS)) as {
      content?: Array<Record<string, unknown>>; structuredContent?: unknown; isError?: boolean;
    };
    return formatMcpToolResult(r);
  }

  stop(): void {
    const pid = this.proc?.pid;
    this.failAll(new Error(`server ${this.name} stopped`));
    if (pid) killGroup(pid);
  }
}

/** A remote MCP server over Streamable HTTP (JSON and SSE replies, Mcp-Session-Id propagation). */
class RemoteMcpServer implements McpTransport {
  private starting?: Promise<void>;
  private nextId = 1;
  private sessionId?: string;
  private tools?: McpTool[];
  private isStarted = false;

  constructor(readonly name: string, readonly config: McpServerConfig) {}

  get started(): boolean { return this.isStarted; }

  private start(): Promise<void> {
    this.starting ??= this.init().catch((e) => {
      this.starting = undefined;
      throw e;
    });
    return this.starting;
  }

  private buildHeaders(base: Record<string, string>): Record<string, string> {
    const secrets = readSecrets(this.config.secrets);
    const withSession = this.sessionId ? { ...base, "mcp-session-id": this.sessionId } : base;
    const resolved = resolveHeaders(this.config.headers, (k) => secrets[k], `MCP server ${this.name}`);
    const headers = mergeHeaders(withSession, resolved, ["content-type", "accept", "mcp-session-id", "mcp-protocol-version"]);
    const templated = new Set(headerSecretNames(this.config.headers));
    if (this.config.secrets.length === 1 && !headers.authorization && !templated.has(this.config.secrets[0]!)) {
      headers.authorization = `Bearer ${secrets[this.config.secrets[0]!]}`;
    }
    return headers;
  }

  private async post(body: unknown, timeoutMs: number, allowEmpty = false): Promise<Response> {
    const resp = await fetch(this.config.url!, {
      method: "POST",
      headers: this.buildHeaders({
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": PROTOCOL_VERSION,
      }),
      body: JSON.stringify(body),
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });
    const sid = resp.headers.get("mcp-session-id");
    if (sid) this.sessionId = sid;
    if (!resp.ok && !(allowEmpty && resp.status === 405)) {
      throw new Error(`HTTP ${resp.status}: ${(await resp.text()).slice(0, 500)}`);
    }
    return resp;
  }

  private async rpc(method: string, params: unknown, timeoutMs: number): Promise<unknown> {
    const id = this.nextId++;
    const resp = await this.post({ jsonrpc: "2.0", id, method, params }, timeoutMs);
    type RpcMsg = { id?: unknown; result?: unknown; error?: { message?: string }; method?: string };
    const extract = (payload: unknown): { matched: true; result: unknown } | { matched: false } => {
      const items = Array.isArray(payload) ? payload : [payload];
      for (const item of items) {
        if (!item || typeof item !== "object") continue;
        const msg = item as RpcMsg;
        if (msg.id === id && !msg.method) {
          if (msg.error) throw new Error(msg.error.message ?? "server error");
          return { matched: true, result: msg.result };
        }
      }
      return { matched: false };
    };
    if (resp.headers.get("content-type")?.includes("text/event-stream")) {
      for await (const ev of readSse(resp)) {
        let parsed: unknown;
        try { parsed = JSON.parse(ev.data); } catch { continue; }
        const hit = extract(parsed);
        if (hit.matched) {
          await resp.body?.cancel().catch(() => {});
          return hit.result;
        }
      }
      throw new Error(`server ${this.name} SSE stream ended without a reply to ${method}`);
    }
    const data = await resp.json();
    const hit = extract(data);
    if (!hit.matched) throw new Error(`server ${this.name} gave no matching JSON-RPC reply to ${method}`);
    return hit.result;
  }

  private async init(): Promise<void> {
    await this.rpc("initialize", {
      protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: "tack", version: "0" },
    }, START_TIMEOUT_MS);
    await this.post({ jsonrpc: "2.0", method: "notifications/initialized" }, START_TIMEOUT_MS, true)
      .then((r) => r.body?.cancel().catch(() => {}));
    this.isStarted = true;
  }

  async listTools(): Promise<McpTool[]> {
    await this.start();
    if (this.tools) return this.tools;
    const tools: McpTool[] = [];
    let cursor: string | undefined;
    do {
      const r = (await this.rpc("tools/list", cursor ? { cursor } : {}, CALL_TIMEOUT_MS)) as { tools?: McpTool[]; nextCursor?: string };
      tools.push(...(r.tools ?? []));
      cursor = r.nextCursor;
    } while (cursor);
    this.tools = tools;
    return tools;
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<{ text: string; isError: boolean }> {
    await this.start();
    const r = (await this.rpc("tools/call", { name, arguments: args }, CALL_TIMEOUT_MS)) as {
      content?: Array<Record<string, unknown>>; structuredContent?: unknown; isError?: boolean;
    };
    return formatMcpToolResult(r);
  }

  stop(): void {
    const sid = this.sessionId;
    this.sessionId = undefined;
    this.starting = undefined;
    this.tools = undefined;
    this.isStarted = false;
    if (sid && this.config.url) {
      let headers: Record<string, string>;
      try {
        headers = this.buildHeaders({ "mcp-session-id": sid, "mcp-protocol-version": PROTOCOL_VERSION });
      } catch {
        headers = { "mcp-session-id": sid, "mcp-protocol-version": PROTOCOL_VERSION };
      }
      fetch(this.config.url, { method: "DELETE", headers, redirect: "error", signal: AbortSignal.timeout(2000) }).catch(() => {});
    }
  }
}

interface McpRequest { op: "servers" | "tools" | "call"; server?: string; tool?: string; arguments?: Record<string, unknown> }
interface McpReply { text: string; is_error: boolean }

/**
 * Serves the model's `tack mcp` requests for one run. Requests arrive as files in requests/mcp; each is
 * handled once, in order, logged as an mcp_call event, and answered with a reply file.
 */
export class McpBroker {
  private readonly servers = new Map<string, McpTransport>();
  private timer?: Timer;
  private burstTimer?: Timer;
  private watcher?: FSWatcher;
  private busy = false;
  private again = false;
  private running = false;
  private warmUntil = 0;
  private readonly dir: string;
  private readonly onExit = () => this.stop();

  constructor(
    configs: Record<string, McpServerConfig>,
    run: SandboxSpec,
    private readonly log: ExecutionLog,
    private readonly approve?: (request: EscapeRequest) => Promise<EscapeDecision>,
  ) {
    for (const [name, config] of Object.entries(configs)) {
      this.servers.set(name, config.url
        ? new RemoteMcpServer(name, config)
        : new McpServer(name, config, run, (e) => this.log.append({ event: "network", source: "mcp", server: name, ...e })));
    }
    this.dir = mcpRequests(canonical(log.dir));
  }

  /** Called just before a tool call is sent to a server; a throw stops the call. Set by the run for its journal. */
  beforeCall?: (server: string, tool: string, args: Record<string, unknown>) => void;

  get names(): string[] { return [...this.servers.keys()]; }
  isStarted(name: string): boolean { return !!this.servers.get(name)?.started; }

  start(): void {
    if (canonical(this.dir) !== this.dir) throw new Error("Unsafe sandbox MCP directory");
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    this.running = true;
    try {
      this.watcher = watch(this.dir, (_ev, name) => {
        if (!name || String(name).endsWith(".req.json")) void this.poll();
      });
      this.watcher.unref?.();
      this.watcher.on("error", () => {});
    } catch {
      /* fallback interval below handles platforms without watch support */
    }
    this.timer = setInterval(() => void this.poll(), POLL_MS);
    this.timer.unref?.();
    void this.poll();
    // Servers run in their own process groups; never leave one behind, even if Tack crashes.
    process.once("exit", this.onExit);
  }

  stop(): void {
    this.running = false;
    this.warmUntil = 0;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    if (this.burstTimer) clearTimeout(this.burstTimer);
    this.burstTimer = undefined;
    this.watcher?.close();
    this.watcher = undefined;
    process.off("exit", this.onExit);
    for (const s of this.servers.values()) s.stop();
  }

  private scheduleBurst(): void {
    if (!this.running || this.burstTimer || Date.now() >= this.warmUntil) return;
    this.burstTimer = setTimeout(() => {
      this.burstTimer = undefined;
      void this.poll();
    }, BURST_POLL_MS);
    this.burstTimer.unref?.();
  }

  /** Handles every waiting request. Exposed for tests. */
  async poll(): Promise<void> {
    if (this.busy) {
      this.again = true;
      return;
    }
    if (!existsSync(this.dir)) return;
    this.busy = true;
    let handled = 0;
    try {
      do {
        this.again = false;
        for (const file of readdirSync(this.dir).filter((f) => f.endsWith(".req.json")).sort()) {
          const id = file.slice(0, -".req.json".length);
          const path = join(this.dir, file);
          let request: McpRequest;
          try {
            request = JSON.parse(readRegularFile(path));
          } catch {
            continue; // still being written
          } finally {
            rmSync(path, { force: true });
          }
          handled++;
          const reply = await this.handle(request);
          const out = join(this.dir, `${id}.reply.json`);
          const tmp = join(this.dir, `${randomUUID()}.part`);
          writeFileSync(tmp, JSON.stringify(reply), { flag: "wx" });
          renameSync(tmp, out);
        }
      } while (this.again && existsSync(this.dir));
    } finally {
      this.busy = false;
      if (handled > 0) this.warmUntil = Date.now() + BURST_WINDOW_MS;
      this.scheduleBurst();
    }
  }

  private async handle(req: McpRequest): Promise<McpReply> {
    const entry: Record<string, unknown> = { event: "mcp_call", op: req.op, server: req.server, tool: req.tool, arguments: req.arguments };
    const finish = (text: string, isError: boolean, extra: Record<string, unknown> = {}): McpReply => {
      this.log.append({ ...entry, ...extra, is_error: isError, output: text });
      return { text, is_error: isError };
    };
    if (req.op === "servers") {
      return finish(this.names.map((n) => {
        const c = this.servers.get(n)!.config;
        return `${n}: ${c.description || "(no description)"} [policy ${c.policy}]`;
      }).join("\n") || "no MCP servers are configured", false);
    }
    const server = req.server ? this.servers.get(req.server) : undefined;
    if (!server) return finish(`no MCP server named ${req.server ?? ""}. Servers: ${this.names.join(", ") || "none"}`, true);
    const defaultPolicy = server.config.policy;
    const hasAllowOrAskOverride = Object.values(server.config.toolPolicies ?? {}).some((p) => p === "allow" || p === "ask");
    try {
      if (req.op === "tools") {
        if (defaultPolicy === "deny" && !hasAllowOrAskOverride) {
          return finish(`MCP server ${server.name} is set to deny; its tools can't be used in this run`, true, { decision: "denied", decided_by: "policy" });
        }
        const tools = await server.listTools();
        return finish(tools.map((t) => `${t.name}: ${t.description ?? ""}\n  arguments: ${JSON.stringify(t.inputSchema ?? {})}`).join("\n") || "this server has no tools", false);
      }
      if (req.op !== "call" || !req.tool) return finish("unknown request", true);
      const policy = resolveToolPolicy(server.config, req.tool);
      if (policy === "deny") {
        const msg = defaultPolicy === "deny" && !hasAllowOrAskOverride
          ? `MCP server ${server.name} is set to deny; its tools can't be used in this run`
          : `MCP tool ${server.name}.${req.tool} is set to deny; it can't be used in this run`;
        return finish(msg, true, { decision: "denied", decided_by: "policy" });
      }
      const args = req.arguments ?? {};
      if (policy === "ask") {
        const decision = this.approve
          ? await this.approve({ command: `MCP ${server.name} ${req.tool} ${JSON.stringify(args)}`, reason: `MCP server ${server.name} asks before calling ${req.tool}`, cwd: "", kind: "mcp" })
          : { approved: false, by: "unattended" as const };
        if (!decision.approved) {
          return finish(decision.by === "unattended"
            ? `denied: MCP server ${server.name} (${req.tool}) needs approval for each call, and this run is unattended`
            : `denied by the person: ${server.name} ${req.tool} was not called`, true, { decision: "denied", decided_by: decision.by });
        }
        entry.decision = "approved";
        entry.decided_by = decision.by;
      }
      this.beforeCall?.(server.name, req.tool, args);
      const r = await server.callTool(req.tool, args);
      return finish(r.text, r.isError);
    } catch (e) {
      return finish(`MCP ${server.name}: ${e instanceof Error ? e.message : String(e)}`, true);
    }
  }
}

/** The prompt section listing configured servers. Stable across runs with the same config, so caching holds. */
export function mcpSection(configs: Record<string, McpServerConfig>): string {
  const names = Object.keys(configs);
  if (!names.length) return "";
  const lines = names.map((n) => {
    const c = configs[n]!;
    const overrides = c.toolPolicies && Object.keys(c.toolPolicies).length
      ? ` (tool policies: ${Object.entries(c.toolPolicies).map(([k, v]) => `${k}=${v}`).join(", ")})`
      : "";
    return `- ${n}: ${c.description || "(no description)"}${c.policy === "ask" ? " (the person approves each call)" : ""}${overrides}`;
  });
  return `\n\nMCP servers. Use their tools from bash: \`tack mcp ${"<server>"}\` lists a server's tools and arguments; \`tack mcp <server> <tool> --json '<arguments>'\` calls one (or give the JSON on stdin). Calls go through Tack and are logged.\n${lines.join("\n")}`;
}

function waitForReply(dir: string, replyName: string, replyPath: string, timeoutMs: number): Promise<boolean> {
  if (existsSync(replyPath)) return Promise.resolve(true);
  return new Promise((resolve) => {
    let done = false;
    let watcher: FSWatcher | undefined;
    let fallback: Timer | undefined;
    let deadline: Timer | undefined;
    let delayMs = FAST_POLL_MS;
    const finish = (found: boolean) => {
      if (done) return;
      done = true;
      if (fallback) clearTimeout(fallback);
      clearTimeout(deadline);
      watcher?.close();
      resolve(found);
    };
    const check = () => {
      if (existsSync(replyPath)) finish(true);
    };
    const scheduleFallback = () => {
      if (done) return;
      fallback = setTimeout(() => {
        check();
        delayMs = Math.min(POLL_MS, delayMs * 2);
        scheduleFallback();
      }, delayMs);
    };
    try {
      watcher = watch(dir, (_ev, name) => {
        if (!name || String(name) === replyName) check();
      });
      watcher.on("error", () => {});
    } catch {
      /* fallback timeout backoff below handles platforms without watch support */
    }
    deadline = setTimeout(() => finish(existsSync(replyPath)), timeoutMs);
    check();
    if (!done) scheduleFallback();
  });
}

/** The model's side: `tack mcp ...` inside a run. Writes a request and prints the reply. */
export async function mcpClientCli(args: string[], logPath: string): Promise<number> {
  const [server, tool, ...rest] = args;
  let request: McpRequest;
  if (!server) request = { op: "servers" };
  else if (!tool) request = { op: "tools", server };
  else {
    let json = "";
    if (rest[0] === "--json" && rest.length === 2) json = rest[1]!;
    else if (rest.length === 0) json = process.stdin.isTTY ? "" : await Bun.stdin.text();
    else {
      process.stderr.write("usage: tack mcp <server> <tool> --json '<arguments>'   (or the JSON on stdin)\n");
      return 2;
    }
    let parsed: unknown = {};
    if (json.trim()) {
      try { parsed = JSON.parse(json); } catch (e) {
        process.stderr.write(`the arguments are not valid JSON: ${e instanceof Error ? e.message : String(e)}\n`);
        return 2;
      }
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      process.stderr.write("the arguments must be a JSON object\n");
      return 2;
    }
    request = { op: "call", server, tool, arguments: parsed as Record<string, unknown> };
  }
  const dir = mcpRequests(dirname(logPath));
  if (!existsSync(dir)) {
    process.stderr.write("MCP is not available in this run\n");
    return 1;
  }
  const id = `${Date.now()}-${randomUUID()}`;
  const replyName = `${id}.reply.json`;
  const req = join(dir, `${id}.req.json`), reply = join(dir, replyName);
  writeFileSync(req + ".part", JSON.stringify(request));
  renameSync(req + ".part", req);
  if (!(await waitForReply(dir, replyName, reply, REPLY_WAIT_MS))) {
    process.stderr.write("no reply from Tack\n");
    return 1;
  }
  const r = JSON.parse(readFileSync(reply, "utf8")) as McpReply;
  rmSync(reply, { force: true });
  (r.is_error ? process.stderr : process.stdout).write(r.text.endsWith("\n") ? r.text : r.text + "\n");
  return r.is_error ? 1 : 0;
}
