/**
 * The local MCP server through which the Gemini CLI calls Tack's tools (see gemini-cli.ts).
 *
 * The CLI's own tools are off, so these are the only tools it has. A call is not run here: it is queued for the
 * provider, which returns it to Tack's turn loop, and the HTTP request stays open until Tack sends the result back
 * in the next turn. Only 127.0.0.1, only with the bearer token made for this server.
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import type { ToolDefinition } from "../types.ts";

export const MCP_SERVER_NAME = "tack";
const PROTOCOL_VERSION = "2025-03-26";

/** A tool call the CLI made and is waiting on. */
export interface BridgeCall {
  name: string;
  arguments: Record<string, unknown>;
  reply(content: string, isError: boolean): void;
}

type Rpc = { jsonrpc?: string; id?: string | number | null; method?: string; params?: Record<string, unknown> };

export class McpBridge {
  readonly token = randomBytes(24).toString("hex");
  private readonly server: ReturnType<typeof Bun.serve>;
  private readonly sessionId = randomBytes(12).toString("hex");
  private readonly waiting = new Set<BridgeCall>();

  /** `onCall` gets each tool call as it arrives. */
  constructor(private readonly tools: ToolDefinition[], private readonly onCall: (call: BridgeCall) => void) {
    this.server = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 0, fetch: (req) => this.handle(req) });
  }

  get url(): string {
    return `http://127.0.0.1:${this.server.port}/mcp`;
  }

  /** Answers every waiting call with an error, then stops the server. */
  close(): void {
    for (const call of [...this.waiting]) call.reply("The run ended before this tool finished.", true);
    this.server.stop(true);
  }

  private authorized(req: Request): boolean {
    const got = Buffer.from(req.headers.get("authorization") ?? "");
    const want = Buffer.from(`Bearer ${this.token}`);
    return got.length === want.length && timingSafeEqual(got, want);
  }

  private async handle(req: Request): Promise<Response> {
    if (!this.authorized(req)) return new Response("unauthorized", { status: 401 });
    if (req.method === "DELETE") return new Response(null, { status: 200 });
    if (req.method !== "POST") return new Response("method not allowed", { status: 405, headers: { allow: "POST, DELETE" } });
    let body: Rpc | Rpc[];
    try {
      body = (await req.json()) as Rpc | Rpc[];
    } catch {
      return this.json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } });
    }
    if (Array.isArray(body)) {
      const out = (await Promise.all(body.map((m) => this.answer(m)))).filter((r) => r !== undefined);
      return out.length ? this.json(out) : new Response(null, { status: 202 });
    }
    const out = await this.answer(body);
    return out === undefined ? new Response(null, { status: 202 }) : this.json(out);
  }

  private json(payload: unknown): Response {
    return new Response(JSON.stringify(payload), {
      headers: { "content-type": "application/json", "mcp-session-id": this.sessionId },
    });
  }

  /** The JSON-RPC reply to one message, or undefined for a notification. */
  private async answer(m: Rpc): Promise<Record<string, unknown> | undefined> {
    if (m.id === undefined || m.id === null) return undefined;
    const ok = (result: unknown) => ({ jsonrpc: "2.0", id: m.id, result });
    switch (m.method) {
      case "initialize":
        return ok({
          protocolVersion: typeof m.params?.protocolVersion === "string" ? m.params.protocolVersion : PROTOCOL_VERSION,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: MCP_SERVER_NAME, version: "1" },
        });
      case "ping":
        return ok({});
      case "tools/list":
        return ok({ tools: this.tools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.input_schema })) });
      case "tools/call": {
        const name = String(m.params?.name ?? "");
        const args = m.params?.arguments;
        if (!this.tools.some((t) => t.name === name)) return ok({ content: [{ type: "text", text: `Unknown tool: ${name}` }], isError: true });
        const result = await new Promise<{ content: string; isError: boolean }>((resolve) => {
          const call: BridgeCall = {
            name,
            arguments: args && typeof args === "object" && !Array.isArray(args) ? (args as Record<string, unknown>) : {},
            reply: (content, isError) => {
              if (!this.waiting.delete(call)) return;
              resolve({ content, isError });
            },
          };
          this.waiting.add(call);
          this.onCall(call);
        });
        return ok({ content: [{ type: "text", text: result.content }], isError: result.isError });
      }
      default:
        return { jsonrpc: "2.0", id: m.id, error: { code: -32601, message: `method not found: ${m.method}` } };
    }
  }
}
