/**
 * A stand-in for the Gemini CLI in headless stream-json mode. It records what it was started with to
 * $FAKE_GEMINI_LOG, calls Tack's tools over the MCP server named in its system settings, and answers.
 * Prompts: "READ:<path>" reads one file, "TWICE:<a>,<b>" reads two at once, "FAIL" exits with an error,
 * anything else is echoed.
 */
import { appendFileSync, readFileSync } from "node:fs";

const argv = process.argv.slice(2);
const flag = (name: string) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined);
const settings = JSON.parse(readFileSync(process.env.GEMINI_CLI_SYSTEM_SETTINGS_PATH!, "utf8"));
const prompt = await new Response(Bun.stdin.stream()).text();
const resume = flag("--resume");
appendFileSync(process.env.FAKE_GEMINI_LOG!, JSON.stringify({
  argv, settings, cwd: process.cwd(), prompt, resume,
  system: readFileSync(process.env.GEMINI_SYSTEM_MD!, "utf8"),
  apiKeys: ["GEMINI_API_KEY", "GOOGLE_API_KEY"].filter((k) => process.env[k]),
}) + "\n");

const emit = (e: Record<string, unknown>) => process.stdout.write(JSON.stringify({ timestamp: new Date().toISOString(), ...e }) + "\n");
const session = resume ?? `s-${process.pid}`;
emit({ type: "init", session_id: session, model: flag("--model") ?? "auto" });

if (prompt.includes("FAIL")) {
  process.stderr.write("Please sign in: run gemini and choose Login with Google\n");
  process.exit(41);
}

const server = settings.mcpServers.tack;
let id = 0;
const rpc = async (method: string, params: Record<string, unknown> = {}) => {
  const res = await fetch(server.httpUrl, {
    method: "POST",
    headers: { "content-type": "application/json", ...server.headers },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }),
  });
  return ((await res.json()) as { result: any }).result;
};
await rpc("initialize", { protocolVersion: "2025-03-26" });
const tools = (await rpc("tools/list")).tools.map((t: { name: string }) => t.name);
const read = async (path: string) => {
  emit({ type: "tool_use", tool_name: "read", tool_id: `t${id}`, parameters: { path } });
  const r = await rpc("tools/call", { name: "read", arguments: { path } });
  return (r.content[0].text as string).split("\n").find((l: string) => l.includes("|"))?.split("|").pop()?.trim() ?? r.content[0].text;
};

const lines = prompt.trim().split("\n");
const last = lines.find((l) => /^(READ|TWICE):/.test(l)) ?? lines.at(-1)!;
let answer: string;
if (last.startsWith("READ:")) answer = `got: ${await read(last.slice(5).trim())}`;
else if (last.startsWith("TWICE:")) answer = `got: ${(await Promise.all(last.slice(6).split(",").map((p) => read(p.trim())))).join(" + ")}`;
else answer = `echo: ${last} (tools: ${tools.join(",")})`;
emit({ type: "message", role: "assistant", content: answer.slice(0, 5), delta: true });
emit({ type: "message", role: "assistant", content: answer.slice(5), delta: true });
emit({ type: "result", status: "success", session_id: session, stats: { total_tokens: 1300, input_tokens: 1200, output_tokens: 100, cached: 800, input: 400, duration_ms: 5, tool_calls: 0 } });
process.exit(0);
