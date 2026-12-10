/**
 * Mock Anthropic / OpenAI Responses / ChatGPT auth servers. The API mocks reject
 * request shapes the real APIs reject, so a passing e2e run means the harness
 * produced valid requests every turn.
 */
import { createHash } from "node:crypto";

type Json = Record<string, any>;

export function validateAnthropic(body: Json): string | null {
  if (!Array.isArray(body.system) || !body.system[0]?.cache_control) return "system must be an array with cache_control";
  const msgs: Json[] = body.messages;
  if (!msgs?.length) return "no messages";
  if (msgs[0]!.role !== "user") return "first message must be user";
  for (let i = 0; i < msgs.length; i++) {
    const m = msgs[i]!;
    if (i > 0 && m.role === msgs[i - 1]!.role) return `messages ${i - 1} and ${i} have the same role`;
    if (!Array.isArray(m.content) || m.content.length === 0) return `message ${i} has empty content`;
    let sawOther = false;
    for (const b of m.content) {
      if (b.type === "text" && !String(b.text).trim()) return `message ${i} has an empty text block`;
      if (m.role === "assistant" && b.type === "image") return `message ${i}: image in assistant turn`;
      if (m.role === "assistant" && b.type === "tool_result") return `message ${i}: tool_result in assistant turn`;
      if (b.type === "tool_result" && sawOther) return `message ${i}: tool_result after other content`;
      if (b.type !== "tool_result") sawOther = true;
    }
    const uses = m.role === "assistant" ? m.content.filter((b: Json) => b.type === "tool_use").map((b: Json) => b.id) : [];
    if (uses.length) {
      const next = msgs[i + 1];
      const results = next ? next.content.filter((b: Json) => b.type === "tool_result").map((b: Json) => b.tool_use_id) : [];
      for (const u of uses) if (!results.includes(u)) return `tool_use ${u} has no tool_result in the next message`;
    }
    if (m.role === "user") {
      const prevUses = i > 0 ? msgs[i - 1]!.content.filter((b: Json) => b.type === "tool_use").map((b: Json) => b.id) : [];
      for (const b of m.content) if (b.type === "tool_result" && !prevUses.includes(b.tool_use_id)) return `tool_result ${b.tool_use_id} has no tool_use`;
    }
  }
  if (msgs[msgs.length - 1]!.role !== "user") return "last message must be user";
  return null;
}

export function validateResponses(body: Json): string | null {
  if (body.store !== false) return "store must be false";
  if (body.stream !== true) return "stream must be true";
  const input: Json[] = body.input;
  if (input[0]?.role !== "developer") return "first input item must be a developer message";
  const calls = new Set<string>();
  const answered = new Set<string>();
  for (const it of input) {
    if (it.role === "system") return "system role items are rejected";
    if (it.type === "function_call") calls.add(it.call_id);
    if (it.type === "function_call_output") {
      if (!calls.has(it.call_id)) return `function_call_output ${it.call_id} before/without its call`;
      answered.add(it.call_id);
    }
    if (it.type === "message" && it.role === "assistant" && it.content.some((c: Json) => c.type !== "output_text")) return "assistant content must be output_text";
    if (it.type === "message" && it.role === "user" && it.content.some((c: Json) => c.type !== "input_text" && c.type !== "input_image")) return "bad user content type";
  }
  for (const c of calls) if (!answered.has(c)) return `function_call ${c} has no output`;
  for (const t of body.tools ?? []) if (t.type !== "function") return "tools must be function tools";
  return null;
}

export interface Recorded {
  bodies: Json[];
  errors: string[];
}

