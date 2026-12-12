import { hasLoopback } from "./host.ts";

type Handler = (req: Request) => Promise<Response>;
const handlers = new Map<string, Handler>();
let next = 0;
let original: typeof fetch;

async function dispatch(req: Request) {
  const handler = handlers.get(new URL(req.url).origin);
  if (!handler) throw Error("No fixture for " + req.url);
  return handler(req);
}

/** Keep real HTTP in CI. On hosts without listeners, use the same request handlers in memory. */
export function serveMock({ fetch: handle }: { fetch: Handler }) {
  if (!hasLoopback) return serveIpcMock(handle);
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: handle });
  return { url: `http://127.0.0.1:${server.port}`, stop: () => server.stop(true) };
}

export function serveIpcMock(handle: Handler) {
  const url = `https://tack-fixture-${++next}.invalid`;
  if (!handlers.size) {
    original = globalThis.fetch;
    globalThis.fetch = ((input, init) => dispatch(new Request(input, init))) as typeof fetch;
  }
  handlers.set(url, handle);
  return {
    url,
    stop() {
      if (handlers.delete(url) && !handlers.size) globalThis.fetch = original;
    },
  };
}

function usesMockTransport(args: string[], env: NodeJS.ProcessEnv) {
  return handlers.size > 0 && [...args, ...Object.values(env)].some(value =>
    value?.startsWith("https://tack-fixture-") && handlers.has(new URL(value).origin));
}

export interface MockRequest {
  id: number;
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: string;
}

export type MockReply = { id: number } & ({ status: number; headers: Record<string, string> } | { chunk: Uint8Array } | { done: true });

/** Preserve SSE chunk boundaries, delays and early disconnects across real CLI process exits. */
async function answerMock(req: MockRequest, child: Pick<Bun.Subprocess, "exitCode" | "signalCode" | "send">) {
  let response: Response;
  try { response = await dispatch(new Request(req.url, req)); }
  catch (e) { response = new Response(String(e), { status: 400 }); }
  const active = () => child.exitCode === null && child.signalCode === null;
  if (!active()) return;
  child.send({ id: req.id, status: response.status, headers: Object.fromEntries(response.headers) });
  if (response.body) {
    for await (const chunk of response.body) {
      if (!active()) return;
      child.send({ id: req.id, chunk });
    }
  }
  if (active()) child.send({ id: req.id, done: true });
}

export function spawnFixture(cli: string, args: string[], env: NodeJS.ProcessEnv, cwd: string) {
  const offline = usesMockTransport(args, env);
  const preloads = offline ? ["--preload", import.meta.dir + "/mock-fetch.ts"] : [];
  return Bun.spawn([process.execPath, ...preloads, cli, ...args], {
    cwd, env, stdin: "ignore", stdout: "pipe", stderr: "pipe",
    ...(offline ? { ipc: answerMock } : {}),
  });
}
