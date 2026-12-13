/**
 * "Sign in with ChatGPT" for open-source / locally hosted clients, following
 * https://developers.openai.com/siwc/token-sharing-open-source/sign-in
 *
 * Authorization code + PKCE, dynamic client registration on first sign-in
 * (client_id=dynamic_agent_client, the callback returns the issued client_id),
 * loopback redirect on 127.0.0.1, rotating refresh tokens. Inference then goes to
 * https://api.openai.com/v1/responses with the access token, not to chatgpt.com backend-api.
 */
import { spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { configDir } from "../paths.ts";
export { configDir } from "../paths.ts";
import { join } from "node:path";
import type { ResponsesAuth } from "./responses.ts";

const RESOURCE = "https://api.openai.com/v1";
const SCOPES = "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct";
const PLAN_SCOPE = "chatgpt.tokens.use.direct";
const AGENT_NAME = "minimal-harness";
const CALLBACK_PATH = "/auth/callback";
const REFRESH_MARGIN_MS = 2 * 60_000;

const authBase = () => (process.env.MH_CHATGPT_AUTH_BASE ?? "https://auth.openai.com").replace(/\/$/, "");

const credsPath = () => join(configDir(), "chatgpt.json");

export interface ChatGPTCreds {
  client_id: string;
  access_token: string;
  refresh_token: string;
  /** ms since epoch */
  expires_at: number;
  scope: string;
  earliest_refresh_at?: unknown;
  sub?: string;
  email?: string;
}

function writeSecret(path: string, data: unknown): void {
  mkdirSync(configDir(), { recursive: true, mode: 0o700 });
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
  renameSync(tmp, path);
}

export function readCreds(): ChatGPTCreds | null {
  try {
    return JSON.parse(readFileSync(credsPath(), "utf8")) as ChatGPTCreds;
  } catch {
    return null;
  }
}

export function logoutChatGPT(): boolean {
  if (!existsSync(credsPath())) return false;
  unlinkSync(credsPath());
  return true;
}

/** Stable, opaque per-host id (urn:uuid form), created once. */
function hostId(): string {
  const path = join(configDir(), "host.json");
  try {
    const id = (JSON.parse(readFileSync(path, "utf8")) as { ext_agent_host_id?: string }).ext_agent_host_id;
    if (id) return id;
  } catch {
    /* create below */
  }
  const id = `urn:uuid:${randomUUID()}`;
  writeSecret(path, { ext_agent_host_id: id });
  return id;
}

class TokenError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

async function tokenRequest(form: Record<string, string>): Promise<Record<string, unknown>> {
  const resp = await fetch(`${authBase()}/api/accounts/oauth/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body: new URLSearchParams(form).toString(),
    signal: AbortSignal.timeout(60_000),
  });
  const text = await resp.text();
  let json: Record<string, unknown> = {};
  try {
    json = JSON.parse(text);
  } catch {
    /* non-JSON error */
  }
  if (!resp.ok) {
    const code = String(json.error ?? `http_${resp.status}`);
    throw new TokenError(resp.status, code, `token endpoint ${resp.status}: ${code} ${String(json.error_description ?? text.slice(0, 300))}`);
  }
  return json;
}

function credsFromTokenResponse(tok: Record<string, unknown>, clientId: string, prev?: ChatGPTCreds): ChatGPTCreds {
  const access = tok.access_token;
  if (typeof access !== "string" || !access) throw new Error("token response has no access_token");
  const refresh = typeof tok.refresh_token === "string" && tok.refresh_token ? tok.refresh_token : prev?.refresh_token;
  if (!refresh) throw new Error("token response has no refresh_token (was offline_access granted?)");
  const scope = typeof tok.scope === "string" ? tok.scope : (prev?.scope ?? "");
  return {
    client_id: clientId,
    access_token: access,
    refresh_token: refresh,
    expires_at: Date.now() + Number(tok.expires_in ?? 3600) * 1000,
    scope,
    earliest_refresh_at: tok.earliest_refresh_at,
    sub: prev?.sub,
    email: prev?.email,
  };
}

/**
 * Checks the ID token claims. Per OIDC Core 3.1.3.7 (6), a token received directly
 * from the token endpoint over TLS may rely on TLS for issuer authenticity, so the
 * signature is not re-checked here; nonce, audience, expiry and issuer are.
 */
function checkIdToken(idToken: string, clientId: string, nonce: string): { sub?: string; email?: string } {
  const payload = idToken.split(".")[1];
  if (!payload) throw new Error("malformed id_token");
  const c = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as Record<string, unknown>;
  if (c.nonce !== nonce) throw new Error("id_token nonce mismatch");
  const aud = Array.isArray(c.aud) ? c.aud : [c.aud];
  if (!aud.includes(clientId)) throw new Error("id_token audience is not this client");
  if (typeof c.exp === "number" && c.exp * 1000 < Date.now() - 60_000) throw new Error("id_token expired");
  const iss = String(c.iss ?? "").replace(/\/$/, "");
  if (iss !== authBase()) throw new Error(`id_token issuer ${iss} is not ${authBase()}`);
  return { sub: typeof c.sub === "string" ? c.sub : undefined, email: typeof c.email === "string" ? c.email : undefined };
}

function openBrowser(url: string): void {
  const cmd = process.platform === "darwin" ? ["open", url] : process.platform === "win32" ? ["cmd", "/c", "start", "", url] : ["xdg-open", url];
  try {
    const p = spawn(cmd[0]!, cmd.slice(1), { stdio: "ignore", detached: true });
    p.on("error", () => {});
    p.unref();
  } catch {
    /* print-only fallback */
  }
}

export async function loginChatGPT(opts: {
  port?: number; openBrowser: boolean; log: (s: string) => void;
  /** A running TUI owns stdin. Keep a pasted redirect out of the conversation and its history. */
  prompt?: (url: string, signal: AbortSignal) => Promise<string | null>;
}): Promise<ChatGPTCreds> {
  const existing = readCreds();
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const state = randomBytes(16).toString("base64url");
  const nonce = randomBytes(16).toString("base64url");

  let deliver: (u: URL) => void = () => {};
  const callback = new Promise<URL>((res) => (deliver = res));

  let server: ReturnType<typeof Bun.serve> | null = null;
  const firstPort = opts.port ?? 1455;
  for (let p = firstPort; p < firstPort + 10 && !server; p++) {
    try {
      server = Bun.serve({
        hostname: "127.0.0.1",
        port: p,
        fetch(req) {
          const u = new URL(req.url);
          if (u.pathname !== CALLBACK_PATH) return new Response("Not found", { status: 404 });
          deliver(u);
          const ok = !u.searchParams.get("error");
          return new Response(ok ? "Signed in. You can close this tab." : `Sign-in failed: ${u.searchParams.get("error")}`, {
            headers: { "content-type": "text/plain; charset=utf-8" },
          });
        },
      });
    } catch {
      server = null;
    }
  }
  if (!server) throw new Error(`could not listen on 127.0.0.1:${firstPort}-${firstPort + 9}`);
  const redirectUri = `http://127.0.0.1:${server.port}${CALLBACK_PATH}`;

  const params = new URLSearchParams({
    client_id: existing?.client_id ?? "dynamic_agent_client",
    ext_agent_host_id: hostId(),
    response_type: "code",
    redirect_uri: redirectUri,
    scope: SCOPES,
    resource: RESOURCE,
    state,
    nonce,
    code_challenge: challenge,
    code_challenge_method: "S256",
  });
  if (!existing?.client_id) params.set("agent_name_hint", AGENT_NAME);
  const url = `${authBase()}/api/accounts/authorize?${params.toString()}`;

  const onStdin = (chunk: string | Buffer) => {
    for (const line of String(chunk).split(/\r?\n/)) {
      const t = line.trim();
      if (!t.includes("code=") && !t.includes("error=")) continue;
      try {
        deliver(new URL(t));
      } catch {
        /* not a URL */
      }
    }
  };
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let cb: URL;
  try {
    const waits = [callback, new Promise<URL>((_, reject) => {
      timer = setTimeout(() => reject(new Error("sign-in timed out after 10 minutes")), 10 * 60_000);
      timer.unref();
    })];
    if (opts.prompt) {
      waits.push(opts.prompt(url, controller.signal).then(text => {
        if (!text) throw new Error("Sign-in cancelled.");
        try { return new URL(text); } catch { throw new Error("Invalid redirect URL."); }
      }));
    } else {
      opts.log(`Open this URL to sign in with ChatGPT:\n\n${url}\n`);
      opts.log(`Waiting for the callback on ${redirectUri}.\nOn a remote machine, either forward the port (ssh -L ${server.port}:127.0.0.1:${server.port} host)\nor paste the full URL your browser was sent to here and press Enter.`);
      if (process.stdin.isTTY) process.stdin.on("data", onStdin);
    }
    if (opts.openBrowser) openBrowser(url);
    cb = await Promise.race(waits);
  } finally {
    clearTimeout(timer);
    controller.abort();
    // Graceful stop: let the "Signed in" page reach the browser first.
    void server.stop(false);
    if (!opts.prompt && process.stdin.isTTY) {
      process.stdin.off("data", onStdin);
      process.stdin.pause();
    }
  }

  const err = cb.searchParams.get("error");
  if (err) throw new Error(`sign-in failed: ${err} ${cb.searchParams.get("error_description") ?? ""}`.trim());
  if (cb.searchParams.get("state") !== state) throw new Error("sign-in failed: state mismatch (possible stale or forged callback)");
  const code = cb.searchParams.get("code");
  if (!code) throw new Error("sign-in failed: callback has no code");
  const clientId = cb.searchParams.get("client_id") ?? existing?.client_id;
  if (!clientId) throw new Error("sign-in failed: callback has no client_id");

  const tok = await tokenRequest({
    grant_type: "authorization_code",
    client_id: clientId,
    code,
    code_verifier: verifier,
    redirect_uri: redirectUri,
    resource: RESOURCE,
  });
  const creds = credsFromTokenResponse(tok, clientId);
  if (!creds.scope.split(/\s+/).includes(PLAN_SCOPE)) {
    throw new Error(`signed in, but "${PLAN_SCOPE}" was not granted (granted: "${creds.scope}"). This account cannot use plan usage here.`);
  }
  if (typeof tok.id_token === "string") Object.assign(creds, checkIdToken(tok.id_token, clientId, nonce));
  writeSecret(credsPath(), creds);
  return creds;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Cross-process lock so parallel runs sharing one sign-in don't burn the rotating refresh token. */
async function withLock<T>(fn: () => Promise<T>): Promise<T> {
  const lock = `${credsPath()}.lock`;
  mkdirSync(configDir(), { recursive: true, mode: 0o700 });
  const deadline = Date.now() + 60_000;
  let fd: number | null = null;
  while (fd === null) {
    try {
      fd = openSync(lock, "wx", 0o600);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      try {
        if (Date.now() - statSync(lock).mtimeMs > 60_000) unlinkSync(lock);
      } catch {
        /* raced */
      }
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${lock}`);
      await sleep(100 + Math.random() * 150);
    }
  }
  try {
    return await fn();
  } finally {
    closeSync(fd);
    try {
      unlinkSync(lock);
    } catch {
      /* ignore */
    }
  }
}

export class ChatGPTAuth implements ResponsesAuth {
  private lastToken: string | undefined;

  async token(): Promise<string> {
    let c = readCreds();
    if (!c) throw new Error("Not signed in to ChatGPT. Run: tack login chatgpt");
    if (c.expires_at - REFRESH_MARGIN_MS <= Date.now()) c = await this.refresh(false);
    this.lastToken = c.access_token;
    return c.access_token;
  }

  async onUnauthorized(): Promise<boolean> {
    try {
      await this.refresh(true);
      return true;
    } catch {
      return false;
    }
  }

  private refresh(force: boolean): Promise<ChatGPTCreds> {
    return withLock(async () => {
      const c = readCreds();
      if (!c) throw new Error("Not signed in to ChatGPT. Run: tack login chatgpt");
      // Another process may have refreshed while we waited for the lock.
      if (!force && c.expires_at - REFRESH_MARGIN_MS > Date.now()) return c;
      if (force && this.lastToken && c.access_token !== this.lastToken) return c;
      let tok: Record<string, unknown>;
      try {
        tok = await tokenRequest({ grant_type: "refresh_token", client_id: c.client_id, refresh_token: c.refresh_token, resource: RESOURCE });
      } catch (e) {
        if (e instanceof TokenError && (e.code === "invalid_grant" || e.status === 400 || e.status === 401)) {
          throw new Error(`ChatGPT session expired or was revoked (${e.message}). Run: tack login chatgpt`);
        }
        throw e;
      }
      const next = credsFromTokenResponse(tok, c.client_id, c);
      writeSecret(credsPath(), next);
      return next;
    });
  }
}