export function anthropicServer(script: (turn: number, body: Json) => Json): { url: string; rec: Recorded; stop: () => void } {
  const rec: Recorded = { bodies: [], errors: [] };
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      if (req.headers.get("x-api-key") !== "test-key") return new Response("bad key", { status: 401 });
      const body = (await req.json()) as Json;
      rec.bodies.push(body);
      const problem = validateAnthropic(body);
      if (problem) {
        rec.errors.push(problem);
        return Response.json({ type: "error", error: { type: "invalid_request_error", message: problem } }, { status: 400 });
      }
      try {
        const out = script(rec.bodies.length, body);
        const message = { id: "msg", type: "message", role: "assistant", model: body.model, usage: { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 50, cache_creation_input_tokens: 10 }, ...out };
        // A script can give its own event list (stream_events) to test errors and dropped streams.
        // no_stream answers with the whole message, as a proxy that ignores `stream` would.
        if (body.stream && !out.no_stream) return anthropicStream(out.stream_events ?? anthropicEvents(message), out.drop_after);
        return Response.json(message);
      } catch (e) {
        rec.errors.push(`script: ${(e as Error).message}`);
        return Response.json({ type: "error", error: { message: (e as Error).message } }, { status: 400 });
      }
    },
  });
  return { url: `http://127.0.0.1:${server.port}`, rec, stop: () => server.stop(true) };
}

/** The event sequence the Messages API streams for a whole message: text and tool input arrive in small pieces. */
export function anthropicEvents(message: Json): Json[] {
  const { content = [], usage = {}, stop_reason, ...rest } = message;
  const pieces = (s: string, n = 5) => s.match(new RegExp(`[\\s\\S]{1,${n}}`, "g")) ?? [];
  const events: Json[] = [{ type: "message_start", message: { ...rest, content: [], stop_reason: null, usage: { ...usage, output_tokens: 1 } } }];
  content.forEach((block: Json, index: number) => {
    if (block.type === "text") {
      events.push({ type: "content_block_start", index, content_block: { type: "text", text: "" } });
      for (const p of pieces(block.text)) events.push({ type: "content_block_delta", index, delta: { type: "text_delta", text: p } });
    } else if (block.type === "tool_use") {
      events.push({ type: "content_block_start", index, content_block: { type: "tool_use", id: block.id, name: block.name, input: {} } });
      for (const p of pieces(JSON.stringify(block.input ?? {}), 7)) events.push({ type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: p } });
    } else if (block.type === "thinking") {
      events.push({ type: "content_block_start", index, content_block: { type: "thinking", thinking: "", signature: "" } });
      for (const p of pieces(block.thinking)) events.push({ type: "content_block_delta", index, delta: { type: "thinking_delta", thinking: p } });
      events.push({ type: "content_block_delta", index, delta: { type: "signature_delta", signature: block.signature ?? "sig" } });
    } else {
      events.push({ type: "content_block_start", index, content_block: block });
    }
    events.push({ type: "content_block_stop", index });
    if (index === 0) events.push({ type: "ping" });
  });
  events.push({ type: "message_delta", delta: { stop_reason, stop_sequence: null }, usage: { output_tokens: usage.output_tokens ?? 0 } });
  events.push({ type: "message_stop" });
  return events;
}

/** Streams events as text/event-stream; drop_after cuts the stream after that many events, as a dropped connection does. */
function anthropicStream(events: Json[], dropAfter?: number): Response {
  const lines = events.slice(0, dropAfter ?? events.length).map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
  return new Response(lines.join(""), { headers: { "content-type": "text/event-stream" } });
}

function sse(events: Json[], dropAfterFirst = false): Response {
  const enc = new TextEncoder();
  const stream = new ReadableStream({
    start(ctrl) {
      for (let i = 0; i < events.length; i++) {
        ctrl.enqueue(enc.encode(`event: ${events[i]!.type}\ndata: ${JSON.stringify(events[i])}\n\n`));
        if (dropAfterFirst) {
          ctrl.close();
          return;
        }
      }
      ctrl.close();
    },
  });
  return new Response(stream, { headers: { "content-type": "text/event-stream" } });
}

