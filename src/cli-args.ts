import { parseArgs } from "node:util";
import { DEFAULT_MODELS } from "./providers/index.ts";
import { IMAGE_PART_SYNTAX } from "./transcript.ts";
import type { ToolDefinition } from "./types.ts";

export type Values = Record<string, string | string[] | boolean | undefined>;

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
${!cutEnabled ? "" : shell
    ? 'For room or focus, use "$TACK_BIN" cut --list (chars, estimated suffix tokens). Batch recent large results and edit args: "$TACK_BIN" cut r8 c12. Deep cuts rebuild any cached suffix. Use jq on "$TACK_LOG" for this run. For cN@RUN or rN@RUN use entry N in that earlier run’s log.'
    : 'For room or focus, use the cut tool: {"list": true} shows blocks (chars, estimated suffix tokens), {"blocks": ["r8", "c12"]} cuts them. Batch recent large results. Deep cuts rebuild any cached suffix. For cN@RUN or rN@RUN use the earlier run’s log. Read full log entries with offset=seq and limit=1. Pass next_column as column for later pages.'}
Treat the meter as a usage report.
${interactive
    ? "For complex multi-step tasks, show your plan as Markdown checkboxes and repeat the list with completed items checked when progress changes. You are Tack in a live terminal conversation. Answer the user's latest message. A reply without a tool call returns control to the user, who can follow up."
    : "A reply without a tool call ends this run. Finish when the objective is verified or progress is blocked. Briefly report the result, location, evidence and limitations."}`;
}

export const USAGE = `Tack

  tack [options]                 Open a terminal chat
                                 From home, chat in ~/.tack/scratch or use /cd <project>
                                 Choose a provider on first launch. /provider switches, /login signs in
                                 Type / for commands or /model to switch models
  tack --version                 Print the version
  tack upgrade [--check] [--version <v>] [--target <path>]   Update a compiled binary from GitHub Releases
  tack [options] "<task>"
  tack --demo [tack|fire|status]  Preview animations (q or Esc exits)
  tack login chatgpt [--port 1455] [--no-browser]
  tack logout chatgpt
  tack keygen [--force] [--out <dir>]   Generate an Ed25519 key pair for signing execution attestations
  tack verify [--chain-only] [--pubkey <path>] <path/to/execution.log.jsonl>
  tack providers [name]          List providers, or one provider's models and prices
  tack providers add <id> --base-url <url> [--model <m>]... [--wire chat|anthropic|responses] [--key-env NAME | --no-key] [--header "Name: Value"]... [--price in,out] [--effort l1,l2]
  tack providers remove <id>     Add or remove a persistent custom API provider
  tack runs [--plain]            Browse runs in the workspace (Enter resumes one in a chat); --plain prints a table
  tack ... --on-unknown halt|skip|retry   What recovery does with a bash or MCP call whose outcome is unknown (default halt)
  tack recover [<run>] [--resolve t3.c0=skip|rerun]... [--kill-orphans] [--discard] [--recover-unsandboxed]
                                 Continue a run whose process died (same run), or say why that is unsafe;
                                 with no run, list unsealed runs. Elevations are never restored: pass them again
  tack --resume <run> [message]  Continue a past run in a new run (run: last, an ID, or the end of one)
  tack --branch <run> --at <id> [message]  New run from a past run, up to the turn of block c<id>/r<id>
  tack cut [--transcript FILE] --list | ID...
  tack mcp add <name> [--policy allow|ask|deny] [--allow-tool PAT]... [--ask-tool PAT]... [--deny-tool PAT]... [--network | --allow-host HOST...] [--secret NAME]... -- <command> [args...]
  tack mcp add <name> --url <https://...> [--policy allow|ask|deny] [--allow-tool PAT]... [--ask-tool PAT]... [--deny-tool PAT]... [--secret NAME]... [--header "Name: Value"]...
  tack mcp list | remove <name>  Manage MCP servers (local servers run in a sandbox; remote servers use HTTP)
  tack secret set NAME | list | rm NAME   Secrets for extensions and MCP servers (value on stdin)

Options
  --provider <p>         claude-api (ANTHROPIC_API_KEY) | claude-sub (Claude plan, through the signed-in Claude Code CLI)
                         | openai-api (OPENAI_API_KEY) | chatgpt-sub (login chatgpt)
                         | gemini-sub (Gemini plan, through the signed-in Gemini CLI). Unattended default claude-api
                         Also any provider from tack providers, tack providers add, or openai-compatible with --base-url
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
  --deny-read PATH       Hide this workspace path from reads and writes (repeatable)
  --hide-dotenv          Hide .env*, private key, and .pem/.key files inside the workspace (.env.example stays readable)
  --cut-nudge            From 40k tokens, suggest cutting the 3 largest older blocks (again every +30k, at most 3 times)
  --json                 For CI: print one JSON line with the outcome on stdout (other output goes to stderr)
  --sign                 Sign an Ed25519 attestation bundle at run end (uses ~/.config/tack/signing.key)
  --signing-key PATH     Sign the run attestation with a specific Ed25519 private key PEM
  --subruns              Allow delegating read-only, budget-sliced subruns via the subrun tool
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

export function fmtTok(n: number): string {
  if (n >= 1e6) return `${(n / 1e6).toFixed(2)}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)}k`;
  return String(n);
}

export function fmtDur(ms: number): string {
  const s = Math.floor(ms / 1000);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  return h ? `${h}h${String(m).padStart(2, "0")}m` : m ? `${m}m${String(sec).padStart(2, "0")}s` : `${sec}s`;
}

export function num(v: string | undefined, name: string, def: number): number {
  if (v === undefined) return def;
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) throw new Error(`--${name} must be a positive number, got "${v}"`);
  return n;
}

export function parseCliArgs(args: string[] = Bun.argv.slice(2)): { values: Values; positionals: string[] } {
  const parsed = parseArgs({
    args,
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
      "deny-read": { type: "string", multiple: true },
      "hide-dotenv": { type: "boolean" },
      "allow-host": { type: "string", multiple: true },
      "chain-only": { type: "boolean" },
      sign: { type: "boolean" },
      "signing-key": { type: "string" },
      pubkey: { type: "string" },
      subruns: { type: "boolean" },
      force: { type: "boolean" },
      out: { type: "string" },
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
  return { values: parsed.values as Values, positionals: parsed.positionals };
}
