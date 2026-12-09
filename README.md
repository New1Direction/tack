# Tack

A small coding-agent loop in Bun + TypeScript. No runtime dependencies.

- 4 tools: `read`, `edit`, `search`, `bash`
- A read-only, hash-chained execution log that records every tool call and result
- An editable transcript: the agent cuts its own context, and the task block stays pinned
- `<image path="..." />` in the transcript shows the image to the model
- A meter after every turn: turn, context size, tokens, cost, elapsed time
- Providers: `claude-api`, `openai-api`, `chatgpt-sub` (official Sign in with ChatGPT)

Design rule: the harness makes few decisions and enforces many guarantees.

## Run

With Bun installed, run these commands once from the harness folder to put `tack` on your shell path. The example uses `~/.local/bin`.

```bash
mkdir -p ~/.local/bin
ln -s "$PWD/src/index.ts" ~/.local/bin/tack
```

Type `tack` in a project folder to open a terminal chat. The full-screen view keeps the prompt below the conversation and shows tool activity as it happens. Enter sends, Esc clears the draft, ↑ recalls a previous message, and PgUp/PgDn scroll the conversation. Type `/exit` to leave. The conversation shares one transcript, execution log, and set of run limits. Use `tack "your task"` for a single task or `tack --help` for options.

```bash
bun install                    # dev types only
sudo apt install bubblewrap    # Linux: OS sandbox for bash. macOS uses the built-in sandbox-exec.

# Anthropic API key
ANTHROPIC_API_KEY=... tack --effort max -w ~/repo "Fix the failing tests and report results"

# OpenAI API key
OPENAI_API_KEY=... tack --provider openai-api -w ~/repo "..."

# ChatGPT Plus/Pro plan
tack login chatgpt          # browser sign-in, once
tack --provider chatgpt-sub -w ~/repo "..."
```

`tack --help` lists every flag (limits, sandbox mode, `--no-network`, `--price`, `--task-file`).

Tack recommends `--effort max` for demanding coding tasks when quality matters more than time or token cost. Use `--effort xhigh` if your model supports it and you want a step below `max`, or if `xhigh` is its highest level. Omit the flag to use the provider default.

During tool calls, the harness keeps reasoning state in memory and reuses it while the preceding conversation still matches.

Exit codes: `0` the agent finished (its report is on stdout), `1` error, `2` stopped by a limit, `130` interrupted.

## Files per run

```
<workspace>/.harness/.gitignore                    "*", so runs never get committed
<workspace>/.harness/runs/<id>/transcript.md       the agent's editable context
<workspace>/.harness/runs/<id>/log/execution.log.jsonl
```

Check a log later: `tack verify <path>`.

## Guarantees

| What | How |
|---|---|
| Log is read-only | bash runs in bubblewrap (Linux) or sandbox-exec (macOS) with the log dir mounted read-only. The runtime proves this with a probe at startup and falls back to a weaker mode if the probe fails. Without a sandbox, the runtime keeps an in-memory copy, restores the file if anything changed it, and records a `log_tamper` event. Every line is SHA-256 chained. |
| Workspace jail | Default `--sandbox workspace`: the filesystem is read-only except the workspace, temp dirs and tool caches (`~/.cache`, `~/.bun`, `~/.npm`, `~/.cargo`, ...). Use `--sandbox log` to allow writes anywhere except the log. |
| Valid requests every turn | However the agent edits the transcript, each tool call is sent only together with its result; otherwise both become plain text. Roles alternate, images only go into user turns, and the conversation always ends on a user turn. Every fix is reported to the agent once, in a meter note. |
| Pinned task | Restored on every turn if the agent edits or deletes it. |
| No half-run edits | If a reply is cut off by the output limit, its last tool call is not run. |
| No hung commands | Each bash call gets its own process group. On timeout the whole group is killed. Background jobs survive between calls and are killed when the run ends. |
| No key leaks into bash | Provider API keys are removed from the bash environment. |
| Limits | `--max-turns`, `--max-cost` (API providers), `--max-time`, bash timeout, output caps. |
| Retries | 429/5xx/529 and network errors back off and retry (honors `retry-after`). Dropped SSE streams are retried. |

## Transcript format

```
=== PINNED TASK ===
...
=== END PINNED TASK ===

=== ASSISTANT ===
=== TOOL_CALL [id=.. name=..] ===        one line of JSON args
=== TOOL_RESULT [id=.. name=.. error=..] ===
=== METER ===
=== USER ===                             agent notes / image tags
```

Content lines that start with `===` are stored with one extra leading backslash, so tool output can never break the format.

## Changes from the draft

- **`claude-sub` removed.** Anthropic's terms don't allow Claude Free/Pro/Max OAuth tokens in third-party harnesses. Since April 4, 2026 that traffic also bills as extra usage instead of plan usage. Use `claude-api`.
- **`chatgpt-sub` rebuilt** on OpenAI's documented flow for open-source clients: PKCE, dynamic client registration, `127.0.0.1` callback, rotating refresh tokens, inference on `api.openai.com/v1/responses`. It no longer reads `~/.codex/auth.json` or calls `chatgpt.com/backend-api`. Parallel runs share one sign-in safely, because refresh is under a file lock.
- **The log is really read-only now.** `chmod 0444` alone doesn't stop the agent's bash, since it runs as the file owner (or root).
- **Bugs fixed:**
  - A bash timeout hung forever when a child process held the output pipe.
  - Anthropic returned 400 errors because tool results were sent after other content.
  - Images were placed in assistant turns.
  - `=== ... ===` lines in tool output split blocks.
  - Pairing checked ids but not message adjacency.
  - Cut-off tool calls were executed.
  - `rg -m` limited matches per file, not in total, and the promised grep fallback didn't exist.
  - The whole log was rewritten on every append, which is O(n²).
  - API keys were visible to bash.
  - There were no retries.
- **Models and prices are current**: `claude-sonnet-5-5`, `gpt-6.2-sol` by default. Prices were checked 2026-12-09 in `src/pricing.ts`.

## Tests

```bash
bun test          # 28 tests
bun run typecheck
```

The e2e tests run the real CLI against mock Anthropic, OpenAI and ChatGPT-auth servers. The mocks reject what the real APIs reject: role order, tool_result placement, orphaned calls and outputs, images in assistant turns, and system-role items. The sandbox tests run bubblewrap for real.

## Not verified live

- No call was made to the real APIs while building (no keys on the build machine). Request shapes are checked against mocks that follow the documented rules.
- The ChatGPT login follows OpenAI's Sign in with ChatGPT pages. The docs don't spell out the refresh request, so it uses the standard OAuth fields: `grant_type=refresh_token`, `client_id`, `refresh_token`, `resource`.
- The macOS `sandbox-exec` profile wasn't run here. The startup probe checks it on your Mac and steps down if it fails.