export function responsesServer(opts: {
  token: (auth: string | null) => boolean;
  script: (body: Json) => Json[];
  dropFirstFinal?: boolean;
  /** Fixed usage, or computed per request. */
  usage?: Json | ((body: Json) => Json);
}): { url: string; rec: Recorded & { unauthorized: number }; stop: () => void } {
  const rec = { bodies: [] as Json[], errors: [] as string[], unauthorized: 0 };
  let dropped = false;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      if (!opts.token(req.headers.get("authorization"))) {
        rec.unauthorized++;
        return Response.json({ error: { message: "invalid token" } }, { status: 401 });
      }
      const body = (await req.json()) as Json;
      rec.bodies.push(body);
      const problem = validateResponses(body);
      if (problem) {
        rec.errors.push(problem);
        return Response.json({ error: { message: problem } }, { status: 400 });
      }
      const output = opts.script(body);
      const isFinal = !output.some((o) => o.type === "function_call");
      const completed = {
        type: "response.completed",
        response: { status: "completed", output, usage: (typeof opts.usage === "function" ? opts.usage(body) : opts.usage) ?? { input_tokens: 200, output_tokens: 30, input_tokens_details: { cached_tokens: 120 } } },
      };
      if (opts.dropFirstFinal && isFinal && !dropped) {
        dropped = true;
        return sse([{ type: "response.created", response: {} }, completed], true);
      }
      return sse([{ type: "response.created", response: {} }, { type: "response.output_text.delta", delta: "x" }, completed]);
    },
  });
  return { url: `http://127.0.0.1:${server.port}`, rec, stop: () => server.stop(true) };
}

function jwt(claims: Json): string {
  const b = (o: Json) => Buffer.from(JSON.stringify(o)).toString("base64url");
  return `${b({ alg: "RS256", typ: "JWT" })}.${b(claims)}.sig`;
}

export function authServer() {
  const st = {
    challenge: "",
    nonce: "",
    redirect: "",
    clientId: "oaiapp_test123",
    authorizeParams: null as URLSearchParams | null,
    refresh: new Set<string>(),
    access: new Set<string>(),
    revoked: new Set<string>(),
    n: 0,
    refreshCount: 0,
  };
  let base = "";
  const issue = () => {
    st.n++;
    const at = `at-${st.n}`;
    const rt = `rt-${st.n}`;
    st.access.add(at);
    st.refresh.add(rt);
    return { at, rt };
  };
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const u = new URL(req.url);
      if (req.method === "GET" && u.pathname === "/api/accounts/authorize") {
        const p = u.searchParams;
        st.authorizeParams = p;
        st.challenge = p.get("code_challenge") ?? "";
        st.nonce = p.get("nonce") ?? "";
        st.redirect = p.get("redirect_uri") ?? "";
        const cb = new URL(st.redirect);
        cb.searchParams.set("code", "code-xyz");
        cb.searchParams.set("scope", "chatgpt.tokens.use.direct email offline_access openid profile resource.invoke");
        cb.searchParams.set("state", p.get("state") ?? "");
        cb.searchParams.set("client_id", st.clientId);
        return Response.redirect(cb.toString(), 302);
      }
      if (req.method === "POST" && u.pathname === "/api/accounts/oauth/token") {
        const f = new URLSearchParams(await req.text());
        if (f.get("client_id") !== st.clientId) return Response.json({ error: "invalid_client" }, { status: 400 });
        if (f.get("resource") !== "https://api.openai.com/v1") return Response.json({ error: "invalid_target" }, { status: 400 });
        if (f.get("grant_type") === "authorization_code") {
          const ok =
            f.get("code") === "code-xyz" &&
            f.get("redirect_uri") === st.redirect &&
            createHash("sha256").update(f.get("code_verifier") ?? "").digest("base64url") === st.challenge;
          if (!ok) return Response.json({ error: "invalid_grant" }, { status: 400 });
          const { at, rt } = issue();
          return Response.json({
            access_token: at,
            refresh_token: rt,
            token_type: "Bearer",
            expires_in: 3600,
            scope: "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct",
            id_token: jwt({ iss: base, aud: st.clientId, nonce: st.nonce, sub: "user-1", email: "dusk@example.com", exp: Math.floor(Date.now() / 1000) + 3600 }),
          });
        }
        if (f.get("grant_type") === "refresh_token") {
          const old = f.get("refresh_token") ?? "";
          if (!st.refresh.has(old)) return Response.json({ error: "invalid_grant" }, { status: 400 });
          st.refresh.delete(old);
          st.refreshCount++;
          await Bun.sleep(150); // widen the race window for the lock test
          const { at, rt } = issue();
          return Response.json({ access_token: at, refresh_token: rt, token_type: "Bearer", expires_in: 3600, scope: "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct" });
        }
      }
      return new Response("not found", { status: 404 });
    },
  });
  base = `http://127.0.0.1:${server.port}`;
  const validToken = (auth: string | null) => {
    const t = auth?.replace(/^Bearer /, "") ?? "";
    return st.access.has(t) && !st.revoked.has(t);
  };
  return { url: base, st, validToken, stop: () => server.stop(true) };
}

