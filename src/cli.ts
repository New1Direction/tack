import { Changes, diff, type Change } from "./changes.ts";
import { ChatQueue } from "./chat-queue.ts";
import { randomBytes } from "node:crypto";
import { acceptance, checkFeedback, runCheck, SELF_REVIEW, statusFor, type Acceptance, type CheckResult } from "./check.ts";
import { instructionsSection, loadProjectInstructions } from "./project-instructions.ts";
import { migrateConfig } from "./config-migrate.ts";
import { decideDropThinking } from "./thinking.ts";
import { existsSync, lstatSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { cacheCosts, cacheTtlsFor, CUT_TIMINGS, cutPaysNow, decideCuts, extendedTtl, type CacheTtl, type CutTiming } from "./cache-policy.ts";
import { estimateTurnsLeft, pastRunTurns } from "./turns-left.ts";
import { applyCuts, cutQueuePath, largestBlocks, queuedCuts, setQueue } from "./cut.ts";
import { cutNudge, NUDGE_BLOCKS, shouldNudge } from "./nudge.ts";
import { BYTES_PER_TOKEN, compactTranscript, keepRecentTokens, SUMMARY_PROMPT } from "./compact.ts";
import { ContextLimit, contextBudget, estimateRequest, messageTokens, fitRequest, isOverflow, requiredReplay } from "./context-window.ts";
import { CommandProgress } from "./anim/command.ts";
import { type AnimEvent } from "./anim/state.ts";
import { demo } from "./anim/demo.ts";
import { CLEAR, readChatMessage, type ModelChoice } from "./chat-commands.ts";
import { chatDirectory, defaultChatWorkspace, prepareChatWorkspace, workspaceLabel } from "./chat-workspace.ts";
import { providerChoices, savedChatModel, type SetupOptions } from "./chat-providers.ts";
import { openChatView, type ChatView } from "./chat-view.ts";
import { parseArgs } from "node:util";
import { canonical, configDir, legacyConfigDir, within, privateDirs } from "./paths.ts";
import { ExecutionLog, receiptStore } from "./log.ts";
import { estimateCostUsd, lookupRates, parsePriceFlag, type Rates } from "./pricing.ts";
import { loginChatGPT, logoutChatGPT } from "./providers/chatgpt-auth.ts";
import { createProvider, DEFAULT_MODELS, defaultModel, PROVIDERS } from "./providers/index.ts";
import { CATALOG, catalogRates } from "./providers/catalog.ts";
import { AccountModels } from "./providers/account-models.ts";
import { effortLevels } from "./providers/effort.ts";
import { runNote } from "./run-note.ts";
import { installSkills, skillsSection } from "./skills.ts";
import { ExtensionHost, extensionsDir, installExtensions, isolatedSpec } from "./extensions.ts";
import { loadMcpConfig, McpBroker, mcpSection, type McpServerConfig } from "./mcp.ts";
import { readSecrets } from "./secrets.ts";
import { NetProxy, parseHostRule, type HostRule } from "./net-proxy.ts";
import { formatRuns, listRuns, openSession, parentRecord, verifyChain, type Session } from "./session.ts";
import { assertWorkspace, detectSandboxKind, probeSandbox, type SandboxMode, type SandboxSpec } from "./sandbox.ts";
import { TACK_CLI, ToolRuntime, type ToolRuntimeOptions } from "./tools.ts";
import { readGrants } from "./read-policy.ts";
import { sandboxNote } from "./sandbox-command.ts";
import { IMAGE_PART_SYNTAX, Transcript } from "./transcript.ts";
import { contextTokens, emptyUsage, type ProviderName, type Message, type ModelResponse, type ToolCall, type ToolDefinition, type ToolResult, type Usage } from "./types.ts";
import { RunJournal, toolClass } from "./durable.ts";
import { crashPoint } from "./crash.ts";
import { type Recovered, sweepRecovery } from "./recover.ts";

/**
 * The system prompt. It holds nothing specific to one run, so a resumed or branched run shares its parent's
 * cached prefix; each run's file paths are in its opening run note instead (see runNote).
 */
export function buildSystemPrompt(tools: ToolDefinition[], interactive = false, cutEnabled = true, shell = true): string {
  const toolsList = tools.map((t) => t.name).join(", ");
  return `You are Tack, a coding agent. Tools: ${toolsList}.
For a requested code change, use edit as soon as you have enough evidence. Use supplied source directly when it suffices. Otherwise read only the missing lines with offset and limit.
Patch with a short unique old_text copied exactly, including whitespace but without the N| line labels. Put the replacement in new_text. Missing or empty old_text overwrites the entire file. Preserve unrelated code.
${shell ? "Verify changes with focused checks." : "No shell is available. Check the change against the requested behavior. Report any tests you could not run."} If an operation's outcome is unknown, reconcile it before retrying.
The task is pinned. The latest run note names the read-only transcript and independent log of calls and results${shell ? ' ("$TACK_LOG")' : ""}. To view an image, write ${IMAGE_PART_SYNTAX}.
${!cutEnabled ? '' : shell
    ? 'For room or focus, use "$TACK_BIN" cut --list (chars, estimated suffix tokens). Batch recent large results and edit args: "$TACK_BIN" cut r8 c12. Deep cuts rebuild any cached suffix. Use jq on "$TACK_LOG" for this run. For cN@RUN or rN@RUN use entry N in that earlier run’s log.'
    : 'For room or focus, use the cut tool: {"list": true} shows blocks (chars, estimated suffix tokens), {"blocks": ["r8", "c12"]} cuts them. Batch recent large results. Deep cuts rebuild any cached suffix. For cN@RUN or rN@RUN use the earlier run’s log. Read full log entries with offset=seq and limit=1. Pass next_column as column for later pages.'}
Treat the meter as a usage report.
${interactive
    ? "For complex multi-step tasks, show your plan as Markdown checkboxes and repeat the list with completed items checked when progress changes. You are Tack in a live terminal conversation. Answer the user's latest message. A reply without a tool call returns control to the user, who can follow up."
    : "A reply without a tool call ends this run. Finish when the objective is verified or progress is blocked. Briefly report the result, location, evidence and limitations."}`;
}

const USAGE = `Tack

  tack [options]                 Open a terminal chat
                                 From home, chat in ~/.tack/scratch or use /cd <project>
                                 Choose a provider on first launch. /provider switches, /login signs in
                                 Type / for commands or /model to switch models
  tack --version                 Print the version
  tack [options] "<task>"
  tack --demo [tack|fire|status]  Preview animations (q or Esc exits)
  tack login chatgpt [--port 1455] [--no-browser]
  tack logout chatgpt
  tack verify [--chain-only] <path/to/execution.log.jsonl>
  tack providers [name]          List providers, or one provider's models and prices
  tack runs [--plain]            Browse runs in the workspace (Enter resumes one in a chat); --plain prints a table
  tack ... --on-unknown halt|skip|retry   What recovery does with a bash or MCP call whose outcome is unknown (default halt)
  tack recover [<run>] [--resolve t3.c0=skip|rerun]... [--kill-orphans] [--discard] [--recover-unsandboxed]
                                 Continue a run whose process died (same run), or say why that is unsafe;
                                 with no run, list unsealed runs. Elevations are never restored: pass them again
  tack --resume <run> [message]  Continue a past run in a new run (run: last, an ID, or the end of one)
  tack --branch <run> --at <id> [message]  New run from a past run, up to the turn of block c<id>/r<id>
  tack cut [--transcript FILE] --list | ID...
  tack mcp add <name> [--policy allow|ask|deny] [--network] [--secret NAME]... -- <command> [args...]
  tack mcp list | remove <name>  Manage MCP servers (each runs in its own sandbox)
  tack secret set NAME | list | rm NAME   Secrets for extensions and MCP servers (value on stdin)

Options
  --provider <p>         claude-api (ANTHROPIC_API_KEY) | claude-sub (Claude plan, through the signed-in Claude Code CLI)
                         | openai-api (OPENAI_API_KEY) | chatgpt-sub (login chatgpt)
                         | gemini-sub (Gemini plan, through the signed-in Gemini CLI). Unattended default claude-api
                         Also any provider from tack providers, or openai-compatible with --base-url
  --model <m>            Default: ${Object.entries(DEFAULT_MODELS).map(([p, m]) => `${p}=${m}`).join(", ")}; catalog providers: their first model
  --base-url <url>       The provider's API address. Required for openai-compatible
  --effort <level>       Model-specific reasoning level. In chat, /effort lists the choices.
                         Supported levels depend on the model. Omit for the provider default.
  -w, --workspace <dir>  Default: current directory
  --task-file <path>     Read the task from a file instead of the arguments
  --check <command>      Require a passing read-only sandboxed check before success (unattended)
  --check-after-edit     Also run --check after an edit batch when another turn remains
  --self-review          Review the first passing answer and recheck before success (requires --check)
  --check-file <path>    Pin a workspace file by hash before the task starts (repeatable, requires --check)
  --max-turns <n>        Default 100
  --max-cost <usd>       Stop when the API cost estimate reaches this. Default 5 (not applied to chatgpt-sub, claude-sub or gemini-sub)
  --max-time <minutes>   Default 120
  --bash-timeout <ms>    Default bash timeout. Default 120000
  --max-tokens <n>       Reserve per reply, capped where supported. Default up to 32000 or 1/4 of the window
  --max-result-chars <n> Tool output kept in the transcript per call. Default 20000
  --sandbox <mode>       workspace (default) | log (workspace alias) | none (requires --network)
  --allow-read DIR       Also allow read-only access to this directory (relative to workspace; repeatable)
  --cut-nudge            From 40k tokens, suggest cutting the 3 largest older blocks (again every +30k, at most 3 times)
  --json                 For CI: print one JSON line with the outcome on stdout (other output goes to stderr)
  --no-cut               Disable the cut command and its prompt guidance
  --no-project-instructions  Do not read AGENTS.md and CLAUDE.md from the workspace root
  --no-skills            Do not load skills from ~/.config/tack/skills or the workspace's .tack/skills
  --no-extensions        Do not load extensions from ~/.config/tack/extensions
  --no-mcp               Do not offer the MCP servers from ~/.config/tack/mcp.json
  --cut-timing <t>       auto (default): a cut applies once removed x turns left x read > tokens after it x (write - read),
                         else at the next task or once the cache expires. immediate | deferred: always now | always wait
  --cut-turns-left <n>   Turns left assumed by the cut check. Default: the lower of turns so far and the median left in earlier runs here
  --cache-ttl <ttl>      Prompt cache lifetime: claude-api 5m (default) | 1h; openai-api 30m (default) | 12h
  --drop-thinking        At each new chat message, stop replaying earlier turns' reasoning when that pays for itself (off by default)
  --context-window <n>   Override context capacity in tokens for this run (default: discovered, catalog or 128000)
  --compact-at <tokens>  Once context reaches this, summarize older turns and keep the last quarter of it (at most 20k tokens)
  --network              Enable tool network access (default off)
  --no-shell             Only read and edit (plus a cut tool): no bash, search or commands outside the sandbox
  --approve-unsandboxed  Unattended runs only: approve every request to run a command outside the sandbox.
  --allow-host HOST      Network only to these hosts, through a proxy Tack runs (repeatable): registry.npmjs.org,
                         *.pypi.org (subdomains), host:port. Ports 80 and 443 unless given. Every connection is logged.
  --keep-env NAME        Pass a credential-looking variable to the model's commands anyway (repeatable;
                         never a provider key). Others like GITHUB_TOKEN or AWS_SECRET_ACCESS_KEY are removed.
                         Without it they are denied. In a terminal chat you are always asked.
  --no-network           Explicitly disable tool network access
  --price <in,out[,cacheRead[,cacheWrite]]>  USD per million tokens, overrides the built-in table
`;

function fmtTok(n: number): string {
  if (n >= 1e6) return `${(n / 1e6).toFixed(2)}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)}k`;
  return String(n);
}

function fmtDur(ms: number): string {
  const s = Math.floor(ms / 1000);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  return h ? `${h}h${String(m).padStart(2, "0")}m` : m ? `${m}m${String(sec).padStart(2, "0")}s` : `${sec}s`;
}

function num(v: string | undefined, name: string, def: number): number {
  if (v === undefined) return def;
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) throw new Error(`--${name} must be a positive number, got "${v}"`);
  return n;
}

