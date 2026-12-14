/**
 * One short live run per provider, to check against the real service what the mock tests can't: the key, the
 * address, the wire format, tool calls, usage and price. Each run is capped at $0.10 with --max-cost.
 *
 *   bun scripts/live-check.ts                 # every check whose key is set (environment or tack secret store)
 *   bun scripts/live-check.ts gemini openrouter-anthropic
 *
 * A check passes when the run completes, calls the read tool, answers with the token from the file it read,
 * stays within the cap, its log verifies, and the API key appears nowhere in the run's files. Keys are never
 * printed. Uses the real config folder (where `tack secret set` stores keys), like any Tack run.
 */
import { mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { CATALOG } from "../src/providers/catalog.ts";
import { storedSecret } from "../src/secrets.ts";

export const CAP_USD = 0.1;

export interface Check { id: string; provider: string; model: string; why: string }

export const CHECKS: readonly Check[] = [
  { id: "deepseek", provider: "deepseek", model: "deepseek-v4-pro", why: "Chat Completions with a stored key: proves this script end to end" },
  { id: "deepseek-flash", provider: "deepseek", model: "deepseek-flash", why: "DeepSeek V4.1 Flash over Chat Completions (1M context, thinking + vision)" },
  { id: "abliteration", provider: "abliteration", model: "abliterated-model-large-v2", why: "Abliteration AI Large V2 over Chat Completions (1M context, reasoning_effort)" },
  { id: "abliteration-flash", provider: "abliteration", model: "abliterated-model-large-flash", why: "Abliteration AI Large Flash over Chat Completions (1M context, vision)" },
  { id: "gemini", provider: "gemini", model: "gemini-3.1-pro-preview", why: "native Gemini API: functionCall, thought signatures, implicit cache" },
  { id: "openrouter", provider: "openrouter", model: "~anthropic/claude-sonnet-latest", why: "OpenRouter over Chat Completions (the default model)" },
  { id: "openrouter-anthropic", provider: "openrouter", model: "anthropic/claude-sonnet-5.5", why: "OpenRouter over the Anthropic Messages format" },
  { id: "fireworks", provider: "fireworks", model: "accounts/fireworks/models/glm-5p3", why: "Fireworks over Chat Completions" },
  { id: "minimax", provider: "minimax", model: "MiniMax-M3", why: "MiniMax over the Anthropic Messages format" },
  { id: "vercel", provider: "vercel-ai-gateway", model: "anthropic/claude-sonnet-5.5", why: "Vercel AI Gateway over the Anthropic Messages format" },
];

const CLI = resolve(import.meta.dir, "..", "src", "index.ts");

/** Every file under a directory, recursively. */
function files(dir: string): string[] {
  return readdirSync(dir, { recursive: true, encoding: "utf8" }).map((f) => join(dir, f)).filter((p) => statSync(p).isFile());
}

interface Result { id: string; status: "pass" | "fail" | "skipped"; detail: string }

async function runCheck(c: Check): Promise<Result> {
  const keyEnv = CATALOG[c.provider]!.keyEnv;
  const key = process.env[keyEnv] ?? storedSecret(keyEnv)
    ?? (c.provider === "abliteration" ? (process.env.ABLIT_KEY ?? storedSecret("ABLIT_KEY")) : undefined);
  if (!key) return { id: c.id, status: "skipped", detail: `no ${keyEnv} (store it with: tack secret set ${keyEnv})` };
  const ws = mkdtempSync(join(tmpdir(), `tack-live-${c.id}-`));
  const token = `tack-live-${randomBytes(6).toString("hex")}`;
  writeFileSync(join(ws, "secret.txt"), `${token}\n`);
  const p = Bun.spawn(["bun", CLI, "--provider", c.provider, "--model", c.model, "-w", ws, "--max-cost", String(CAP_USD), "--max-turns", "6", "--json",
    "Read secret.txt with the read tool, then reply with exactly its contents and nothing else."], { cwd: ws, stdout: "pipe", stderr: "pipe", stdin: "ignore" });
  const [stdout, stderr] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
  await p.exited;
  const problems: string[] = [];
  let outcome: { reason?: string; result?: string; cost_usd?: number; log?: string; log_intact?: boolean } = {};
  try { outcome = JSON.parse(stdout.trim().split("\n").at(-1) ?? "{}"); } catch { problems.push("no JSON outcome"); }
  if (outcome.reason !== "completed") problems.push(`ended ${outcome.reason ?? "without an outcome"}: ${stderr.trim().split("\n").at(-1)?.slice(0, 200) ?? ""}`);
  if (!outcome.result?.includes(token)) problems.push("the answer doesn't contain the token from secret.txt");
  if ((outcome.cost_usd ?? 0) > CAP_USD) problems.push(`cost $${outcome.cost_usd} is over the cap`);
  const events = outcome.log ? readFileSync(outcome.log, "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, any>) : [];
  if (!events.some((e) => e.event === "tool_exec" && e.name === "read")) problems.push("no read tool call");
  if (outcome.log_intact !== true) problems.push("log not intact");
  if (outcome.log) {
    const v = Bun.spawnSync(["bun", CLI, "verify", outcome.log]);
    if (v.exitCode !== 0) problems.push(`tack verify failed: ${v.stdout.toString().trim()}`);
  }
  if (files(ws).some((f) => readFileSync(f).includes(key))) problems.push("the API key appears in the run's files");
  const turns = events.filter((e) => e.event === "model_turn");
  const cache = turns.map((e) => e.usage?.cacheReadTokens ?? 0).join("/");
  const detail = `${turns.length} turns, $${(outcome.cost_usd ?? 0).toFixed(4)}, cache reads per turn ${cache || "-"}`;
  return { id: c.id, status: problems.length ? "fail" : "pass", detail: problems.length ? `${problems.join("; ")} (${detail})` : detail };
}

async function main(): Promise<number> {
  const wanted = Bun.argv.slice(2);
  const unknown = wanted.filter((w) => !CHECKS.some((c) => c.id === w));
  if (unknown.length) { console.error(`unknown check: ${unknown.join(", ")}; choose from ${CHECKS.map((c) => c.id).join(", ")}`); return 2; }
  let failed = 0;
  for (const c of CHECKS.filter((c) => !wanted.length || wanted.includes(c.id))) {
    const r = await runCheck(c);
    if (r.status === "fail") failed++;
    console.log(`${r.status.toUpperCase().padEnd(7)} ${r.id.padEnd(21)} ${r.detail}`);
  }
  return failed ? 1 : 0;
}

if (import.meta.main) process.exit(await main());