/** What one Chat Completions turn returns; arguments are streamed in two pieces to test reassembly. */
export interface ChatTurn {
  content?: string;
  reasoning?: string;
  toolCalls?: Array<{ id: string; name: string; arguments: Json }>;
  finish?: string;
  usage?: Json;
}

/** Checks the request shape every Chat Completions provider expects. */
export function validateChat(body: Json): string | null {
  const msgs = body.messages as Json[] | undefined;
  if (!Array.isArray(msgs) || msgs[0]?.role !== "system") return "messages must start with the system message";
  if (body.stream !== true) return "stream must be true";
  const open = new Set<string>();
  for (const m of msgs) {
    if (m.role === "assistant") for (const c of (m.tool_calls as Json[] | undefined) ?? []) open.add(c.id as string);
    if (m.role === "tool") {
      if (!open.delete(m.tool_call_id as string)) return `tool message for unknown call ${m.tool_call_id}`;
    } else if (m.role !== "assistant" && open.size) return "every tool call needs its tool message before the next user message";
  }
  return null;
}

export function chatServer(script: (turn: number, body: Json) => ChatTurn, key = "test-key"): { url: string; rec: Recorded & { headers: Headers[] }; stop: () => void } {
  const rec = { bodies: [] as Json[], errors: [] as string[], headers: [] as Headers[] };
  const enc = new TextEncoder();
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      if (new URL(req.url).pathname !== "/v1/chat/completions") return new Response("not found", { status: 404 });
      if (req.headers.get("authorization") !== `Bearer ${key}`) return new Response("bad key", { status: 401 });
      const body = (await req.json()) as Json;
      rec.bodies.push(body);
      rec.headers.push(req.headers);
      const problem = validateChat(body);
      if (problem) {
        rec.errors.push(problem);
        return Response.json({ error: { message: problem } }, { status: 400 });
      }
      const t = script(rec.bodies.length, body);
      const chunks: Json[] = [];
      if (t.reasoning) chunks.push({ choices: [{ index: 0, delta: { reasoning_content: t.reasoning } }] });
      if (t.content) for (const piece of [t.content.slice(0, 3), t.content.slice(3)]) if (piece) chunks.push({ choices: [{ index: 0, delta: { content: piece } }] });
      (t.toolCalls ?? []).forEach((c, index) => {
        const args = JSON.stringify(c.arguments);
        chunks.push({ choices: [{ index: 0, delta: { tool_calls: [{ index, id: c.id, type: "function", function: { name: c.name, arguments: args.slice(0, 5) } }] } }] });
        chunks.push({ choices: [{ index: 0, delta: { tool_calls: [{ index, function: { arguments: args.slice(5) } }] } }] });
      });
      chunks.push({ choices: [{ index: 0, delta: {}, finish_reason: t.finish ?? (t.toolCalls?.length ? "tool_calls" : "stop") }] });
      chunks.push({ choices: [], usage: t.usage ?? { prompt_tokens: 1000, completion_tokens: 50, prompt_tokens_details: { cached_tokens: 600 } } });
      const stream = new ReadableStream({
        start(ctrl) {
          for (const c of chunks) ctrl.enqueue(enc.encode(`data: ${JSON.stringify(c)}\n\n`));
          ctrl.enqueue(enc.encode("data: [DONE]\n\n"));
          ctrl.close();
        },
      });
      return new Response(stream, { headers: { "content-type": "text/event-stream" } });
    },
  });
  return { url: `http://127.0.0.1:${server.port}/v1`, rec, stop: () => server.stop(true) };
}