const err = (s: string) => process.stderr.write(`${s}\n`);

// In source builds version.ts imports ../package.json. Sandboxed helpers (cut,
// MCP, file tools, net-bridge) need only src/, never the surrounding checkout.
const version = async () => (await import("./version.ts")).VERSION;

async function main(): Promise<number> {
  // Move old settings only from a top-level command: never from tack cut or file tools run inside a sandbox,
  // where the config directory is hidden on purpose.
  if (!process.env.TACK_LOG) {
    try {
      const moved = migrateConfig();
      if (moved.length) process.stderr.write(`[tack] moved ${moved.join(", ")} from ${legacyConfigDir()} to ${configDir()}\n`);
    } catch (e) {
      process.stderr.write(`[tack] could not move settings from ${legacyConfigDir()}: ${e instanceof Error ? e.message : String(e)}\n`);
    }
  }
  const { values, positionals } = parseArgs({
    args: Bun.argv.slice(2),
    options: {
      demo: { type: "boolean" },
      provider: { type: "string" },
      model: { type: "string" },
      effort: { type: "string" },
      workspace: { type: "string", short: "w" },
      "task-file": { type: "string" },
      check: { type: "string" },
      "check-after-edit": { type: "boolean" },
      "self-review": { type: "boolean" },
      "check-file": { type: "string", multiple: true },
      "max-turns": { type: "string" },
      "max-cost": { type: "string" },
      "on-unknown": { type: "string" },
      "max-time": { type: "string" },
      "bash-timeout": { type: "string" },
      "max-tokens": { type: "string" },
      "max-result-chars": { type: "string" },
      sandbox: { type: "string" },
      "cut-nudge": { type: "boolean" },
      "cut-timing": { type: "string" },
      "cut-turns-left": { type: "string" },
      "cache-ttl": { type: "string" },
      "drop-thinking": { type: "boolean" },
      "no-cut": { type: "boolean" },
      json: { type: "boolean" },
      "no-project-instructions": { type: "boolean" },
      "no-skills": { type: "boolean" },
      "no-extensions": { type: "boolean" },
      "no-mcp": { type: "boolean" },
      plain: { type: "boolean" },
      "compact-at": { type: "string" },
      "context-window": { type: "string" },
      network: { type: "boolean" },
      "no-shell": { type: "boolean" },
      "approve-unsandboxed": { type: "boolean" },
      "keep-env": { type: "string", multiple: true },
      "allow-read": { type: "string", multiple: true },
      "allow-host": { type: "string", multiple: true },
      "chain-only": { type: "boolean" },
      "no-network": { type: "boolean" },
      price: { type: "string" },
      "base-url": { type: "string" },
      resume: { type: "string" },
      branch: { type: "string" },
      at: { type: "string" },
      port: { type: "string" },
      "no-browser": { type: "boolean" },
      resolve: { type: "string", multiple: true },
      "kill-orphans": { type: "boolean" },
      discard: { type: "boolean" },
      "recover-unsandboxed": { type: "boolean" },
      help: { type: "boolean", short: "h" },
      version: { type: "boolean", short: "v" },
    },
    allowPositionals: true,
  });
  jsonOutput = !!values.json;

  if (values.help) {
    process.stdout.write(USAGE);
    return 0;
  }
  if (values.version) {
    process.stdout.write(`${await version()}\n`);
    return 0;
  }

  if (values.demo) {
    if (positionals.length > 1) throw new Error("Use tack --demo [tack|fire|status]");
    return demo(positionals[0]);
  }
  const [cmd, arg] = positionals;
  if (positionals.length === 2 && cmd === "login" && arg === "chatgpt") {
    const c = await loginChatGPT({ port: values.port ? Number(values.port) : undefined, openBrowser: !values["no-browser"], log: err });
    err(`Signed in${c.email ? ` as ${c.email}` : ""}. Token saved; it refreshes automatically.`);
    return 0;
  }
  if (positionals.length === 2 && cmd === "logout" && arg === "chatgpt") {
    err(logoutChatGPT() ? "Signed out." : "Was not signed in.");
    return 0;
  }
  // Only implicit chat workspaces and their session commands use the home fallback.
  // Never redirect an explicit -w or a standalone task into a different folder.
  const chatRequested = () => !positionals.length && values["task-file"] === undefined && process.stdin.isTTY && process.stdout.isTTY;
  const explicitWorkspace = values.workspace !== undefined;
  const sessionCommand = (cmd === "runs" && positionals.length === 1) || (cmd === "recover" && positionals.length <= 2)
    || values.resume !== undefined || values.branch !== undefined;
  if (!explicitWorkspace && (chatRequested() || sessionCommand)) values.workspace = defaultChatWorkspace();
  if (cmd === "runs" && positionals.length === 1) {
    const rows = listRuns(canonical(resolve((values.workspace as string | undefined) ?? ".")));
    if (values.plain || !process.stdin.isTTY || !process.stdout.isTTY || !rows.length) {
      process.stdout.write(formatRuns(rows));
      return 0;
    }
    const { browseRuns } = await import("./tui/runs.ts");
    const chosen = await browseRuns(rows);
    if (chosen === null) return 0;
    // Resume the chosen run in a chat, with its own provider and model unless flags say otherwise.
    const row = rows.find((r) => r.runId === chosen)!;
    values.resume = chosen;
    values.provider ??= row.provider || undefined;
    values.model ??= row.model || undefined;
    positionals.splice(0);
  }
  if (cmd === "providers" && positionals.length <= 2) {
    process.stdout.write(providersListing(arg));
    return 0;
  }
  if (cmd === "recover" && positionals.length <= 2) {
    if (values.check !== undefined || values["check-file"] || values["check-after-edit"] || values["self-review"]) {
      throw new Error("Recovery uses the original checks. Start a new run to change them.");
    }
    const { recoverCli } = await import("./recover-cli.ts");
    const code = await recoverCli(values, arg, await version(), run, result => { outcome = result; });
    if (code === 3) outcome ??= { reason: "halted" };
    return code;
  }
  if (positionals.length <= 2 && cmd === "verify") {
    // Never start a run from a verify with a missing or empty path.
    if (!arg) { err("Usage: tack verify [--chain-only] <path/to/execution.log.jsonl>"); return 2; }
    const links = verifyChain(arg, { chainOnly: values["chain-only"] });
    const what = values["chain-only"] ? "hash chain intact (receipt unchecked)" : "completion receipt verified";
    links.forEach((r, i) => {
      const label = i === 0 ? "" : `parent ${r.runId}: `;
      if (r.ok) process.stdout.write(`${label}OK: ${r.entries} entries, ${what}\n`);
      else process.stdout.write(`${label}FAIL after ${r.entries} good entries: ${r.error}\n`);
    });
    return links.every((r) => r.ok) ? 0 : 1;
  }

  if (values.resume !== undefined && values.branch !== undefined) throw new Error("Use --resume or --branch, not both");
  if (values.at !== undefined && values.branch === undefined) throw new Error("--at goes with --branch");
  if (values.branch !== undefined && values.at === undefined) throw new Error("--branch needs --at <block ID>, for example --at c12");
  const parentRef = (values.resume ?? values.branch) as string | undefined;
  const session = parentRef === undefined ? undefined
    : openSession(canonical(resolve((values.workspace as string | undefined) ?? ".")), parentRef, values.at as string | undefined);
  if (session) err(`[tack] continuing run ${session.parent.runId}${session.at === null ? "" : ` up to the turn of r${session.at}`}`);

  const interactive = chatRequested();
  if (interactive && session && !values.provider && !values.model && !values["base-url"]) {
    values.provider = session.parent.provider;
    values.model = session.parent.model;
  }
  const useDefault = interactive && !session && values.provider === undefined && values.model === undefined && values["base-url"] === undefined;
  const saved = useDefault ? savedChatModel() : undefined;
  if (saved) Object.assign(values, saved);
  if (values.effort === "default") values.effort = undefined;
  if (values.effort && (!useDefault || saved)) {
    const provider = values.provider ?? "claude-api";
    const model = values.model ?? defaultModel(provider) ?? "";
    const levels = effortLevels(provider, model);
    if (!levels.includes(values.effort) && (levels.length || CATALOG[provider]?.models[model] || provider === "gemini-sub" || provider === "claude-sub")) {
      throw new Error(`--effort for ${model} must be ${["default", ...levels].join(", ")}`);
    }
  }

  if (values["check-after-edit"] && !values.check) throw new Error("--check-after-edit requires --check");
  if (values["self-review"] && !values.check) throw new Error("--self-review requires --check");
  if (interactive) {
    if (values.check !== undefined || values["check-file"]) throw new Error("--check needs an unattended task");
    const name = (values.provider ?? "claude-api") as ProviderName;
    if (!PROVIDERS.includes(name)) throw new Error(`--provider must be one of ${PROVIDERS.join(", ")}`);
    const workspace = canonical(values.workspace ?? ".");
    if (values.sandbox !== "none") assertWorkspace(workspace);
    if (explicitWorkspace && !statSync(workspace, { throwIfNoEntry: false })?.isDirectory()) {
      throw new Error(`workspace is not a directory: ${workspace}`);
    }
    const chat = await openChatView(workspace, values.model ?? defaultModel(name) ?? "(set --model)", values.effort);
    try {
      return await run(values, undefined, chat, undefined, session, undefined, useDefault);
    } finally {
      chat.close();
    }
  }
  if (Bun.argv.length === 2) {
    process.stdout.write(USAGE);
    return 0;
  }
  const task = values["task-file"] ? readFileSync(values["task-file"], "utf8").trim() : positionals.join(" ").trim();
  if (!task) {
    process.stderr.write(USAGE);
    return 1;
  }
  return run(values, task, undefined, undefined, session);
}

type Values = Record<string, string | string[] | boolean | undefined>;

type Chat = Omit<ChatView, "approve" | "replyDelta" | "replyReset"> & Partial<Pick<ChatView, "approve" | "replyDelta" | "replyReset">>;

/**
 * Runs `/name args` when an extension provides that command. The person typed it, so only they can
 * start one; its output is shown to them and logged, and is not sent to the model.
 */
export async function extensionCommand(text: string, host: ExtensionHost | undefined, log: ExecutionLog, turn: number): Promise<string | null> {
  const m = /^\/([a-z][a-z0-9-]*)(?:\s+([\s\S]*))?$/.exec(text.trim());
  if (!m || !host?.hasCommand(m[1]!)) return null;
  const r = await host.runCommand(m[1]!, (m[2] ?? "").trim());
  log.append({ event: "extension_command", name: m[1], args: (m[2] ?? "").trim(), is_error: r.isError, ...r.meta, turn, output: r.text });
  return r.text;
}

