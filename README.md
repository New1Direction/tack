# <img src="docs/assets/tack-wordmark.svg" alt="Tack" width="162">

**A terminal coding agent, in the spirit of [pi](https://github.com/earendil-works/pi), that can't escape, can't lie about what it did, and can forget without losing anything.**

Tack works in your repository in a chat or on a single task. Every command it runs is in an OS sandbox that's on by default (`sandbox-exec` on macOS, bubblewrap on Linux), so it reads project files rather than your whole computer, writes only in the workspace and reaches the network only if you allow it. Everything it does goes into a sealed, hash-chained log that the model can't change and that you check with `tack verify`. And Tack manages the model's context itself: old tool output can be cut down to a pointer into the log, and the harness, not the model, decides when a cut pays for itself.

- **Providers:** the Anthropic and OpenAI APIs, a ChatGPT subscription, a Gemini plan, Google Gemini, OpenRouter, and 21 more (Groq, DeepSeek, Fireworks, Vercel AI Gateway, MiniMax, Together, Cerebras and others) with per-model prices and prompt caching.
- **Sessions:** resume or branch any past run in a new run; the parent's log stays sealed and `tack verify` checks the whole chain.
- **Crash recovery:** kill Tack at any point and `tack recover` continues the same run, or stops and says which call has an unknown outcome. A command that may have run is never repeated on its own.
- **Skills:** `SKILL.md` folders in the format pi and Claude Code use, listed in one line each and read on demand from read-only copies.
- **Extensions:** your own tools and `/commands`, each call in its own sandbox with no access to the log, receipts or your config.
- **MCP:** servers run in their own sandboxes, called with allow, ask or deny per server, with secrets given only to the server that names them.
- **Terminal chat:** streaming Markdown replies, a multi-line editor and a run browser. Text from the model can't drive your terminal, and approvals need `yes` typed key by key.

![Tack running bun test and showing the result above the next prompt](docs/assets/terminal.png)

## Install

Tack runs on macOS and Linux. On Linux, install bubblewrap at `/usr/bin/bwrap` for sandboxing ([get bubblewrap](https://github.com/containers/bubblewrap)).

With [Bun](https://bun.com/) installed, one command puts `tack` on your `PATH`:

```sh
bun add -g github:New1Direction/tack
```

Tagged releases also attach single-file binaries for macOS and Linux (arm64 and x64) with SHA-256 checksums. To work on Tack itself, clone the repository and run `bun src/index.ts`.

## Start a session

From the repository you want to work in, run

```sh
tack
```

On first launch, type to filter providers and press **Enter** or click a row. Tack remembers your provider and model for future interactive chats. Press **Esc** to cancel setup. You can reopen it with `/provider` or sign in with `/login` at any time.

| Provider | Setup inside Tack |
| --- | --- |
| ChatGPT subscription | Choose **ChatGPT subscription**. If you need to sign in, finish in your browser and return to Tack. |
| Anthropic, OpenAI and other APIs | Choose the API, then paste your key into the **Input hidden** prompt. Tack saves it in its private secret store. An environment key takes priority. |
| Gemini plan | Choose **Gemini plan** to use your existing [Gemini CLI](https://github.com/google-gemini/gemini-cli) sign-in. For initial Google setup, run `gemini` once. |

Keep credentials out of ordinary messages and slash commands. Explicit flags such as `tack --provider chatgpt-sub` still work. Unattended tasks ignore the saved chat preference and default to `claude-api`.

Tack also speaks OpenAI Chat Completions, which most other providers use. `tack providers` lists them (Groq, DeepSeek, Together, Cerebras, Moonshot, Z.ai, Hugging Face, NVIDIA, Baseten and others) with the variable each one reads its key from; `tack providers <name>` lists that provider's models, context windows and prices. Some of them serve models in the Anthropic Messages format instead (OpenRouter's and Fireworks' Anthropic-format models, MiniMax, Vercel AI Gateway); Tack picks the format per model. Google Gemini uses its own API: `tack --provider gemini` with `GEMINI_API_KEY`, a key from Google AI Studio. To use a Gemini plan instead, `--provider gemini-sub` runs the official Gemini CLI, signed in as you, with all of its own tools, hooks, extensions and skills switched off; its only tools are Tack's, which run in Tack's sandbox and log. Tack never reads or copies the CLI's Google sign-in, which Google's terms forbid other tools to use. The CLI keeps its own conversation, so a cut or summary makes Tack start a new CLI session from the whole conversation as text, and token counts arrive once per answer. For example, `tack --provider deepseek` with `DEEPSEEK_API_KEY` set, or stored once with `tack secret set DEEPSEEK_API_KEY` (the key on stdin) so it stays out of your shell. Any provider's key works either way. Any other Chat Completions endpoint, such as a local model server, works with `--provider openai-compatible --base-url <url> --model <id>` (key, if needed, in `OPENAI_COMPATIBLE_API_KEY`).

The provider list, prices and per-model request quirks come from [pi](https://github.com/earendil-works/pi)'s catalog (MIT); see [THIRD_PARTY.md](THIRD_PARTY.md).

A useful first prompt is “Run the tests and tell me what they cover.” Replies stream in and render as Markdown. Press **Ctrl+O** to inspect tool output, **Shift+Enter** (or Alt+Enter) for a new line, **↑** for earlier messages, enter a follow-up to continue the session, or type `/exit` to return to your shell. The conversation stays in your terminal's scrollback after you leave.

Click inside a draft to move the cursor. Click the **model** or **Effort** below the input box to change it without sending the draft. In terminals with mouse reporting enabled, you can also click a menu row or scroll with the wheel. Set `TACK_MOUSE=off` to use the main terminal screen and its native mouse selection.

Type **`/`** to open the command menu, then type to filter. Use **↑↓** to select, **Tab** to complete a command, **Enter** to run it and **Esc** to cancel. Tack handles unknown commands locally. Start a message with `//` to send a literal leading slash, as in `//tmp/example`.

| Command | What it does |
| --- | --- |
| `/provider` | Switch providers or connect a new one. Your next message shares this chat with the chosen provider. Use `/clear` first for a fresh conversation. |
| `/login` | Sign in or replace a stored key. Use `/login chatgpt` to open the ChatGPT sign-in page directly. |
| `/model` | Search models by provider or model ID. Use `/model gpt-6.3-astra` to stay on the current provider or `/model chatgpt-sub gpt-6.3-astra` to name both. |
| `/effort` | Choose a reasoning level for this model, set it directly with `/effort high` or reset with `/effort default`. `/reasoning` is an alias. |
| `/help` | Show shortcuts and commands, including extensions loaded for the active run. |
| `/clear` | Seal the current run and start a fresh chat with the selected model. Saved runs remain available through `tack runs`. |
| `/compact` | Ask the selected model to summarize older context. Tack keeps the pinned task and recent rounds. The summary uses one model call when there is older work to summarize. |
| `/sandbox` | Show the sandbox status. Use `/sandbox on` or `/sandbox off` to change it for this run. |
| `/exit` | Finish the run and return to the shell. |

The picker checks the active [ChatGPT account’s model list](https://developers.openai.com/siwc/token-sharing-open-source/models-and-inference), OpenAI API, [Anthropic](https://platform.claude.com/docs/en/api/models/list) or [OpenRouter](https://openrouter.ai/docs/guides/best-practices/reasoning-tokens) when available. Lookup requests contain no conversation text. Other providers, custom endpoints and offline sessions use local suggestions. A suggestion alone does not guarantee account access.

Switching preserves the conversation, so the next request, including a summary, shares context with the selected provider. Use `/clear` first for a clean start. A switch resets `--price` to the new model’s rates. Changing providers also resets the cache lifetime and requires starting Tack without `--base-url`.

For a single task, pass the prompt as an argument. Use `-w` to target a workspace explicitly.

```sh
tack --provider chatgpt-sub -w ./my-project "Fix the failing tests and verify the change."
```

If the workspace root has `AGENTS.md` or `CLAUDE.md`, Tack adds them to the model's instructions (up to 32 KiB, recorded in the log by hash). The runtime's limits still apply. A symlink cannot pull in a file from outside the workspace. Use `--no-project-instructions` to skip them.

**Skills** are folders with a `SKILL.md` whose front matter has a `name` and a one-line `description`, the format pi and Claude Code use. Tack loads personal skills from `~/.config/tack/skills` and project skills from the workspace's `.tack/skills`; a personal skill wins a name clash. At the start of a run it copies each skill into the run folder, where the model can read it but not change it, and records each skill's hash in the log. The model sees only one line per skill (name and description, under 50 tokens) and reads the body with `read` when a skill fits. Skills can't be symbolic links or contain them. Use `--no-skills` to skip them.

Use `--model` and `--effort` to choose settings at launch. [GPT-6.3 Astra](https://developers.openai.com/api/docs/models/gpt-6.3-astra) accepts `low`, `medium`, `high`, `xhigh` and `max`. Other models may offer fewer levels or an on/off switch. Tack maps low, medium and high to 1,024, 4,096 and 16,384 thinking tokens on Gemini 2.5. For the Gemini CLI, select a specific model to control its effort. When a model has no known control, Tack leaves reasoning to the provider. An incompatible effort resets to the provider default on a model switch.

## Inspect a run

Tack writes each run to `.harness/runs/<id>/` inside the workspace.

| File | Contents |
| --- | --- |
| `transcript.md` | The pinned task, conversation, tool results, and per-turn usage. Only Tack writes it: the model's tools and shell cannot. |
| `log/execution.log.jsonl` | The execution record, including model turns, tool calls, captured output, and final status. |

The model views a local image by writing a reference such as `<image path="screenshot.png" />` in its reply; Tack shows the image in the next turn. Tack loads it under the read tool's rules (Tack's private state is refused, and with the sandbox on the read goes through it) and only if the file really is a PNG, JPEG, WebP or GIF. If the model shortens a tool result in the transcript, you can still inspect the captured output in the log. To verify the log against the completion receipt on this host, substitute the run ID in this command.

```sh
tack verify ".harness/runs/<id>/log/execution.log.jsonl"
```

Before an entry is hashed, Tack replaces known secret formats (API keys, tokens, private keys, seed phrases) with a `[REDACTED:kind]` marker. The entry records the kind and a short fingerprint, never the secret. A secret that a command prints still reaches the model during that run; scrubbing keeps it out of the stored log. Earlier runs under `.harness/runs` are read-only to the model, so it can search them but not rewrite them. [Patterns](src/redact.ts)

Tack writes a receipt in its private config directory (`~/.config/tack`, or `$TACK_CONFIG_DIR`) when the run finishes. Nothing inside the sandbox can read that directory, so keys you keep there stay out of the model's reach. On first run Tack moves anything left in the old `~/.config/minimal-harness` into it. Verification binds the exact log bytes to their original location. For a copied, older, or unfinished log, `verify --chain-only` checks internal consistency. Anyone who controls both the log and the host receipt store controls this local check.

### Trim working context

The model asks for cuts; the harness decides when they apply. In the pilot, cuts the model made mid-task cost about 50% more on Anthropic than not cutting, because each one rewrote the cached prompt after it (see [FINDINGS.md](FINDINGS.md)). So Tack applies a requested cut only when it pays for itself.

From the model’s shell, `"$TACK_BIN" cut --list` lists completed tool blocks with their size, log sequence, and estimated tokens after each block. The estimate uses four UTF-8 bytes per token of transcript text. Provider formatting, images and reasoning can change the actual cache cost. Use short IDs to batch changes:

```sh
"$TACK_BIN" cut c12 r12 r19
jq 'select(.seq == 12) | {arguments, output}' "$TACK_LOG"
```

`c12` shortens long string arguments, including both sides of a whole-file edit. `r12` replaces the result body with a log pointer. Outside a run the command validates every ID and atomically replaces the transcript. From another terminal, supply `--transcript FILE`. Use `--no-cut` for a run without the command or its prompt guidance.

Tack skips cuts that would leave the transcript the same size or make it larger. Its savings estimate counts the UTF-8 bytes removed after replacing the content with a pointer.

After a resume, `r12` refers to this run. Earlier blocks appear as `r12@RUN` or `c12@RUN`, where `RUN` is the original run ID. Use the exact ID from `cut --list` for both cuts and `--branch --at`. Look up entry 12 in that run’s log.

With `--no-shell`, the model can read a full log entry by passing the path to `execution.log.jsonl`, `offset` equal to the sequence number and `limit: 1` to `read`. If the response includes `next_column`, pass that number as `column` on the next read of the same entry.

**Automatic context management** runs before each model call, even with `--no-cut`. Tack uses a window reported by the model picker, the bundled catalog or a working default of 128,000 tokens. For a local model with an 8K window, pass `--context-window 8192`. Tack reserves space for the reply (by default up to 32,000 tokens or a quarter of the window, whichever is smaller) and a 10% margin. The estimate includes instructions, tool definitions, images, reasoning and the newest tool results.

If needed, Tack omits older complete rounds from the request and marks shortened tool results. It keeps the original task, latest user request and matching tool calls and results. This step leaves the transcript intact and costs no extra summary call. The log records `context_window` with the estimated sizes. If the endpoint explicitly rejects the context length, Tack tries a smaller request once and remembers the reduced budget for that model during this run. If essential input cannot fit, Tack stops with `context_limit`. Token counts are estimates, so set an explicit window when your endpoint has a smaller limit.

`--cut-nudge` reminds the model once context reaches 40,000 tokens, listing the three largest blocks it has already seen and the exact command to cut them. It repeats after each further 30,000 tokens, at most three times. `--compact-at <tokens>` takes the other approach: past that size, Tack has the model summarize older turns and keeps the most recent quarter of that size (at most 20,000 tokens) as it was.

When a cut takes effect is the harness's decision, not the model's. Inside a run, `tack cut` and the `cut` tool only record the request; before the next request Tack applies each cut that pays for itself now: `removed tokens × turns left × read price > tokens after the cut × (write price − read price)`, with prices per model as multiples of its input price (`src/pricing.ts`, with links to both providers' price pages) and turns left guessed low: the lower of the turns taken so far and the median turns earlier runs in this workspace still had at that point (`--cut-turns-left` sets it by hand). A cut near the end of the transcript usually pays; a deep one usually waits until the next task or until the cache has expired, when the rewrite costs nothing extra. `--cut-timing immediate` applies every cut at once (the eval uses this, to measure cutting itself) and `deferred` always waits. `--cache-ttl` picks the cache lifetime: `5m` or `1h` on claude-api, `30m` or `12h` on openai-api. The nudge lists only cuts that would apply now. These settings come from flags read once at startup; nothing the model runs inside the sandbox can change them.

The model cannot write the transcript itself, so it cannot skip this rule. File tools refuse the run directory except its scratch folder (`tmp/`) and `requests/`, where cut requests wait; with the sandbox on, the shell gets the same limits from `sandbox-exec` or `bwrap`, and the sealed log stays read-only. With `--sandbox none` the shell has no such limits.

`--drop-thinking` (off by default) stops replaying earlier turns' reasoning when a new chat message starts a turn, if that pays for itself by the same rule (or the cache has expired). The reasoning of the current task is always kept, and dropped reasoning never comes back, so the cached prefix stays stable. A single unattended task has no new user turns, so the flag changes nothing there.

Why the rule: a deep cut invalidates the cached prefix from that block onward. At $2.50 per million cache-write tokens, rebuilding a 100k-token suffix costs about $0.25, while removing 5k cached tokens at $0.10 per million saves about $0.0005 per later turn. Replaying 30 days of real sessions, the best cut rules saved about 3–13% of the input bill ([FINDINGS.md](FINDINGS.md)).

## Extensions

An extension adds tools the model can call and commands you can type in chat (`/name args`). Put each one in its own folder under `~/.config/tack/extensions`, with an `extension.json`:

```json
{
  "name": "shout",
  "version": "0.1.0",
  "command": ["bun", "./main.js"],
  "network": false,
  "tools": [{ "name": "shout", "description": "Return the text in capitals",
              "input_schema": { "type": "object", "properties": { "text": { "type": "string" } } } }],
  "commands": [{ "name": "ping", "description": "Replies pong" }]
}
```

Each call starts `command` with one JSON request on stdin, `{"kind": "tool", "name", "arguments"}` or `{"kind": "command", "name", "args"}`, and reads one JSON line from stdout: `{"text": "...", "is_error": false}`. Arguments starting with `./` are files in the extension's folder; the working directory is the workspace.

Every call starts a new sandboxed process, so an extension keeps no state between calls: nothing in memory, no open connections. To remember something, write it to a file in the workspace, or put it in the reply so the model has it.

What an extension can and can't do:

- Extensions load only from `~/.config/tack/extensions`, never from a repository. At the start of a run each is copied into the run folder and runs from that read-only copy; its name, version and content hash go in the log.
- **Every call runs in its own OS sandbox, even when the run uses `--sandbox none`.** In it, every run's log and the receipts are read-only or hidden, `~/.config/tack` is hidden, and the workspace has the same access as the model's commands. The network is off unless the manifest says `"network": true`.
- An extension gets a clean environment: `PATH`, `HOME`, the locale, a scratch `TMPDIR`, `TACK_EXTENSION_DIR` and `TACK_WORKSPACE`. No API keys and none of Tack's own variables.
- The protocol has no way to change the sandbox, write the log or the transcript. Tool calls are logged like any other tool call; chat commands are logged as `extension_command` and their output is shown to you, not sent to the model.
- An extension that needs a credential names it: `"secrets": ["GITHUB_TOKEN"]`. Store it once with `tack secret set GITHUB_TOKEN` (the value is read from stdin into `~/.config/tack/secrets`, mode 600). Only extensions and MCP servers that name a secret get it, in their environment; the model's commands never do, and its value is scrubbed from the log. An extension whose secret isn't set is not loaded.
- Without an OS sandbox (no `sandbox-exec` or bubblewrap), extensions are not loaded. `--no-extensions` skips them.

## MCP servers

```sh
tack mcp add github --policy ask --network --secret GITHUB_TOKEN --description "GitHub issues and PRs" -- github-mcp-server stdio
printf %s "$TOKEN" | tack secret set GITHUB_TOKEN
tack mcp list            # tack mcp remove <name>
```

The model uses MCP tools as commands in its own sandbox, not as tool schemas in every request. The prompt lists only the servers' names and descriptions:

```sh
tack mcp                                         # list servers
tack mcp github                                  # list github's tools and their arguments
tack mcp github list_issues --json '{"repo": "o/r"}'   # call one (or give the JSON on stdin)
```

How a call works and what a server can reach:

- The command hands its request to Tack through the run folder. Tack, outside the sandbox, checks the server's policy, calls the server, records the call in the sealed log as `mcp_call`, and returns the result.
- **Policy:** `allow` runs the call; `ask` asks you to type `yes` for each call, as for a command outside the sandbox (unattended runs deny unless started with `--approve-unsandboxed`); `deny` refuses without starting the server.
- **Every server runs in its own OS sandbox,** with the extension profile: logs and receipts read-only or hidden, `~/.config/tack` hidden, the workspace as for the model's commands, network only with `--network`. Keep server programs outside `~/.config/tack`, which servers can't read either.
- A server gets a clean environment with only the secrets it names. Servers can't see each other's secrets, and the model's commands see none.
- Servers start on first use and stop when the run ends. Requests from a server back to the client (sampling, roots, elicitation) are refused.
- MCP needs the OS sandbox and the shell: without either, servers are not offered. `--no-mcp` skips them.

## Resume or branch a run

`tack runs` opens a list of the runs in a workspace, newest first, with how each ended, turns, cost and task (and the parent of a branch). ↑/↓ choose a run and **Enter** continues it in a chat, with that run's provider and model unless you pass others. `tack runs --plain`, or any output that isn't a terminal, prints a tab-separated table instead.

```sh
tack --resume last "Now add a test for it."
tack --branch 6834b259 --at c12 "Try the other approach instead."
```

- `--resume <run>` continues a run in a **new** run. Its transcript starts as a copy of the old one, then your message.
- `--branch <run> --at <id>` does the same but copies only up to the end of the turn that ran block `c<id>` (or `r<id>`), so a tool call is never left without its result.
- `<run>` is `last`, a run ID, its start or end (such as the last 8 characters), or the run's folder.
- The old run's folder and sealed log are never changed. Tack refuses to continue a run whose log does not verify.
- The new run's `run_start` records the parent's run ID, the hash of the parent log's last entry and the branch point. `tack verify` on the new log checks every run in the chain, and fails if a parent's log changed after the child started from it.
- With no message, `--resume` and `--branch` open a chat that continues the run.
- The system prompt holds nothing specific to one run (each run's file paths are in a note at the start of its part of the context), so a resumed run reuses the parent's prompt cache. In a live check on Claude Sonnet 5.5, a resumed run's first request read the parent's whole 2,971-token prompt from the cache.

## Recover a run after a crash

A run whose process died (a crash, `kill -9`, a shutdown, a closed terminal) can continue as the **same** run:

```sh
tack recover            # list runs that can be recovered or are waiting on you
tack recover last
```

- Before each model call and tool call, Tack writes what it's about to do to a recovery journal, and the result before anything depends on it. Recovery restores the transcript as the interrupted request saw it, reuses saved model answers and tool results, and continues.
- **Recovery stops on uncertain commands by default.** Reads and searches run again. Tack checks edits against file hashes. A command can run automatically only if the journal proves it was never released. Once released, a command without a saved result has **outcome unknown**, even if power failed before the command began. Inspect the effects before choosing `--resolve t3.c0=skip` to continue or `--resolve t3.c0=rerun` to accept a possible duplicate.
- `--on-unknown halt|skip|retry` at the start of a run sets that answer for bash and MCP calls in advance (default `halt`). It's recorded in the log and can't be changed by `tack recover`.
- Permissions are never carried over: `--network`, `--allow-host`, `--allow-read`, `--keep-env`, `--approve-unsandboxed` and `--sandbox` must be passed to `tack recover` again, and approvals are asked again. A run started with `--sandbox none` needs `--recover-unsandboxed`.
- Recovery uses the original workspace, even when you run `tack recover last -w /path/to/project` from elsewhere. A moved or copied run cannot be recovered in a different workspace.
- Only one process can own a run. Any surviving command or background child blocks replay, even if its parent shell already returned. `--kill-orphans` stops the group and checks that it exited. An unfinished call still has an unknown outcome.
- Ctrl-C ends a run and seals it. SIGTERM and SIGHUP (shutdown, closed terminal) leave it recoverable.
- The journal holds raw model answers and tool output, so it lives in `~/.config/tack/recovery/`, hidden from the model, extensions and MCP servers. It's deleted when the run seals, by `tack recover <run> --discard`, or after 7 days untouched.
- A chat recovers in a terminal and carries on where it stopped. A run with extensions recovers using the copies it started with; an extension call that may have taken effect halts until you `--resolve` it. Guarantees, limits and the crash tests: [DURABILITY.md](DURABILITY.md).

## Require a passing check

Give an unattended task a command that decides whether its output is acceptable. For example, to fix a parser while keeping an existing regression test intact, run

```sh
tack --json --max-cost 2 \
  --check 'bun test test/parser.test.ts' --check-file test/parser.test.ts \
  "Fix the parser bug"
```

When the model proposes a final answer, Tack stops its shell jobs and runs your command from the project root. A failed check sends bounded diagnostics back to the model if time, money and turns remain. The proposed answer stays in the log. A passing check releases the final answer. A refusal ends the run without running a check.

For a fast test, add `--check-after-edit` to the command above. Tack also runs the check once after a batch of tools that changed content with `edit`, provided another model turn remains. The model sees the result on its next turn. These extra checks use the same time budget, leave background jobs running and never authorize completion. The final answer still requires a fresh pass. Writes made only through shell commands do not trigger early checks.

Add `--self-review` with `--check` to hold back the first proposed answer that passes. Tack asks the same model to review the changes against the full task, trace an uncovered edge case and repair any gaps. The next proposed answer needs a fresh pass. The review happens once per run, even after recovery. The model can use its existing tools and spends at least one additional turn from the original budget. If the budget runs out before review, Tack withholds the draft.

The log marks the preliminary check with `phase: "review"` and the first review response with `self_review: true`. Only a passing `final` check can release an answer. Self-review cannot guarantee that the model spotted every defect.

Tack records the command and the SHA-256 of each `--check-file` before the first turn. Repeat the flag for additional files. If a pinned file changes, disappears, or becomes a link, the check fails. Recovery uses the original criteria. A new run, including a resume or branch, needs its own flags.

The command runs in Bash with `pipefail`, a read-only project, a temporary home and scratch space, no network, and a minimal environment. Use `$TMPDIR` for artifacts. The timeout is bounded by `--bash-timeout` and the remaining run time. Checks require the OS sandbox and exclude `--approve-unsandboxed`. A `--no-shell` run still permits the caller's check.

**What verified means.** The command exited successfully against the workspace at check time. Tack cannot determine whether a command covers the entire objective. Only files you explicitly pin are compared with their original contents. Pin test fixtures, configuration and scripts that define acceptance. Keep secrets out of the command and its output. The model can see both. Use `tack verify` separately to check the log's integrity.

## Run in CI

`--json` prints exactly one line on stdout when the run ends: `reason`, `exit_code`, `result` (the final answer), `turns`, `cost_usd`, `log_intact`, and the transcript and log paths. Everything else goes to stderr. Exit codes: 0 completed, 1 failed, 2 stopped by a limit, 130 interrupted. A provider’s explicit refusal ends an unattended run with `reason` set to `refusal` and exit code 1. Tack keeps the explanation in `result` and discards any proposed tool calls from that reply.

The JSON `status` gives the overall outcome. The `reason` provides the detail. When a check ran, `check` summarizes its last result. Each attempt has a separate `check` event in the log.

| Status | Meaning | Example reason |
| --- | --- | --- |
| `verified` | The caller's check passed | `verified` |
| `unverified` | The run finished without a caller check | `completed` |
| `failed` | A required check failed on the last turn or the run failed | `check_failed` |
| `budget_exhausted` | A run limit stopped further work | `max_cost` |
| `blocked` | A refusal, unavailable checker or recovery halt prevented completion | `refusal` |

The GitHub Action installs Tack and the Linux sandbox, runs the task and fails the step unless the run completed.

```yaml
- uses: New1Direction/tack@v0.8.0
  env:
    ANTHROPIC_API_KEY: ${{ secrets.ANTHROPIC_API_KEY }}
  with:
    task: Fix the failing test and verify it.
    max-cost: "3"
```

The action accepts `task`, `provider`, `model`, `max-cost`, `max-turns`, `args` (extra flags), `working-directory` and `upload-log`. It returns `reason`, `exit-code`, `result` and `log`. The development version also accepts `check` and `check-file` and returns `status`. Pin a revision containing those changes to use them. Only pass trusted workflow configuration to `check`.

With `upload-log: "true"` the action uploads `.harness/runs` (transcript and sealed log) as an artifact, even when the run fails, so a reviewer can download it and run `tack verify --chain-only` on the log to confirm what the agent ran. It is off by default: **on a public repository, any GitHub user can download workflow artifacts**, and the log holds every command and its output. Known secret patterns are scrubbed, but that is not a guarantee that nothing private is in it. The action prints a warning when it uploads from a public repository.

## Sandbox and run limits

What the sandbox, the sealed log and the other protections guarantee, and where each one stops, is in [SECURITY.md](SECURITY.md).

The default sandbox reads only the workspace, essential system and runtime paths, and directories you explicitly share. It does not expose your other projects, documents, Claude Code or Codex sessions. To share an external library or a tool installation, pass `--allow-read` once per directory:

```sh
tack -w ./app --allow-read ../shared-lib --allow-read /opt/example-sdk "Run the tests"
```

Paths are relative to the workspace unless absolute. Choose existing directories separate from the workspace; a home directory or a grant overlapping protected credentials or Tack state is refused. Grants are **read-only**, also apply to images, extensions, MCP servers and checks, and do not enable networking. Re-grant them on `tack recover`. A tool on `PATH` or a symlinked dependency outside the workspace may need a grant for its actual installation directory. Keep secrets out of the project and granted directories: anything read can reach the model provider.

Network is off by default. `--network` turns it all on; `--allow-host` allows only the hosts you list, for example to install packages:

```sh
tack --allow-host registry.npmjs.org "Add zod and update the tests."
tack --allow-host pypi.org --allow-host files.pythonhosted.org "Install the requirements and run pytest."
```

Commands then reach the network only through a proxy Tack runs outside the sandbox, set in `HTTPS_PROXY` and `HTTP_PROXY` (npm, pip, git, curl and Bun use it). `*.example.com` allows subdomains, `host:port` another port (80 and 443 otherwise). A host that isn't listed gets 403, a tool that ignores the proxy gets no network, and every connection, allowed or refused, is logged as a `network` entry.

Inside the sandbox, package-manager caches (npm, pip, Yarn, Bun, Go, uv and anything using `XDG_CACHE_HOME`) go to the run's scratch folder, since your home folder isn't writable there.

The model's commands can't read credential files in your home folder (`~/.ssh`, `~/.aws`, `~/.config/gh`, browser profiles, keychains and similar) and don't get credential-looking environment variables such as `GITHUB_TOKEN`. `--keep-env NAME` passes one variable through when a task needs it.

Start Tack in a project directory. The default tool sandbox allows writes in the workspace and its per-run temporary directory. Existing Git metadata and the execution log are read-only. Protected home tool installations are not writable. Tack’s private configuration, including ChatGPT credentials and log receipts, is hidden. Shell networking is off by default. The host provider client still connects to the model. Tack stops if its sandbox probe fails. [Sandbox implementation](src/sandbox.ts)

While the sandbox is on, the model can ask to run one command outside it with the `bash_outside_sandbox` tool, giving a reason. In a chat, Tack shows the command and reason and waits: type `yes` and press Enter to approve that one command. Anything else denies it, including Enter alone, Esc or pasted text. Unattended runs deny every request unless started with `--approve-unsandboxed`. The log records each request and decision before anything runs.

In a chat you can also type `/sandbox off` to run without the sandbox for a while, `/sandbox on` to restore it, and `/sandbox` to see which is in force. Tack handles these itself and logs each change; the model is told, but never sees the command and cannot send it. Nothing the model does can turn the sandbox off.

Use `--network` to allow tool networking for a run. The legacy `--sandbox log` setting now uses workspace restrictions. Explicitly passing `--sandbox none --network` gives shell commands the host user's filesystem and network access.

Use `--max-turns` and `--max-time` (minutes) to bound a run, and `--bash-timeout` (milliseconds) to limit a shell command. For API-key runs with known rates, `--max-cost` stops new model requests, including summaries, once the estimate reaches the limit. A request already in progress can take the estimate over the limit. Use `--price` to supply custom rates. ChatGPT subscription runs display an API-equivalent cost estimate. Gemini plan runs show token counts only by default. Run `tack --help` for all options.

## Terminal display

The chat is built on [pi-tui](https://github.com/earendil-works/pi) (MIT), pinned to one version and loaded only for the chat and the run browser. Headless runs, `--json`, the GitHub Action and `tack verify` never load it; they work with no packages installed.

Text from the model and from tools can't drive your terminal:

- Before anything is shown, escape sequences and control characters are removed, keeping only newlines and tabs. A reply can't move the cursor, paint a fake approval prompt, write your clipboard (OSC 52), set a hyperlink or the window title, or overwrite a line with carriage returns. Characters that reverse text direction are removed too.
- Markdown links show their address in full rather than becoming clickable links with hidden targets, and replies can't display inline images.
- An approval needs `yes` and Enter typed as separate keystrokes. Pasted text, with or without bracketed paste, is ignored and clears what you had typed, so pasting `yes` and a newline never approves.


Tack shows a spinning pin on first launch. During a normal run, a compact status line shows tool calls, elapsed time, and estimated tokens per second while the provider streams. Runs longer than 30 seconds finish with a pin landing beneath the reply.

<details>
<summary>Preview the animations and configure motion</summary>

![The Tack pin spinning, turning red on failure, and landing with sparks](docs/assets/loading.gif)

Run `tack --demo` for the pin, `tack --demo fire` for token fire, or `tack --demo status` for the status line. Demos run locally without provider credentials. Press **q** or **Esc** to exit.

Set `TACK_ANIM=minimal` for the compact status line or `TACK_ANIM=off` for static status. The default is `full`. For persistent preferences, create `~/.config/tack/config.json` (or `$XDG_CONFIG_HOME/tack/config.json` if set).

```json
{
  "anim": {
    "mode": "full",
    "scene": "fire",
    "reducedMotion": true
  }
}
```

This example selects a static fire scene during chat. Omit `scene` for the default layout. `TACK_ANIM` overrides `anim.mode`. Scenes require a color terminal of at least 60 columns by 20 rows. Setting `NO_COLOR` or redirecting output selects plain status.

</details>

## Development

The test suite uses local mock providers. From the Tack checkout, install the development dependencies, run the tests, and check the TypeScript types.

```sh
bun install
bun test
bun run typecheck
```

When loopback listeners are blocked, scripted provider and recovery tests stream the same mock replies over process IPC. If the OS sandbox cannot launch, only fixed test fixtures that do not depend on sandbox enforcement run with `--sandbox none --network`. Tests that need real sockets or sandbox enforcement report a skip.

Use `TACK_REQUIRE_INTEGRATION=1 bun test` for a release check. CI requires real loopback listeners and a working native sandbox on macOS and Linux for both the suite and the recovery sweep.

### Context evaluation

`bun eval/cut.ts` compares three ways of handling a growing context on a sandbox-capable host: no cutting (`off`), cutting with the nudge (`nudge`), and automatic summarizing at 40,000 tokens (`summary`). Each trial gets the same seeded workspace in every arm, with the evidence staged as files.

The default task, `postmortem`, is a controlled harness for the context mechanisms themselves. Twelve incidents arrive one at a time. Each answer depends on reading a prose incident chat (who was commander when, what they claimed, services named by nickname or owner), on-call notes, a team roster and a deploy log, about 65,000 tokens in all. The task runs with `--no-shell`: the model has only `read`, `edit` and, in the nudge arm, a `cut` tool. Without bash or search it has to read the evidence, so context reaches about 80,000 tokens and the arms differ. This is deliberately unlike everyday use: a model with a shell filters templated logs and keeps its context small (see Findings). The older `incidents` and `migration` tasks keep the shell.

The defaults are a small pilot: one `postmortem` trial per arm on `chatgpt-sub`, with `--max-cost 3` per trial. Use `--trials`, `--tasks`, `--arms`, `--provider`, `--model` and `--max-cost` to change them. The `--max-cost` limit is enforced for API-key providers only. Each result records outcome, peak context, cut blocks, nudge turns, summaries, cache-hit turns and API-equivalent cost; the summary reports pass rate per task and arm. Trials stopped by a turn, time or cost limit are counted as `limit`, and interrupted trials as `aborted`. Neither counts toward the pass rate.

Rerun with `--resume DIR` to reuse finished trials, for example to add trials with `--trials 3`. Resume refuses a directory started with a different provider, model, cost limit or eval protocol. Responses journals preserve an omitted cache counter as `null` in `model_turn.reported_cache`. An explicit zero means the endpoint reported zero for that request.

### Pilot grading

The [20-case bug benchmark](eval/bugs/README.md) measures cost per independently verified fix, completion errors, elapsed time and changes outside each task's expected files. Run `bun eval/bugs/run.ts --self-check` in a full clone to reproduce the failing and passing reference cases without an API.

Both pilots require five complete control and full-run pairs for a comparative verdict. Partial runs still report individual scores. The reading pilot parses a literal dictionary without importing the submitted Python module. The coding pilot runs the tests in a disposable, read-only copy with separate scratch space and networking disabled. It requires a working OS sandbox, including for `--self-check`, and checks for one before starting paid trials.

### Findings so far

Today's numbers in one place: [FINDINGS.md](FINDINGS.md).

**Long context didn't cost accuracy in the pilots so far.** With answers spread across 100k–400k tokens of documents that had to be read (`eval/reading-pilot`, `--no-shell`), `deepseek-v4-pro` and `deepseek-flash` got all 129 table entries right in every task, up to 374k tokens of context. Context management is about cost here, not correctness. Details and limits in [FINDINGS.md](FINDINGS.md).

**Scriptable tasks compress themselves.** In the December 2026 pilot (protocol 3, `incidents`, one trial per arm on `claude-sonnet-5-5`), the model never read the 133 KB of evidence into its context. It sampled 1.5 KB of one shard, wrote a Python script and answered all 16 batches with it. Tool output across the run was about 27,000 characters. Context peaked at 37,577–40,924 tokens in all three arms, so neither the nudge nor summarizing fired and no block was cut. All three trials passed 16 of 16 stages for $0.28–0.34 each, with prompt-cache reads on 34 of 35 or 35 of 36 turns. On work that code execution can do, context does not build up and cutting is not needed. Measuring cutting needs a task whose evidence has to be read and reasoned over.

**A shell filters templated prose too.** The first `postmortem` version kept the shell. Its chats were prose, but the filler lines came from about 25 templates. In the `off` trial the model read every file of the first incident, built a `grep -v` that removed all the filler, and read only what was left for the other eleven. It passed 12 of 12 with context peaking at 34,836 tokens, for $0.28. A capable model with a shell learns a generator's patterns from one example. That is why the `postmortem` task now runs without one; realistic, non-templated logs would be needed to test cutting with a shell.

**Under real pressure, cutting and summarizing worked but cost more.** With `--no-shell` (protocol 5, one trial per arm on `claude-sonnet-5-5`), every arm passed 12 of 12 incidents:

| Arm | Turns | Peak context | Blocks cut | Summaries | Cache-hit turns | Cost |
| --- | --- | --- | --- | --- | --- | --- |
| off | 37 | 129,102 | 0 | 0 | 36 of 37 | $0.66 |
| nudge | 40 | 85,432 | 7 | 0 | 39 of 40 | $0.99 |
| summary | 40 | 48,005 | 0 | 3 | 39 of 40 | $0.98 |

The model followed both nudges and cut once more on its own. Summarizing kept context under 48,000 tokens without losing an answer. Both cost about half as much again as doing nothing, because every cut or summary rewrites the cached context after it. On Sonnet a cache write costs 25 times a cache read ($2.50 against $0.10 per million tokens), so removing X tokens with S tokens after the cut only pays off after about 24 × S ÷ X more turns. That is why Tack now applies a requested cut only when this break-even holds, instead of whenever the model asks. With accuracy at 12 of 12 in every arm, this task cannot show whether cutting helps accuracy; that needs a task the `off` arm starts to fail as context grows. One trial per arm is a pilot, not a result.

## License

[MIT](LICENSE)