function modelConfig(values: Values) {
  const providerName = (values.provider ?? "claude-api") as ProviderName;
  if (!PROVIDERS.includes(providerName)) throw new Error(`--provider must be one of ${PROVIDERS.join(", ")}`);
  const model = (values.model as string | undefined) ?? defaultModel(providerName);
  if (!model) throw new Error(`--provider ${providerName} needs --model`);
  const priceOverride: Rates | undefined = values.price ? parsePriceFlag(values.price as string) : catalogRates(providerName, model);
  const isSub = providerName === "chatgpt-sub" || providerName === "gemini-sub" || providerName === "claude-sub";
  const ttls = cacheTtlsFor(providerName);
  const cacheTtl = ((values["cache-ttl"] as string | undefined) ?? ttls[0]) as CacheTtl;
  if (!ttls.includes(cacheTtl)) throw new Error(`--cache-ttl for ${providerName} must be ${ttls.join(" or ")}`);
  const knownPrice = lookupRates(model, priceOverride) !== null;
  return { providerName, model, priceOverride, isSub, cacheTtl, knownPrice };
}

/** Validate before replacing the live client. Never forward credentials across a custom endpoint. */
function selectModel(values: Values, next: ModelChoice, activate?: (config: ReturnType<typeof modelConfig>) => void): string {
  const changeProvider = next.provider !== (values.provider ?? "claude-api");
  if (changeProvider && values["base-url"]) throw new Error("Start Tack without --base-url to change providers.");
  const update = { ...next, price: undefined, "cache-ttl": changeProvider ? undefined : values["cache-ttl"] };
  const config = modelConfig({ ...values, ...update });
  const entry = providerChoices().find(c => c.provider === next.provider);
  if (entry && !entry.ready) {
    if (next.provider === "chatgpt-sub") throw new Error("Sign in here with /login chatgpt.");
    if (next.provider === "claude-sub") throw new Error("Install Claude Code and run `claude auth login` first.");
    if (next.provider === "gemini-sub") throw new Error("Install the Gemini CLI and sign in first.");
    throw new Error(`${entry.keyEnv} is missing. Use /login ${next.provider} to add your key here.`);
  }
  if (activate) activate(config);
  else {
    // Before the first message there is no run yet. Check local configuration without making a request.
    createProvider(next.provider, next.model, { runId: "preview", maxTokens: 1, onRetry: undefined,
      baseUrl: values["base-url"] as string | undefined, cacheTtl: config.cacheTtl }).close?.();
  }
  Object.assign(values, update);
  const notice = config.isSub ? " Subscription plan." : config.knownPrice ? " API billing." : " Unknown price. --max-cost cannot be enforced.";
  return notice + (changeProvider && activate ? " Your next request will share the conversation with this provider." : "");
}

type Prepare = (transcript: Transcript, runtime: ToolRuntime, log: ExecutionLog) => Promise<void>;
type TurnLimit = { workspace: string; runId: string; maxTurns: number };
interface ChatControls {
  account?: AccountModels;
  setup: SetupOptions;
  resume: (id: string) => string | typeof CLEAR;
  cd: (path: string) => string | typeof CLEAR;
}

/** /clear and /cd seal the run and release its resources before the next task starts. */
export async function run(options: Values, task: string | undefined, chat?: Chat, prepare?: Prepare, session?: Session,
  recovered?: Recovered, useDefault = false): Promise<number> {
  const values = { ...options };
  const account = chat ? new AccountModels(!!values["base-url"]) : undefined;
  const setup: SetupOptions = { customEndpoint: !!values["base-url"], noBrowser: !!values["no-browser"],
    port: values.port ? Number(values.port) : undefined, remember: useDefault };
  let nextWorkspace: string | undefined;
  let nextSession: Session | undefined;
  let opening = true;
  const controls: ChatControls = {
    account, setup,
    resume(id) {
      nextSession = openSession(canonical(String(values.workspace ?? ".")), id);
      return CLEAR;
    },
    cd(path) {
      const current = canonical((values.workspace as string | undefined) ?? ".");
      if (!path) return `Working in ${workspaceLabel(current)}. Use /cd <project folder> to start a fresh chat.`;
      const target = chatDirectory(current, path);
      if (target === current) return `Already working in ${workspaceLabel(current)}.`;
      nextWorkspace = target;
      return CLEAR;
    },
  };
  const showPreviousReply = () => {
    if (chat && session?.at === null && session.parent.limitReply) {
      chat.activity("Last reply from the saved run");
      chat.reply(session.parent.limitReply);
    }
  };
  showPreviousReply();
  for (;;) {
    if (task === undefined) {
      if (!chat) throw new Error("Missing task");
      const provider = String(values.provider ?? (useDefault ? "" : "claude-api"));
      const first = await readChatMessage(chat, {
        current: { provider, model: String(values.model ?? defaultModel(provider) ?? "") },
        showProviderPicker: opening,
        ...controls, effort: values.effort as string | undefined,
        setEffort: value => { values.effort = value; },
        select: (next, effort) => {
          const notice = selectModel(values, next);
          values.effort = effort;
          return notice;
        },
        sandbox: () => "Start a task first. The sandbox applies once a run starts.",
      });
      if (first === null) return 0;
      if (first !== CLEAR) task = first;
    }
    let limit: TurnLimit | undefined;
    if (task !== undefined) {
      if (chat && typeof values.workspace === "string") prepareChatWorkspace(values.workspace);
      const result = await runOnce(values, task, chat, prepare, session, recovered, controls);
      if (typeof result === "number") return result;
      if (result !== CLEAR) limit = result;
    }
    // Keep setup dismissed across /clear and /cd. A message still prompts for a provider.
    opening = false;
    task = undefined;
    session = nextSession;
    nextSession = undefined;
    recovered = undefined;
    prepare = undefined;
    if (limit && chat) {
      // Keep the screen, but no live handles to the sealed run or automatic queued requests.
      chat.controls?.(undefined);
      chat.activity(`Turn limit reached (${limit.maxTurns}/${limit.maxTurns}). Run saved · ${limit.runId.slice(-16)}`);
      try {
        session = openSession(limit.workspace, limit.runId);
        chat.activity("Send a message to continue with fresh run limits, /clear to start over, or /exit.");
      } catch (error) {
        chat.activity(`Could not reopen the saved chat. ${(error as Error).message} Your next message starts a new chat.`);
      }
      continue;
    }
    chat?.clear?.();
    if (nextWorkspace) {
      // The old run has sealed. Do not reinterpret relative read grants in another project.
      values.workspace = nextWorkspace;
      const granted = values["allow-read"];
      delete values["allow-read"];
      chat?.setWorkspace?.(nextWorkspace);
      chat?.activity(`New chat in ${workspaceLabel(nextWorkspace)}.${granted ? " Previous read grants cleared." : ""}`);
      nextWorkspace = undefined;
    } else if (session) {
      chat?.activity("Continuing " + session.parent.runId + " · " + session.parent.task.slice(0, 180) + " · next message shares this history with the selected provider.");
      showPreviousReply();
    } else chat?.activity("New chat. Previous runs are saved.");
  }
}

async function runOnce(values: Values, task: string, chat?: Chat, prepare?: Prepare, session?: Session,
  recovered?: Recovered, controls?: ChatControls): Promise<number | typeof CLEAR | TurnLimit> {
  const account = controls?.account;
  let { providerName, model, priceOverride, isSub, cacheTtl, knownPrice } = modelConfig(values);
  let effort = values.effort as string | undefined;
  const workspace = canonical((values.workspace as string | undefined) ?? ".");
  if (!existsSync(workspace) || !statSync(workspace).isDirectory()) throw new Error(`workspace is not a directory: ${workspace}`);

  const maxTurns = Math.floor(num(values["max-turns"] as string, "max-turns", 100));
  const maxCost = num(values["max-cost"] as string, "max-cost", 5);
  // What tack recover does with a bash or MCP call whose outcome is unknown. Fixed for the run, so it's in the log.
  const onUnknown = (values["on-unknown"] as string | undefined) ?? "halt";
  if (!["halt", "skip", "retry"].includes(onUnknown)) throw new Error(`--on-unknown must be halt, skip or retry, got "${onUnknown}"`);
  const maxTimeMs = num(values["max-time"] as string, "max-time", 120) * 60_000;
  const bashTimeoutMs = Math.floor(num(values["bash-timeout"] as string, "bash-timeout", 120_000));
  const outputCap = values["max-tokens"] === undefined ? undefined : num(values["max-tokens"] as string, "max-tokens", 0);
  const windowOverride = values["context-window"] === undefined ? undefined : num(values["context-window"] as string, "context-window", 0);
  const budgetFor = (name: string, id: string) => {
    const saved = recovered?.meta;
    const previous = saved?.provider === name && saved.model === id ? saved.contextWindow as number | undefined : undefined;
    return contextBudget(name, id, outputCap, windowOverride, account?.contextWindow(name, id) ?? previous);
  };
  let budget = budgetFor(providerName, model);
  const maxResultChars = Math.floor(num(values["max-result-chars"] as string, "max-result-chars", 20_000));
  const requested = ((values.sandbox as string | undefined) ?? "workspace") as SandboxMode;
  const plan = recovered ? recovered.meta.acceptance as Acceptance | undefined
    : acceptance(workspace, values.check as string | undefined, values["check-file"] as string[] | undefined);
  const selfReview = !!values["self-review"];
  if (plan && (chat || requested === "none" || values["approve-unsandboxed"])) {
    throw new Error("--check requires an unattended run with the OS sandbox enabled and no unsandboxed commands");
  }
  if (!["workspace", "log", "none"].includes(requested)) throw new Error("--sandbox must be workspace, log or none");
  if (values.network && values["no-network"]) throw new Error("Conflicting network options");
  if (requested === "none" && !values.network) throw new Error("--sandbox none requires --network");
  if (requested === "none" && values["approve-unsandboxed"]) throw new Error("--approve-unsandboxed has no effect with --sandbox none");
  const allowHosts = (values["allow-host"] as string[] | undefined) ?? [];
  const hostRules: HostRule[] = allowHosts.map(parseHostRule);
  if (hostRules.length && values.network) throw new Error("--allow-host limits the network to those hosts; leave out --network");
  if (hostRules.length && requested === "none") throw new Error("--allow-host needs the sandbox to enforce it; it can't be used with --sandbox none");
  if (requested !== "none") assertWorkspace(workspace);
  const allowRead = readGrants(workspace, (values["allow-read"] as string[] | undefined) ?? []);
  if (privateDirs().some(p => within(p, workspace))) throw new Error("Choose a workspace outside Tack's private config");
  // The Linux sandbox masks this directory before the first tool runs.
  mkdirSync(receiptStore(), { recursive: true, mode: 0o700 });
  const harnessDir = join(workspace, ".harness");
  const runs = join(harnessDir, "runs");
  for (const dir of [harnessDir, runs]) {
    if (lstatSync(dir, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error("Run directory cannot be a symbolic link");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  const ignore = join(harnessDir, ".gitignore");
  try { writeFileSync(ignore, "*\n", { flag: "wx" }); }
  catch (e) { if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e; }
  if (!recovered) sweepRecovery();
  const runId = recovered?.runId ?? `${new Date().toISOString().replace(/[:.]/g, "-")}-${randomBytes(8).toString("hex")}`;
  const runDir = recovered?.runDir ?? join(runs, runId);
  if (!recovered) mkdirSync(runDir, { mode: 0o700 });
  const log = recovered?.log ?? new ExecutionLog(join(runDir, "log"));
  const kind = detectSandboxKind();
  // The allow-list: a proxy outside the sandbox, the only network the model's commands can reach.
  let proxy: NetProxy | undefined;
  let proxySpec: SandboxSpec["proxy"];
  if (hostRules.length && kind) {
    proxy = new NetProxy(hostRules, (e) => log.append({ event: "network", ...e }));
    const endpoint = await proxy.start(kind === "bwrap");
    proxySpec = { ...endpoint, hosts: allowHosts, ...(endpoint.socket ? { bridge: [...TACK_CLI, "net-bridge"] } : {}) };
  }
  const spec: SandboxSpec = { mode: requested, kind, workspace, allowRead, logDir: log.dir, network: !!values.network, proxy: proxySpec };
  const problem = probeSandbox(spec);
  if (problem) throw new Error(`Workspace sandbox unavailable: ${problem}`);
  const transcript = new Transcript(join(runDir, "transcript.md"), session ? session.parent.task : task, workspace, spec, recovered?.checkpointText);
  if (session) transcript.seed(session.body);
  // A recovered run keeps the skill copies it started with; its prompt is the recorded one.
  const skills = values["no-skills"] || recovered ? { skills: [], skipped: [] } : installSkills(workspace, join(runDir, "skills"));
  if (!recovered) transcript.appendNotes([
    runNote(runId, log.path, transcript.path, skills.skills.length ? join(runDir, "skills") : undefined),
    ...(requested === "none" ? [] : ["Reads are limited to the workspace, system and runtime resources" +
      (allowRead.length ? ` and these read-only directories: ${JSON.stringify(allowRead)}` : "") + "."]),
  ]);
  if (plan && !recovered) transcript.appendNotes([
    "Before accepting a final reply Tack will run this read-only check without network access: " +
    JSON.stringify(plan.command) + ". Fix failures when reported. Leave these pinned files unchanged: " +
    JSON.stringify(plan.files.map(f => f.path)),
    ...(values["check-after-edit"] ? ["Tack will also check changed files after edit batches while turns remain. Use failures to repair the code. When done, reply without tools for a fresh final check."] : []),
  ]);
  if (session) transcript.appendUser(task);
  const warnings: string[] = [];
  if (values["no-cut"] && values["cut-nudge"]) throw new Error("--cut-nudge requires cut to be enabled");
  const compactAt = values["compact-at"] === undefined ? undefined : Math.floor(num(values["compact-at"] as string, "compact-at", 0));

  // Who may let one command out of the sandbox: the person in a chat, else the start flag, else nobody.
  const approveEscape: ToolRuntimeOptions["approveEscape"] = chat?.approve
    ? async (request) => ({ approved: await chat.approve!(request), by: "user" })
    : values["approve-unsandboxed"] ? async () => ({ approved: true, by: "flag" }) : undefined;
  const shell = !values["no-shell"];
  // Cut and cache settings are read once, here, from flags. Nothing the model runs can change them later.
  const timing = (values["cut-timing"] as string | undefined) ?? "auto";
  if (!CUT_TIMINGS.includes(timing as CutTiming)) throw new Error(`--cut-timing must be ${CUT_TIMINGS.join(", ")}`);
  const fixedTurnsLeft = values["cut-turns-left"] === undefined ? undefined : Math.floor(num(values["cut-turns-left"] as string, "cut-turns-left", 1));
  // Extensions always run in an OS sandbox; without one available they are not loaded.
  if (recovered?.extensions.length && !spec.kind) throw new Error("this run used extensions, which need the OS sandbox, and it is unavailable here");
  const installed = recovered ? { extensions: recovered.extensions, skipped: [] }
    : values["no-extensions"] ? { extensions: [], skipped: [] }
    : spec.kind ? installExtensions(join(runDir, "extensions"))
    : { extensions: [], skipped: existsSync(extensionsDir()) ? [{ path: "all", reason: "extensions need the OS sandbox, which is unavailable here" }] : [] };
  for (const s of installed.skipped) warnings.push(`extension ${s.path} not loaded: ${s.reason}`);
  const extensions = installed.extensions.length ? new ExtensionHost(installed.extensions, spec) : undefined;
  const mcpServers = loadMcpServers(values["no-mcp"] === true, !!spec.kind, shell, warnings);
  if (requested === "none" && (extensions || Object.keys(mcpServers).length)) {
    // Opting out for the shell must not opt out of the isolation check for other processes.
    assertWorkspace(workspace);
    const problem = probeSandbox(isolatedSpec(spec, false));
    if (problem) throw new Error(`Extension/MCP sandbox unavailable: ${problem}`);
  }
  const changes = new Changes(workspace, spec);
  const runtime = new ToolRuntime({
    onOutput: chat?.preview ? chunk => chat.preview?.(chunk) : undefined,
    extensions,
    hiddenEnv: [...installed.extensions.flatMap((e) => e.secrets), ...Object.values(mcpServers).flatMap((s) => s.secrets)],
    keepEnv: (values["keep-env"] as string[] | undefined) ?? [],
    shell,
    approveEscape,
    workspace,
    log,
    sandbox: spec,
    cutEnabled: !values["no-cut"],
    bashTimeoutMs,
    maxResultChars,
    maxCaptureBytes: 8 * 1024 * 1024,
  });
  // The model's `tack mcp` requests are served from here, outside its sandbox; each server runs in its own.
  const mcp = Object.keys(mcpServers).length ? new McpBroker(mcpServers, spec, log, approveEscape) : undefined;
  mcp?.start();
  let progress: CommandProgress | undefined;
  const connect = (name: string, id: string, ttl: CacheTtl) => createProvider(name, id, {
    maxTokens: budgetFor(name, id).output,
    baseUrl: values["base-url"] as string | undefined,
    cacheTtl: ttl,
    runId,
    onRetry: (info) => {
      log.append({ event: "api_retry", ...info });
      if (chat?.retry) chat.retry(info);
      else if (chat) chat.activity(`Retry ${info.attempt} in ${Math.ceil(info.waitMs / 1000)}s · ${info.reason}`);
      else {
        const message = `[harness] API retry ${info.attempt} in ${info.waitMs}ms: ${info.reason}`;
        if (progress) progress.message(message); else err(message);
      }
    },
  });
  let provider = connect(providerName, model, cacheTtl);
  const project = values["no-project-instructions"] ? { text: "", files: [], skipped: [] } : loadProjectInstructions(workspace, spec);
  for (const s of project.skipped) warnings.push(`${s.path} not read: ${s.reason}`);
  for (const s of skills.skipped) warnings.push(`skill ${s.path} not loaded: ${s.reason}`);
  const systemPrompt = recovered ? String(recovered.meta.system_prompt)
    : buildSystemPrompt(runtime.definitions, !!chat, !values["no-cut"], shell) + instructionsSection(project) + skillsSection(skills.skills) + mcpSection(mcpServers);
  if (recovered) {
    // The tools must be exactly the ones the model was given; otherwise the environment or permissions changed.
    const was = (recovered.meta.tools as ToolDefinition[]);
    // Older v0.6 journals predate paging. Rebuild their original schema before
    // comparing every tool, and keep sending that same schema for the run.
    const previous = was.find(d => d.name === "read")?.input_schema.properties as Record<string, unknown> | undefined;
    const current = runtime.definitions.find(d => d.name === "read")?.input_schema.properties as Record<string, unknown> | undefined;
    if (previous && current && !Object.hasOwn(previous, "column")) delete current.column;
    const diff = [...new Set([...was, ...runtime.definitions].map((d) => d.name))].filter((n) =>
      JSON.stringify(was.find((d) => d.name === n)) !== JSON.stringify(runtime.definitions.find((d) => d.name === n)));
    if (diff.length) {
      mcp?.stop(); proxy?.stop();
      throw new Error(`can't continue: tools differ from the ones the run started with (${diff.join(", ")}). ` +
        `Pass any required --allow-read, --allow-host, --keep-env, --network, --sandbox or --approve-unsandboxed flags to tack recover again.`);
    }
  }
  if (!knownPrice && !isSub) warnings.push(`no price known for ${model}; --max-cost is not enforced (pass --price)`);

  if (!recovered) log.append({
    event: "run_start",
    acceptance: plan, check_after_edit: !!values["check-after-edit"], self_review: selfReview,
    run_id: runId,
    on_unknown: onUnknown,
    env_removed: runtime.removedEnv,
    provider: providerName,
    model,
    effort,
    workspace,
    task: session ? session.parent.task : task,
    ...(session ? { message: task, parent: parentRecord(session) } : {}),
    sandbox: { requested, mode: spec.mode, kind: spec.kind, network: spec.network, allowed_hosts: allowHosts, allowed_read: allowRead,
      escape: chat?.approve ? "ask" : values["approve-unsandboxed"] ? "approve_all" : "deny", shell },
    limits: { maxTurns, maxCost, maxTimeMs, bashTimeoutMs, maxTokens: budget.output, contextWindow: budget.window, maxResultChars },
    cut: values["no-cut"] ? "off" : { timing, turns_left: fixedTurnsLeft ?? "estimated" },
    drop_thinking: !!values["drop-thinking"],
    project_instructions: values["no-project-instructions"] ? "off" : project.files,
    extensions: values["no-extensions"] ? "off" : installed.extensions.map((e) => ({
      name: e.name, version: e.version, sha256: e.sha256, network: e.network,
      tools: e.tools.map((t) => t.name), commands: e.commands.map((c) => c.name),
    })),
    mcp: values["no-mcp"] ? "off" : Object.entries(mcpServers).map(([name, s]) => ({
      name, policy: s.policy, network: s.network, secrets: s.secrets, command: s.command,
    })),
    skills: values["no-skills"] ? "off" : skills.skills.map(({ name, source, sha256, files, bytes }) => ({ name, source, sha256, files, bytes })),
    cache: { ttl: cacheTtl, ...cacheCosts(model, cacheTtl, priceOverride) },
    warnings,
    system_prompt: systemPrompt,
    tools: runtime.definitions,
  });
  if (prepare && !recovered) await prepare(transcript, runtime, log);
  // The recovery journal: everything a later `tack recover` needs, written before Tack acts on it.
  const rj = recovered?.rj ?? RunJournal.start(runId, {
    acceptance: plan, contextWindow: budget.window,
    version: await version(), workspace, run_dir: runDir, task: session ? session.parent.task : task, chat: !!chat,
    values: Object.fromEntries(Object.entries(values).filter(([k]) => !["resume", "branch", "at", "task-file"].includes(k))),
    model, provider: providerName, price: priceOverride ?? null, extended_ttl: extendedTtl(cacheTtl),
    sandbox: { requested }, extensions: installed.extensions.map((e) => e.name), mcp: Object.keys(mcpServers),
    system_prompt: systemPrompt, tools: runtime.definitions,
    // The starting context, so a kill before the first checkpoint still recovers.
    initial_transcript: readFileSync(transcript.path, "utf8"),
  });
  if (recovered) {
    rj.record("run", "recovered", { turn: recovered.turn });
    log.append({ event: "recovery", ...recovered.report, allowed_read: allowRead, elevations_dropped: recovered.report.elevations_dropped ?? [] });
  } else {
    rj.checkpoint(0, transcript.path, log, 1);
  }
  if (!chat) {
    err(`[harness] provider=${providerName} model=${model} sandbox=${spec.mode}${spec.kind && spec.mode !== "none" ? `(${spec.kind})` : ""}${spec.network ? "" : " no-network"}`);
    err(`[harness] transcript=${transcript.path}`);
    err(`[harness] log=${log.path}`);
  }
  for (const w of warnings) {
    if (chat) chat.activity(w);
    else err(`[harness] warning: ${w}`);
  }

  const chatQueue = chat ? new ChatQueue(rj, chat) : undefined;
  let interrupted = !!recovered && rj.records.some(r => r.state === "interrupted" && r.turn === recovered.turn && !recovered.waiting);
  chat?.controls?.({
    runId,
    enqueue: input => chatQueue!.add(input),
    interrupt: () => {
      interrupted = true;
      runtime.cleanup();
      rj.record("chat.input", "interrupted", { turn: lastTurn });
    },
    changes(command, args) {
      if (command === "diff") {
        const edits = changes.list().filter(c => !args || c.path === args);
        return edits.map(c => {
          const patch = diff(c);
          return (c.before === null ? "A " : "M ") + c.path + "  +" + patch.added + " −" + patch.removed + "\n" + patch.rows.join("\n");
        }).join("\n") || "No matching tracked text edits in this session. Shell changes are not tracked.";
      }
      const confirm = args.startsWith("--yes ");
      const result = changes.restore(command === "redo", confirm ? args.slice(6).trim() : args, confirm);
      if (confirm) {
        log.append({event: "user_restore", command, result});
        transcript.appendNotes(["User action: " + result + " Re-read before editing."]);
        check = undefined;
        rj.waiting(lastTurn, transcript.path, log, {provider:providerName, model, price: values.price as string | undefined, cacheTtl, effort, contextWindow:budget.window});
      }
      return result;
    },
  });
  const started = performance.now() - (recovered?.restore.activeMs ?? 0);
  progress = chat ? undefined : new CommandProgress(task, started);
  const emit = (event: AnimEvent) => chat ? chat.event(event) : progress?.event(event);
  const total: Usage = recovered ? { ...recovered.restore.total } : emptyUsage();
  let cost = recovered?.restore.cost ?? 0;
  let apiCost = recovered?.restore.apiCost ?? 0;
  let unknownPrice = recovered?.restore.unknownPrice ?? false;
  const atCostLimit = () => !isSub && knownPrice && apiCost >= maxCost;
  let lastUsage = emptyUsage();
  let breakdown = "";
  const updateMeter = () => chat?.meter(fmtTok(contextTokens(total) + total.outputTokens),
    apiCost || (knownPrice && !isSub) ? "$" + apiCost.toFixed(4) : "", {
      input: contextTokens(lastUsage), window: budget.window, cached: lastUsage.cacheReadTokens,
      breakdown,
      totals: total.inputTokens + " uncached input · " + total.cacheReadTokens + " cache read · " + total.cacheWriteTokens + " cache write" + (missingCacheReads ? " (partial cache reporting)" : ""),
      output: total.outputTokens, cost: unknownPrice || !knownPrice ? "Pricing unavailable or incomplete" : costLabel(),
    });
  let missingCacheReads = recovered?.restore.missingCacheReads ?? 0;
  const unaccountedCalls = recovered?.restore.unaccountedCalls ?? 0;
  for (const [key, output] of recovered?.restore.outputs ?? []) transcript.restoreOutput(key, output);
  /** Logs an event for an operation unless a crashed process already did; returns its seq. */
  const logOnce = (op: string, event: Record<string, unknown> & { event: string }): number =>
    log.opSeq(op, event.event) ?? log.append({ ...event, op });
  let stopping = false;
  let check: CheckResult | undefined;
  // Only a checkpoint containing the review instruction consumes the one review.
  // Before that checkpoint, recovery replays the draft and its read-only check.
  let reviewTurn = rj.records.find(r => r.state === "requested" && r.self_review === true)?.turn as number | undefined;
  let checkGroup: number | undefined;
  const cancelCheck = () => {
    if (checkGroup) try { process.kill(-checkGroup, "SIGKILL"); } catch { /* already gone */ }
  };

  const finish = (reason: string, extra: Record<string, unknown> = {}) => {
    cancelCheck();
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", terminate);
    process.off("SIGHUP", hangup);
    provider.close?.();
    progress?.close();
    mcp?.stop();
    proxy?.stop();
    const killed = runtime.cleanup();
    const intact = log.verifyNow();
    const status = statusFor(reason);
    const evidence = check && { passed: check.passed, exit_code: check.exit_code, duration_ms: check.duration_ms, timed_out: check.timed_out };
    outcome = { run_id: runId, reason, status, check: evidence, turns: extra.turn ?? lastTurn, cost_usd: !unknownPrice && knownPrice ? Number(cost.toFixed(6)) : null,
      result: finalText, error: extra.error ?? null, log_intact: intact, transcript: transcript.path, log: log.path };
    rj.record("end", "finishing", { reason, status, check: evidence, outcome });
    crashPoint("finish.before-run-end");
    logOnce("end", {
      event: "run_end",
      reason, status, check: evidence,
      ...(unaccountedCalls ? { model_calls_unaccounted: unaccountedCalls, cost_is_lower_bound: true } : {}),
      killed_process_groups: killed,
      totals: total,
      api_cost_usd: Number(apiCost.toFixed(6)),
      cache_read_unreported_turns: missingCacheReads,
      cost_usd: !unknownPrice && knownPrice ? Number(cost.toFixed(6)) : null,
      elapsed_ms: Math.round(performance.now() - started),
      log_tamper_events: log.tamperCount,
      log_intact: intact,
      ...extra,
    });
    crashPoint("finish.before-seal");
    log.seal();
    crashPoint("finish.after-seal");
    rj.discard();
    if (log.tamperCount > 0) err(`[harness] warning: the execution log was modified ${log.tamperCount} time(s) during the run and restored`);
  };

  let finished = false;
  let finalText: string | null = null;
  let lastTurn = recovered?.turn ?? 0;
  const onSignal = (sig: string) => {
    if (stopping) process.exit(130);
    stopping = true;
    chat?.close();
    err(`[harness] ${sig}: stopping`);
    if (!finished) finish("interrupted", { signal: sig });
    exitWithOutcome(130);
  };
  /** SIGTERM and SIGHUP (a shutdown, a closed terminal) leave the run unsealed for tack recover. */
  const onSuspend = (sig: string) => {
    cancelCheck();
    if (stopping) process.exit(sig === "SIGHUP" ? 129 : 143);
    stopping = true;
    chat?.close();
    progress?.close();
    mcp?.stop();
    proxy?.stop();
    const killed = runtime.cleanup();
    log.append({ event: "run_suspended", signal: sig, killed_process_groups: killed });
    err(`[harness] ${sig}: stopped; the run can continue with: tack recover ${runId}`);
    process.exit(sig === "SIGHUP" ? 129 : 143);
  };
  const interrupt = () => onSignal("SIGINT"), terminate = () => onSuspend("SIGTERM"), hangup = () => onSuspend("SIGHUP");
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", terminate);
  process.on("SIGHUP", hangup);

  const stop = (reason: string, message: string): number => {
    emit({type:"Failed",msg:message});
    chat?.close();
    finish(reason, reason === "context_limit" ? { error: message } : {});
    err(`[harness] stopped: ${message}`);
    out(`Run stopped by the runtime: ${message}\nTranscript: ${transcript.path}\nLog: ${log.path}\n`);
    return 2;
  };

  const turnLimit = (answered: boolean): number | TurnLimit => {
    if (!chat || values.json) return stop("max_turns", `turn limit of ${maxTurns} reached`);
    if (!answered) {
      emit({ type: "Done" });
      chat.activity("Stopped before a final reply. Check the last tool results before continuing.");
    }
    finish("max_turns");
    return { workspace, runId, maxTurns };
  };

  /** Context size at each nudge so far. */
  const nudgedAt: number[] = [...(recovered?.restore.nudgedAt ?? [])];
  /** Log seq of each tool block -> the turn it came from. Blocks staged before turn 1 count as turn 0. */
  const blockTurn = new Map<number, number>(recovered?.restore.blockTurn ?? []);
  const addUsage = (u: Usage) => {
    total.inputTokens += u.inputTokens;
    total.cacheReadTokens += u.cacheReadTokens;
    total.cacheWriteTokens += u.cacheWriteTokens;
    total.outputTokens += u.outputTokens;
    const amount = estimateCostUsd(model, u, priceOverride, extendedTtl(cacheTtl));
    if (amount === null) unknownPrice = true;
    cost += amount ?? 0;
    if (!isSub) apiCost += amount ?? 0;
    return { provider: providerName, model, cost_usd: amount, subscription: isSub };
  };
  /** Summarizes older turns when context passes --compact-at. A failed summary is logged and the run goes on. */
  const compact = async (turn: number, contextNow: number, threshold: number, manual = false) => {
    const op = `t${turn}.x`;
    try {
      const done = await compactTranscript(transcript.path, keepRecentTokens(threshold) * BYTES_PER_TOKEN, async (head) => {
        const saved = rj.journal.find(op, "answered");
        let answer: { text: string; usage: Usage; stopReason?: string };
        if (saved) answer = saved as unknown as typeof answer;
        else {
          const input: Message[] = [{ role: "user", content: [{ type: "text", text: head }] }];
          if (estimateRequest(SUMMARY_PROMPT, input, []) > budget.input) {
            throw new ContextLimit("Summary input exceeds the context budget. Automatic windowing will keep the original transcript.");
          }
          rj.record(op, "requested", { turn });
          const r = await provider.call(SUMMARY_PROMPT, input, [], effort);
          crashPoint("compaction.after-call");
          answer = { text: r.text, usage: r.usage, stopReason: r.stopReason };
          rj.record(op, "answered", { turn, ...answer });
        }
        const { text, usage } = answer;
        const billing = addUsage(usage);
        logOnce(op, { event: "compaction_call", turn, usage, ...billing, manual });
        if (answer.stopReason === "refusal") throw new Error("Provider refused to summarize the context");
        if (answer.stopReason && answer.stopReason !== "end") throw new Error("The provider returned an incomplete summary");
        return text;
      });
      crashPoint("compaction.after-replace");
      if (!done) return "Nothing to compact. The latest round stays in context.";
      logOnce(op, { event: "compaction", turn, context_tokens: contextNow, removed_chars: done.removedChars, kept_chars: done.keptChars, summary: done.summary, manual });
      return `Compacted older context. Kept the pinned task and ${done.keptChars.toLocaleString()} recent characters.`;
    } catch (e) {
      const error = e instanceof Error ? e.message : String(e);
      logOnce(op, { event: "compaction_failed", turn, error, manual });
      return `Compaction failed. Context unchanged. ${error}`;
    }
  };
  const reportedRepairs = new Set<string>(recovered?.restore.reportedRepairs ?? []);
  // The model requests cuts; the harness applies each one before the next request once it pays for itself.
  let costs = cacheCosts(model, cacheTtl, priceOverride);
  const queue = cutQueuePath(log.dir);
  const reportedWaiting = new Set<string>(recovered?.restore.reportedWaiting ?? []);
  // Read once at startup: how long earlier runs in this workspace lasted.
  const pastTotals = fixedTurnsLeft === undefined ? pastRunTurns(join(workspace, ".harness", "runs"), runDir) : [];
  const turnsLeftAfter = (turnsSoFar: number) => fixedTurnsLeft ?? estimateTurnsLeft(turnsSoFar, pastTotals);
  let taskStart = !recovered, lastCallAt: number | undefined;
  const applyRequestedCuts = (turn: number) => {
    const pending = queuedCuts(queue, transcript.path);
    if (!pending.length) return setQueue(queue, []);
    const idleMs = lastCallAt === undefined ? 0 : Date.now() - lastCallAt;
    const turnsLeft = turnsLeftAfter(turn - 1);
    const d = decideCuts(pending, { timing: timing as CutTiming, taskStart, idleMs, turnsLeft, costs });
    const applied = applyCuts(transcript.path, d.apply);
    setQueue(queue, d.wait);
    if (applied.length) log.append({ event: "cut_applied", turn, blocks: applied, reason: d.reason, idle_ms: idleMs, turns_left: turnsLeft });
    const newlyWaiting = d.wait.filter(id => !reportedWaiting.has(id));
    newlyWaiting.forEach(id => reportedWaiting.add(id));
    if (newlyWaiting.length) log.append({ event: "cut_waiting", turn, blocks: newlyWaiting });
    const notes = [
      ...(applied.length ? [`cut applied: ${applied.join(" ")}`] : []),
      ...(newlyWaiting.length ? [`cut waiting: ${newlyWaiting.join(" ")} (rewriting the cache after it costs more than it saves now; ` +
        "applied at the next task or once the cache expires)"] : []),
    ];
    if (notes.length) transcript.appendNotes(notes);
  };
  // Earlier turns' reasoning is dropped only at a new chat message, and only under the same break-even rule as a cut.
  const maybeDropThinking = (turn: number) => {
    const chars = transcript.storedReasoningChars();
    if (!chars) return;
    const idleMs = lastCallAt === undefined ? 0 : Date.now() - lastCallAt;
    const turnsLeft = turnsLeftAfter(turn - 1);
    const d = decideDropThinking(transcript.load().messages, chars, { timing: timing as CutTiming, idleMs, turnsLeft, costs });
    const { removedTokens, afterTokens } = d;
    if (d.apply.length) {
      transcript.dropStoredReasoning();
      rj.record(`t${turn}.d`, "reasoning_dropped", { turn });
      log.append({ event: "thinking_dropped", turn, tokens: removedTokens, after_tokens: afterTokens, reason: d.reason, idle_ms: idleMs, turns_left: turnsLeft });
    } else {
      log.append({ event: "thinking_kept", turn, tokens: removedTokens, after_tokens: afterTokens });
    }
  };
  // MCP calls are made by Tack while the model's `tack mcp` command runs: each is journaled, fully synced,
  // before it reaches the server, as evidence for recovery.
  let currentOp: string | undefined, mcpSent = 0;
  if (mcp) mcp.beforeCall = (server, tool, args) => {
    rj.record(`${currentOp ?? "run"}.mcp${++mcpSent}`, "sent", { server, tool, arguments: args }, "full");
    crashPoint("mcp.after-sent");
  };
  /**
   * One tool call as a durable operation: a result saved before a crash is reused; a pending one follows the
   * recovery decision; otherwise intent is saved, the call runs (bash behind its start gate) and its result is
   * saved before anything that depends on it.
   */
  const durableTool = async (op: string, turn: number, index: number, call: ToolCall): Promise<ToolResult> => {
    currentOp = op;
    const saved = rj.journal.find(op, "done");
    if (saved) return runtime.record(call, saved.raw as Parameters<typeof runtime.record>[1], op, "reused");
    const decision = recovered?.decisions.get(op);
    if (decision && decision.kind !== "rerun") {
      const raw = { output: decision.output, isError: decision.kind === "skip", extra: { recovery: decision.kind }, durationMs: 0 };
      rj.record(op, "done", { raw, resolved: decision.kind });
      return runtime.record(call, raw, op, decision.kind);
    }
    const cls = toolClass(call.name);
    let snapshot: Change | undefined;
    const edit = cls === "edit" ? runtime.editPlan(call, chat ? c => { snapshot = c; } : undefined) : null;
    rj.record(op, "intended", { turn, index, call, class: cls, ...(edit ? { edit } : {}), ...(decision ? { rerun: decision.why } : {}) });
    crashPoint(`tool.after-intent`);
    const gated = cls === "effect" || cls === "escape";
    const raw = await runtime.perform(call, gated ? {
      release: (pgid) => { rj.record(op, "released", { pgid, at: Date.now() }, "full"); crashPoint("tool.after-release"); },
    } : undefined);
    crashPoint(`tool.before-done`);
    rj.record(op, "done", { raw });
    crashPoint("tool.after-done");
    if (!raw.isError && snapshot) {
      const tracked = changes.record(snapshot);
      if (tracked) chat?.change?.(tracked);
      else if (snapshot.before !== snapshot.after) chat?.activity("Edit not checkpointed (size, path or content changed).");
    }
    return runtime.record(call, raw, op, decision ? "rerun" : undefined);
  };

  /** Applies cuts and reasoning drops that are due, reports transcript repairs, and loads this turn's context. */
  const loadContext = (turn: number, replaying: boolean): Message[] => {
    // The interrupted turn restarts from its checkpoint: the context its request saw, untouched.
    if (!replaying) {
      applyRequestedCuts(turn);
      if (values["drop-thinking"] && taskStart) maybeDropThinking(turn);
    }
    let { messages, repairs } = transcript.load();
    // Tell the agent what the runtime fixed in its transcript, once per distinct repair, in this same request.
    const fresh = replaying ? [] : repairs.filter((r) => !reportedRepairs.has(r));
    if (fresh.length) {
      fresh.forEach((r) => reportedRepairs.add(r));
      log.append({ event: "transcript_repair", turn, repairs: fresh });
      transcript.appendNotes(fresh.map((r) => `transcript repaired: ${r}`));
      ({ messages } = transcript.load());
    }
    return messages;
  };

  /** The model's answer: the saved one when replaying a turn, otherwise a new request, checkpointed before it's sent. */
  const askModel = async (turn: number, op: string, replaying: boolean, messages: Message[]): Promise<ModelResponse> => {
    const answered = replaying ? rj.journal.find(op, "answered") : undefined;
    emit({type:"Thinking"});
    lastCallAt = Date.now();
    taskStart = false;
    if (answered) {
      const saved = answered.response as ModelResponse;
      // Older journals also classified Anthropic refusals as a normal end.
      return saved.rawStopReason === "refusal" ? { ...saved, stopReason: "refusal" } : saved;
    }
    const retry = rj.journal.find(op, "context_retry");
    const learned = rj.records.findLast(r => r.state === "context_retry" && r.model === model && r.provider === providerName);
    const limit = Math.min(budget.input, Number(learned?.limit ?? budget.input));
    const fit = (cap: number, smaller: boolean) => {
      const view = fitRequest(systemPrompt, messages, runtime.definitions, cap);
      if (view.messages !== messages) {
        const detail = { turn, window: budget.window, input_limit: cap, estimated_before: view.before,
          estimated_after: view.after, omitted_rounds: view.omitted, shortened_results: view.shortened };
        logOnce(smaller ? op + ".retry" : op, { event: "context_window", ...detail });
        chat?.activity(`Fitted context to ~${view.after} tokens. Full transcript retained.`);
      }
      if (chat) {
        const assistant = view.messages.reduce((sum,m) => sum + (m.role === "assistant" ? messageTokens(m) : 0),0);
        const user = view.messages.reduce((sum,m) => sum + (m.role === "user" ? messageTokens(m) : 0),0);
        breakdown = "Estimated request: " + (view.after - assistant - user) + " instructions & tools · " + assistant + " assistant · " + user + " user & tool results.\n" +
          view.omitted + " rounds omitted · " + view.shortened + " results shortened · /compact summarize · /clear start fresh";
      }
      return view;
    };
    let view = fit(limit, !!retry);
    const attempt = rj.records.filter(r => r.op === op && r.state === "requested").length + 1;
    rj.checkpoint(turn, transcript.path, log, attempt, turn === reviewTurn);
    crashPoint("model.before-call");
    const call = () => provider.call(systemPrompt, view.messages, runtime.definitions, effort, {
      onTokens: (tokens_delta) => { crashPoint("model.streaming"); emit({ type: "Streaming", tokens_delta }); },
      onText: (delta) => chat?.replyDelta?.(delta),
      onRestart: () => chat?.replyReset?.(),
    });
    let resp: ModelResponse;
    try { resp = await call(); }
    catch (error) {
      if (retry || !isOverflow(error)) throw error;
      // Only an explicit rejection can be retried. Record the smaller budget
      // before the retry so a crash cannot grant another reduction attempt.
      const smaller = Math.floor(view.after * 0.7);
      view = fit(smaller, true);
      rj.record(op, "context_retry", { turn, limit: smaller, model, provider: providerName });
      logOnce(op, { event: "context_retry", turn, input_limit: smaller });
      chat?.replyReset?.();
      resp = await call();
    }
    if (view.messages !== messages) resp = { ...resp, providerOutput: requiredReplay(resp.providerOutput) };
    crashPoint("model.after-call");
    const kept = resp.stopReason === "max_tokens" && resp.toolCalls.length ? resp.toolCalls.slice(0, -1) : resp.toolCalls;
    const keyed = resp.stopReason === "end" && kept.length && resp.providerOutput;
    rj.record(op, "answered", { turn, response: resp, ...(keyed ? { output_key: transcript.outputKey(resp.text, kept) } : {}) });
    crashPoint("model.after-save");
    return resp;
  };

  const providerFailed = (turn: number, e: unknown): number => {
    const msg = e instanceof Error ? e.message : String(e);
    emit({type:"Failed",msg});
    chat?.close();
    finish("provider_error", { error: msg, turn });
    err(`[harness] provider error: ${msg}`);
    out(`Run failed: provider error on turn ${turn}: ${msg.slice(0, 500)}\nTranscript: ${transcript.path}\nLog: ${log.path}\n`);
    return 1;
  };

  /** Spend so far, as the meters show it. */
  const costLabel = (): string => {
    const subscriptionName = providerName === "gemini-sub" ? "Gemini plan" : providerName === "claude-sub" ? "Claude plan" : "ChatGPT plan";
    if (!isSub) return `$${apiCost.toFixed(4)}`;
    const amount = `~$${(cost - apiCost).toFixed(4)} API-equivalent`;
    return apiCost ? `$${apiCost.toFixed(4)} API + ${amount} on plans` : `${amount} (billed to ${subscriptionName})`;
  };

  /**
   * Counts the answer, logs the turn (once, even across a crash) and appends the reply to the transcript.
   * Returns the calls to run; a call cut off by the output limit is dropped with a note for the model.
   */
  const recordAnswer = (turn: number, op: string, resp: ModelResponse): { calls: ToolCall[]; notes: string[] } => {
    lastUsage = resp.usage;
    if (resp.reportedCache?.cached_tokens === null) missingCacheReads++;
    const billing = addUsage(resp.usage);
    logOnce(op, {
      event: "model_turn", ...billing,
      ...(turn === reviewTurn ? { self_review: true } : {}),
      turn,
      stop_reason: resp.rawStopReason,
      usage: resp.usage,
      reported_cache: resp.reportedCache,
      context_tokens: contextTokens(resp.usage),
      text: resp.text,
      tool_calls: resp.toolCalls,
    });
    const notes: string[] = [];
    const calls = [...resp.toolCalls];
    if (resp.stopReason === "refusal") calls.length = 0;
    if (resp.stopReason === "max_tokens" && calls.length) {
      // The last call may be cut off mid-arguments. Running half an edit is worse than running nothing.
      const cut = calls.pop()!;
      notes.push(`your reply hit the output limit (${resp.rawStopReason}); the last tool call (${cut.name}) may be incomplete and was not run`);
      logOnce(op, { event: "tool_call_dropped", id: cut.id, name: cut.name, reason: resp.rawStopReason });
    }
    transcript.appendAssistant(resp.text, calls, resp.stopReason === "end" ? resp.providerOutput : undefined);
    crashPoint("turn.after-assistant");
    return { calls, notes };
  };

  /**
   * The model answered without tool calls. Unattended: print the answer and finish. In a chat: show it and wait
   * for the next message. Returns an exit code, or null when the chat continues with a new message.
   */
  const endOfAnswer = async (turn: number, resp: ModelResponse): Promise<number | null | typeof CLEAR | TurnLimit> => {
    if (interrupted && chat) {
      transcript.appendNotes(["The user interrupted this task. Verify incomplete operations before resuming."]);
      rj.waiting(turn, transcript.path, log, {provider:providerName, model, price: values.price as string | undefined, cacheTtl, effort, contextWindow:budget.window});
    }
    const refused = resp.stopReason === "refusal";
    emit(refused ? {type:"Failed", msg:"Provider refused the request"} : {type:"Done"});
    const reply = resp.text.trim() || (refused ? "Provider refused the request." : "");
    if (chat) {
      chat.reply(reply);
      updateMeter();
    } else {
      progress?.close();
      err(`[meter] turn ${turn} | tokens in ${fmtTok(contextTokens(total))} out ${fmtTok(total.outputTokens)} | cost ${knownPrice ? costLabel() : "unknown"} | elapsed ${fmtDur(performance.now() - started)}`);
      finalText = reply;
      out(`${finalText}\n`);
    }
    if (chat) {
      if (turn >= maxTurns) return turnLimit(true);
      if (atCostLimit()) return stop("max_cost", `cost limit of $${maxCost} reached`);
      const summarize = async () => {
        const size = Math.ceil(transcript.bytes() / BYTES_PER_TOKEN);
        const result = await compact(turn, contextTokens(resp.usage), Math.min(compactAt ?? size, size), true);
        updateMeter();
        if (rj.journal.find(`t${turn}.x`, "answered")) rj.waiting(turn, transcript.path, log, {
          provider: providerName, model, price: values.price as string | undefined, cacheTtl, effort, contextWindow: budget.window,
        });
        return result;
      };
      // A crash may have saved a summary just before replacing the transcript or checkpoint.
      if (recovered?.turn === turn && recovered.replaySummary) chat.activity(await summarize());
      const queued = !interrupted && !refused ? chatQueue?.take(false) : undefined;
      if (queued) chat.activity("Queued follow-up: " + queued);
      interrupted = false;
      const next = queued ?? await readChatMessage(chat, {
        current: { provider: providerName, model },
        ...controls, effort,
        setEffort: value => {
          if (value === effort) return;
          log.append({ event: "effort_change", turn, provider: providerName, model, effort: value ?? "default", by: "user" });
          rj.waiting(turn, transcript.path, log, {
            provider: providerName, model, price: values.price as string | undefined, cacheTtl, effort: value, contextWindow: budget.window,
          });
          values.effort = effort = value;
        },
        select: (next, nextEffort) => {
          const from = { provider: providerName, model };
          const notice = selectModel(values, next, config => {
            const candidate = connect(config.providerName, config.model, config.cacheTtl);
            try {
              rj.record(`t${turn}.d`, "reasoning_dropped", { turn: turn + 1 });
              log.append({ event: "model_change", from, ...next, turn, cache_ttl: config.cacheTtl, effort: nextEffort, by: "user" });
              rj.waiting(turn, transcript.path, log, {
                ...next, cacheTtl: config.cacheTtl, effort: nextEffort, contextWindow: budgetFor(next.provider, next.model).window,
              });
            } catch (e) {
              candidate.close?.();
              throw e;
            }
            provider.close?.();
            provider = candidate;
            budget = budgetFor(next.provider, next.model);
            ({ providerName, model, priceOverride, isSub, cacheTtl, knownPrice } = config);
          });
          values.effort = effort = nextEffort;
          costs = cacheCosts(model, cacheTtl, priceOverride);
          lastCallAt = undefined;
          transcript.dropStoredReasoning();
          updateMeter();
          return notice;
        },
        compact: async () => {
          if (rj.journal.find(`t${turn}.x`, "answered")) return "Already summarized this turn. Send another message first.";
          if (atCostLimit() || performance.now() - started >= maxTimeMs) return "No budget left to compact.";
          return summarize();
        },
        sandbox: command => {
          if (command === "status") return `Sandbox is ${runtime.sandboxOn ? "on" : "off"}.`;
          const on = command === "on";
          if (!runtime.setSandbox(on)) return `Sandbox is already ${command}.`;
          log.append({ event: "sandbox_change", mode: on ? spec.mode : "none", by: "user", turn });
          transcript.appendNotes([sandboxNote(on)]);
          return on ? "Sandbox on again." : "Sandbox off: commands now run with your full file and network access. Type /sandbox on to restore it.";
        },
        extensions: extensions?.commandList,
        extension: text => extensionCommand(text, extensions, log, turn),
      });
      if (next === CLEAR) {
        finish(refused ? "refusal" : "completed", { turn, cleared: true });
        return CLEAR;
      }
      if (next !== null) {
        transcript.appendUser(next);
        log.append({ event: "user_message", text: next });
        taskStart = true;
        return null;
      }
    }
    if (plan && !refused && !check?.passed) throw new Error("Missing a passing check");
    finish(refused ? "refusal" : plan ? "verified" : "completed", { turn });
    finished = true;
    await progress?.landing();
    return refused ? 1 : 0;
  };

  /** A read-only check can be repeated after interruption. Never reuse a pass against a changed workspace. */
  const verify = async (turn: number, phase: "edit" | "review" | "final"): Promise<"pass" | "retry" | number> => {
    if (!plan) return "pass";
    const remaining = () => Math.floor(maxTimeMs - (performance.now() - started));
    if (remaining() <= 0) return stop("max_time", "Time limit reached before verification");
    // A progress check cannot stop background work or authorize completion.
    const killed = phase === "edit" ? 0 : runtime.cleanup();
    const op = phase === "edit" ? `t${turn}.edit-check` : `t${turn}.v`;
    rj.record(op, "checking", { turn });
    emit({ type: "ToolStart", name: "check", args_short: "" });
    const result = await runCheck(workspace, plan, Math.min(bashTimeoutMs, remaining()), {
      release: pgid => {
        checkGroup = pgid;
        rj.record(op, "released", { pgid, at: Date.now() }, "full");
      },
    }, undefined, allowRead);
    checkGroup = undefined;
    check = phase === "final" || result.blocked || (phase === "review" && !result.passed) ? result : undefined;
    log.append({ event: "check", phase, turn, op, killed_process_groups: killed, ...result });
    crashPoint("check.after-result");
    emit({ type: "ToolEnd", ok: result.passed });
    progress?.message(`[check] ${result.passed ? "passed" : "failed"} in ${result.duration_ms}ms`);
    if (remaining() <= 0) return stop("max_time", "Time limit reached during verification");
    if (result.passed) {
      if (phase === "review") {
        if (turn >= maxTurns) return stop("max_turns", "Turn limit reached before self-review");
        if (atCostLimit()) return stop("max_cost", "Cost limit reached before self-review");
        reviewTurn = turn + 1;
        transcript.appendUser(SELF_REVIEW);
        progress?.message("[check] reviewing the proposed fix");
        return "retry";
      }
      if (phase === "edit") transcript.appendNotes(["The check passed after editing. If done, reply without tools for final verification."]);
      return "pass";
    }
    if (!result.blocked) {
      if (atCostLimit()) return stop("max_cost", "Cost limit reached with a failing check");
      if (turn < maxTurns) {
        transcript.appendUser(checkFeedback(result, maxResultChars));
        return "retry";
      }
    }
    const error = result.blocked ? "Could not run the required check" : "Required check failed";
    finish(result.blocked ? "check_blocked" : "check_failed", { turn, error });
    err(`[check] ${error}. See ${log.path}`);
    return 1;
  };

  /** Runs the turn's tool calls in order, parallelizing contiguous pure read/search batches. */
  const runTools = async (turn: number, calls: ToolCall[], resp: ModelResponse): Promise<ToolResult[]> => {
    const results: ToolResult[] = [];
    if (chat && calls.length && resp.text.trim()) chat.reply(resp.text.trim());
    const argPreview = (c: ToolCall) => String(c.arguments.command ?? c.arguments.pattern ?? c.arguments.path ?? "").slice(0, 140);
    const isParallelPure = (index: number, c: ToolCall) => {
      if (interrupted || toolClass(c.name) !== "pure") return false;
      const op = `t${turn}.c${index}`;
      if (rj.journal.find(op, "done")) return false;
      const d = recovered?.decisions.get(op);
      return !d || d.kind === "rerun";
    };
    for (let index = 0; index < calls.length; index++) {
      const c = calls[index]!;
      if (isParallelPure(index, c) && index + 1 < calls.length && isParallelPure(index + 1, calls[index + 1]!)) {
        const batch: Array<{ idx: number; op: string; c: ToolCall; decision: ReturnType<NonNullable<typeof recovered>["decisions"]["get"]> }> = [];
        for (let j = index; j < calls.length && isParallelPure(j, calls[j]!); j++) {
          const op = `t${turn}.c${j}`;
          batch.push({ idx: j, op, c: calls[j]!, decision: recovered?.decisions.get(op) });
        }
        for (const item of batch) {
          currentOp = item.op;
          rj.record(item.op, "intended", {
            turn, index: item.idx, call: item.c, class: "pure",
            ...(item.decision ? { rerun: item.decision.why } : {}),
          });
          crashPoint("tool.after-intent");
          if (!chat) progress!.message(`[turn ${turn}] ${item.c.name} ${JSON.stringify(item.c.arguments).slice(0, 160)}`);
        }
        const first = batch[0]!.c;
        emit({ type: "ToolStart", name: first.name, args_short: argPreview(first) });
        if (chat) chat.toolCall(first);
        const raws = await Promise.all(batch.map((item) => runtime.perform(item.c)));
        for (let b = 0; b < batch.length; b++) {
          const item = batch[b]!;
          const raw = raws[b]!;
          crashPoint("tool.before-done");
          rj.record(item.op, "done", { raw });
          crashPoint("tool.after-done");
          const result = runtime.record(item.c, raw, item.op, item.decision ? "rerun" : undefined);
          const ok = !result.is_error;
          if (b > 0) {
            emit({ type: "ToolStart", name: item.c.name, args_short: argPreview(item.c) });
            if (chat) chat.toolCall(item.c);
          }
          emit({ type: "ToolEnd", ok });
          results.push(result);
          chat?.toolResult(result, ok);
        }
        index += batch.length - 1;
        continue;
      }
      if (interrupted && !rj.journal.find(`t${turn}.c${index}`, "done")) {
        results.push({name:c.name, tool_call_id:c.id, is_error:true, content:"Not run: user interrupted."});
        continue;
      }
      emit({type:"ToolStart",name:c.name,args_short:argPreview(c)});
      if (chat) chat.toolCall(c);
      else progress!.message(`[turn ${turn}] ${c.name} ${JSON.stringify(c.arguments).slice(0, 160)}`);
      const result = await durableTool(`t${turn}.c${index}`, turn, index, c);
      const shell = result.name === "bash" || result.name === "bash_outside_sandbox";
      const ok = !result.is_error && (!shell || /^exit_code: 0(?:\n|$)/.test(result.content));
      emit({type:"ToolEnd",ok});
      results.push(result);
      chat?.toolResult(result, ok);
    }
    return results;
  };

  /** The one-line meter appended after the results and shown to the person. */
  const meterLine = (turn: number, resp: ModelResponse, results: ToolResult[]): string => {
    const now = performance.now() - started;
    const costStr = knownPrice
      ? isSub
        ? costLabel()
        : `$${apiCost.toFixed(4)} of $${maxCost}`
      : "unknown (no price for this model)";
    // Transcript size including the results about to be appended (~80 bytes of header each).
    const transcriptKb = (transcript.bytes() + results.reduce((n, r) => n + Buffer.byteLength(r.content) + 80, 0)) / 1024;
    const cached = missingCacheReads === turn ? "unreported"
      : fmtTok(total.cacheReadTokens) + (missingCacheReads ? " reported" : "");
    return `turn ${turn}/${maxTurns} | context ${fmtTok(contextTokens(resp.usage))} tokens (transcript ${transcriptKb.toFixed(1)} KB)` +
      ` | tokens in ${fmtTok(contextTokens(total))} (cached ${cached}) out ${fmtTok(total.outputTokens)}` +
      ` | cost ${costStr} | elapsed ${fmtDur(now)} of ${fmtDur(maxTimeMs)}`;
  };

  /** Suggests cuts once context is large, listing only blocks the model has seen whose cut would apply now. */
  const maybeNudge = (turn: number, contextNow: number) => {
    const turnOf = (seq: number) => blockTurn.get(seq) ?? 0;
    if (!values["cut-nudge"] || !shouldNudge({ contextNow, turn, firedAt: nudgedAt, blockTurns: [...blockTurn.values()] })) return;
    const wouldApply = (b: { removedTokens: number; afterTokens: number }) =>
      timing === "immediate" || (timing === "auto" && cutPaysNow({ ...b, turnsLeft: turnsLeftAfter(turn) }, costs));
    const biggest = largestBlocks(transcript.path, Number.MAX_SAFE_INTEGER, seq => turnOf(seq) < turn).filter(wouldApply).slice(0, NUDGE_BLOCKS);
    if (!biggest.length) return;
    transcript.appendNotes([cutNudge(contextNow, biggest, shell)]);
    logOnce(`t${turn}.nudge`, { event: "cut_nudge", turn, context_tokens: contextNow, blocks: biggest });
    nudgedAt.push(contextNow);
  };

  /** Appends the results, then the work that follows them: the nudge, compaction and the meter. */
  const afterTools = async (turn: number, resp: ModelResponse, results: ToolResult[], notes: string[]) => {
    const meter = meterLine(turn, resp, results);
    if (!chat && turn === maxTurns - 1) {
      notes.push("One model turn remains. Finish any requested changes now if you have enough evidence. No further tool results will reach you.");
    }
    crashPoint("turn.before-results");
    transcript.appendResults(results, meter, notes);
    crashPoint("turn.after-results");
    for (const r of results) if (r.log_seq !== undefined) blockTurn.set(r.log_seq, turn);
    const contextNow = contextTokens(resp.usage);
    maybeNudge(turn, contextNow);
    if (!interrupted && compactAt !== undefined && contextNow >= compactAt && turn < maxTurns && !atCostLimit()) {
      const result = await compact(turn, contextNow, compactAt);
      chat?.activity(result);
    }
    if (chat) updateMeter();
    else progress!.message(`[meter] ${meter}`);
  };

  let firstTurn = Math.max(1, recovered?.turn ?? 1);
  if (recovered?.waiting) {
    const saved = rj.journal.find(`t${firstTurn}.m`, "answered");
    if (!chat || !saved) throw new Error("Missing chat answer for recovery");
    lastUsage = (saved.response as ModelResponse).usage;
    interrupted = rj.records.some(r => r.state === "interrupted" && r.turn === firstTurn);
    const response = saved.response as ModelResponse;
    const code = await endOfAnswer(firstTurn, interrupted ? {...response,text:"Recovered after interruption. Review unfinished operations before continuing."} : response);
    if (code !== null) return code;
    firstTurn++;
  }
  for (let turn = firstTurn; turn <= maxTurns; turn++) {
    lastTurn = turn;
    if (performance.now() - started >= maxTimeMs) return stop("max_time", `time limit of ${fmtDur(maxTimeMs)} reached`);
    const replaying = !!recovered && turn === recovered.turn;
    const op = `t${turn}.m`;
    if (atCostLimit() && !(replaying && rj.journal.find(op, "answered"))) {
      return stop("max_cost", `cost limit of $${maxCost} reached ($${apiCost.toFixed(4)})`);
    }
    if (chat && !replaying && turn > 1 && !interrupted) {
      const steer = chatQueue?.take(true);
      if (steer) {
        transcript.appendUser(steer);
        log.append({event: "user_message", text: steer, steer: true});
        chat.activity("Steering: " + steer);
      }
    }
    const messages = loadContext(turn, replaying);
    let resp: ModelResponse;
    try { resp = await askModel(turn, op, replaying, messages); }
    catch (e) {
      if (e instanceof ContextLimit) return stop("context_limit", e.message);
      if (isOverflow(e)) return stop("context_limit", "The provider rejected the reduced request. Set a smaller --context-window or shorten the input.");
      return providerFailed(turn, e);
    }
    const { calls, notes } = recordAnswer(turn, op, resp);
    if (chat && interrupted && !calls.length) {
      chat.replyReset?.();
      const code = await endOfAnswer(turn, {...resp, text: "Interrupted by you. Completed edits are retained. Verification incomplete."});
      if (code === null) continue;
      return code;
    }
    if (resp.stopReason === "refusal" || (calls.length === 0 && resp.stopReason === "end" && resp.toolCalls.length === 0)) {
      if (plan && resp.stopReason !== "refusal") {
        const verdict = await verify(turn, selfReview && reviewTurn === undefined ? "review" : "final");
        if (verdict === "retry") continue;
        if (verdict !== "pass") return verdict;
      }
      const code = await endOfAnswer(turn, resp);
      if (code === null) continue;
      return code;
    }
    if (calls.length === 0 && resp.toolCalls.length === 0) {
      notes.push(`your reply stopped early (${resp.rawStopReason}) without a tool call; nothing was run and the run continues`);
    }
    const results = await runTools(turn, calls, resp);
    await afterTools(turn, resp, results, notes);
    if (chat && interrupted) {
      const code = await endOfAnswer(turn, {...resp, text:"Interrupted by you. Check unfinished command effects before continuing. Completed edits are retained."});
      if (code === null) continue;
      return code;
    }
    if (atCostLimit()) return stop("max_cost", `cost limit of $${maxCost} reached ($${apiCost.toFixed(4)})`);
    if (plan && values["check-after-edit"] && turn < maxTurns && results.some((r, index) => {
      if (r.name !== "edit" || r.is_error) return false;
      // Use the recorded hashes even when output was truncated or recovery reused the edit.
      const edit = rj.journal.find(`t${turn}.c${index}`, "intended")?.edit as ReturnType<ToolRuntime["editPlan"]> | undefined;
      return !!edit && edit.before !== edit.after;
    })) {
      const verdict = await verify(turn, "edit");
      if (typeof verdict === "number") return verdict;
    }
  }
  return turnLimit(false);
}

/** `tack providers`: every provider with its key variable, or one catalog provider's models and prices. */
export function providersListing(name?: string): string {
  if (!name) {
    const rows = PROVIDERS.map((p) => {
      const c = CATALOG[p];
      const key = c ? c.keyEnv : p === "claude-api" ? "ANTHROPIC_API_KEY" : p === "claude-sub" ? "signed-in Claude Code CLI" : p === "openai-api" ? "OPENAI_API_KEY" : p === "chatgpt-sub" ? "tack login chatgpt" : p === "gemini-sub" ? "signed-in Gemini CLI" : "--base-url, OPENAI_COMPATIBLE_API_KEY";
      return `${p}\t${c ? c.name : "built in"}\t${key}\t${c ? Object.keys(c.models).length + " models" : ""}`;
    });
    return `provider\tname\tkey\tmodels\n${rows.join("\n")}\n`;
  }
  const c = CATALOG[name];
  if (!c) throw new Error(`${name} is not a catalog provider; tack providers lists them`);
  const rows = Object.entries(c.models).map(([id, m]) => `${id}\t${m.contextWindow ?? "?"}\t${m.cost ? `${m.cost.in}/${m.cost.out}` : "?"}\t${m.images ? "images" : ""}`);
  return `${c.name} (${c.baseUrl}, key in ${c.keyEnv})\nmodel\tcontext\tUSD per M in/out\tinput\n${rows.join("\n")}\n`;
}

/** The outcome of the last run, for --json. */
let outcome: Record<string, unknown> | null = null;
let jsonOutput = false;
/** Text meant for the person: stdout normally, stderr when stdout carries --json. */
const out = (text: string) => (jsonOutput ? process.stderr : process.stdout).write(text);
let writingOutcome = false;
function exitWithOutcome(exitCode: number): void {
  if (!jsonOutput) process.exit(exitCode);
  if (writingOutcome) return;
  const result = outcome ?? { reason: "not_started" };
  const line = JSON.stringify({ status: statusFor(String(result.reason)), ...result, exit_code: exitCode }) + "\n";
  // An immediate exit can discard a pending pipe write. Emit just one result even if interrupted.
  writingOutcome = true;
  process.stdout.write(line, error => process.exit(error ? 1 : exitCode));
}

export function runCliMain(): Promise<void> {
  return main()
    .then(exitWithOutcome)
    .catch((e) => {
      err(`[harness] fatal: ${e instanceof Error ? e.message : String(e)}`);
      outcome ??= { reason: "fatal", error: e instanceof Error ? e.message : String(e) };
      exitWithOutcome(1);
    });
}

/** The MCP servers this run offers: none without an OS sandbox or a shell, and none whose secrets are missing. */
function loadMcpServers(off: boolean, hasSandbox: boolean, shell: boolean, warnings: string[]): Record<string, McpServerConfig> {
  if (off) return {};
  let all: Record<string, McpServerConfig>;
  try {
    all = loadMcpConfig();
  } catch (e) {
    warnings.push(`MCP servers not loaded: ${e instanceof Error ? e.message : String(e)}`);
    return {};
  }
  if (!Object.keys(all).length) return {};
  if (!hasSandbox) {
    warnings.push("MCP servers not loaded: they need the OS sandbox, which is unavailable here");
    return {};
  }
  if (!shell) {
    warnings.push("MCP servers not loaded: the model calls them from bash, and --no-shell removes it");
    return {};
  }
  const ok: Record<string, McpServerConfig> = {};
  for (const [name, server] of Object.entries(all)) {
    try {
      readSecrets(server.secrets);
      ok[name] = server;
    } catch (e) {
      warnings.push(`MCP server ${name} not loaded: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return ok;
}
