# Changelog

## v1.0.0

### Added

- **Remote MCP servers (Streamable HTTP)**: Register remote HTTP/SSE MCP endpoints with `tack mcp add <name> --url <https://...> [--secret NAME]... [--header "Name: Value"]...`, propagating `Mcp-Session-Id` headers, sending `DELETE` on shutdown, lazily initializing only after policy checks, scrubbing secret values from logs, and running without requiring a local OS sandbox.
- **Persistent extensions**: Set `"persistent": true` in `extension.json` to keep one sandboxed extension worker process alive across calls in a run (newline-delimited JSON IPC, automatic crash respawn, and clean shutdown on exit).
- **Per-host `NetProxy` allowlists for extensions & local MCP servers**: Set `"allowed_hosts"` in `extension.json` or pass `--allow-host <HOST>` to `tack mcp add` to enforce outbound HTTP(S) allowlists through Tack's proxy and log every connection in `execution.log.jsonl`.
- **Per-tool MCP policies**: Pass `--allow-tool <PAT>`, `--ask-tool <PAT>`, or `--deny-tool <PAT>` (supporting `*` wildcards) to override a server's default policy per tool.
- **In-workspace read hiding**: Pass `--deny-read <PATH>` or `--hide-dotenv` to hide `.env*`, `.pem`, `.key`, and private keys inside the workspace from both file tools and OS sandbox commands while keeping `.env.example` readable.
- **Workspace change manifests**: Every `run_end` seals a deterministic `workspace_changes` diff manifest (`added`, `modified`, `deleted`, `manifest_sha256`) covering all files modified on disk across `edit`, `bash`, and extensions.
- **Ed25519 execution attestations**: Generate signing keys with `tack keygen`, sign completed runs with `--sign` or `--signing-key <path>` (`runDir/attestation.json`), and verify offline with `tack verify --pubkey <path>`.
- **Read-only budget-sliced subruns**: Pass `--subruns` to let the model delegate exploratory reads/searches via the `subrun` tool into isolated read-only child runs (`read`, `search`, `cut` only) with strict turn/cost caps and parent-linked sealed logs.
- **Custom provider headers & binary self-updates**: Pass repeatable `--header "Name: Value"` (with `${SECRET}` expansion) to `tack providers add`; install binaries with `install.sh` and update them with `tack upgrade`.

### Improved

- Decomposed [cli.ts](src/cli.ts) and [runner.ts](src/runner.ts) into focused modules (`cli-args.ts`, `cli-model.ts`, `runner-context.ts`, `runner-tools.ts`, `runner.ts`), and hardened macOS CI workflow retries.

## v0.9.0

### Added

- **Claude Code plan** (`--provider claude-sub`) runs the official Claude Code CLI with your existing `claude auth login` sign-in. Tack never reads or copies your Claude credentials and strips API-key environment variables so it never falls back to API billing. The CLI runs in a private, empty directory with its own tools, setting sources, hooks, skills, auto-memory and auto-compaction disabled, and routes tool calls through Tack's sandbox and sealed execution log via an in-band MCP server.
- **First-launch provider setup & in-chat `/provider add` wizard**: Run `tack` to choose a provider, sign in with ChatGPT or add an API key in a hidden prompt. Use `/provider`, `/login`, or `/provider add` inside chat to register custom endpoints without leaving your session; Tack remembers the selected provider and model for future interactive runs.
- **Scratch workspace & project switching**: Start `tack` from your home directory to chat in `~/.tack/scratch`, and use `/cd <folder>` to switch into a project in a fresh chat.
- **Abliteration AI & DeepSeek live discovery**: Built-in `abliteration` provider (`ABLITERATION_API_KEY` or `ABLIT_KEY`) and live `/models` discovery + forward-compatible thinking/reasoning defaults for DeepSeek endpoints.
- **Persistent custom API providers**: `tack providers add <id> --base-url <url>` (and `tack providers remove <id>`) supports Chat Completions (`chat`), Anthropic Messages (`anthropic`), and OpenAI Responses (`responses`) wires, `--model`, `--no-key`, `--context-window`, `--max-tokens`, `--price`, and `--effort`, storing configs privately in `~/.config/tack/providers.json` and keeping custom keys out of tool sandboxes.
- **Live MCP smoke check**: Added `scripts/live-mcp-check.ts` alongside expanded DeepSeek and Abliteration AI checks in `scripts/live-check.ts`.

### Improved

- Better terminal text selection, project switching, live activity status feedback, and persistent runtime speedups: persistent sandboxed file worker, lazy CLI dispatch, pruning `glob` / `bwrap` workspace scans, parallel contiguous read-only tool batches, event-driven `fs.watch` MCP IPC with adaptive backoff, 33 ms coalesced TUI streaming, bounded transcript image caching, and faster regex pre-filters for secret redaction.

### Fixed

- Avoided macOS TCC `EPERM` failures in `canonical()` when resolving protected credential paths (`~/Library/Cookies`), and routed package cache variables (`cacheEnv`) into isolated MCP server and extension sandboxes.

## v0.8.0

### Added

- Use `--check-after-edit` with `--check` to give the model test feedback after each batch of edits that changes file contents. Tack still requires a fresh passing check before it accepts the final answer.
- Use `--self-review` with `--check` to have the model review its first passing draft once and repair any gaps. Tack keeps the original budget, preserves the review state during recovery and checks the final answer again. Both options are off by default.

### Improved

- Failed edits now point to ambiguous matches or suggest an exact retry when only the whitespace differs. Tack skips unchanged writes and still requires an exact match for a patch.
- Unattended runs warn the model when it has one turn left.

## v0.7.0

### Added

- Tack now checks each request against the model's context window. Long sessions keep the pinned task, latest instructions and recent tool calls together. Use `--context-window` to set a limit for a custom endpoint.
- The default sandbox restricts reads to the workspace and essential runtime paths. Use `--allow-read` to share additional directories.
- Click to position the cursor in a draft or change the model and reasoning effort below the input box. Use `/effort` or `/reasoning` from the keyboard. Model selection checks the active account where supported, with GPT-6.3 Astra included in offline suggestions and cost estimates.
- Chat has a searchable `/` menu. Use `/model` to switch models while keeping context, `/help` for commands and shortcuts, `/compact` for an on-demand summary and `/clear` to start a fresh run. Unknown commands stay local.
- **Gemini plan** (`--provider gemini-sub`) runs the official Gemini CLI with your existing sign-in. Tack never reads or copies your Google credentials. The CLI runs in a private, empty directory with its own tools, hooks, extensions, skills and tool discovery disabled. A token-protected local MCP server routes tool calls through Tack's sandbox and execution log.
  The CLI waits for tool results and resumes its session for follow-up messages. After a cut, summary, branch or recovery, Tack starts a fresh CLI session with the conversation as text. The CLI reports token counts once per answer and provides no cost estimate.
- Unattended runs and the GitHub Action can require a successful `--check` before accepting a final answer. Pin criteria with `--check-file`. JSON includes a separate completion status.
- Added a 20-case benchmark comparing ordinary runs and checked runs with held-out regression assertions.

### Fixed

- Recovery stops when a command was released but its result is missing, even if power was lost before the command left any evidence. Tack refuses to release a command if the journal cannot be fully synced.
- Recovery verifies the original workspace and waits for every surviving command group to exit, including background jobs from completed calls.
- Cuts and branches share run-qualified IDs. Cuts use net byte savings, and the read tool can page through long execution log entries.
- Tack skips summaries after the cost or turn limit. Explicit provider refusals fail unattended runs and preserve the provider’s explanation.
- The pilots require complete pairs. The reading grader parses literal tables, and the coding grader runs tests in a disposable OS sandbox.

## v0.6.0

More providers, and crash recovery for chats and runs with extensions.

### Added

- **Google Gemini** (`--provider gemini`, `GEMINI_API_KEY` from Google AI Studio) through Google's own API, with thought signatures echoed back across tool calls and prices from the catalog. There is no Gemini subscription login: Google's terms forbid using Gemini CLI or Antigravity sign-ins in other tools.
- **OpenRouter, Fireworks, MiniMax (and MiniMax CN) and Vercel AI Gateway.** Each model records whether it speaks Chat Completions or Anthropic Messages, and Tack picks the format per model. 23 providers, 886 models.
- `scripts/sync-pi-catalog.ts --only id,...` updates just those providers and keeps the rest of the catalog as it is.
- **Recovering chats and runs with extensions.** `tack recover` continues a chat in a terminal (it refuses
  without one) and never restores a `/sandbox off` from before the crash. A run with extensions recovers with
  the read-only copies from its run folder, checked against their recorded digests; an extension call with
  no saved result halts as unknown until `--resolve` settles it.

### Tested

- Gemini, OpenRouter (both formats), Fireworks and MiniMax routing against mock APIs: a full Gemini run with a tool call, the thought signature sent back and the cost taken from the catalog. Not yet run against the live services.
- A chat killed mid-turn in a real pseudo-terminal recovers with the tool result reused (the counter stays at 1); without a terminal, recovery refuses and changes nothing.
- Extensions: a saved result is reused; a call killed before its result was saved halts, even with `--on-unknown skip`, until `--resolve`; a changed run-folder copy halts.

## v0.5.0

Runs survive crashes: kill Tack at any point and `tack recover` continues the same run, or stops and says exactly why continuing would be unsafe. Also a network allow-list for the sandbox.

### Added

- **Crash recovery: `tack recover <run>`.** Tack journals each model call, tool call and compaction before acting and its result before anything depends on it, in `~/.config/tack/recovery/` (hidden from the model, extensions and MCP). Recovery replays the interrupted turn from its checkpoint, reuses saved answers and results, checks edits by file hash, and runs bash behind a start gate, so a command that never started runs and one that did halts with **outcome unknown** until you `--resolve` it. One process owns a run at a time (a kernel lock); tampered or missing recovery state halts. Permissions are never restored. SIGTERM and SIGHUP leave a run recoverable; Ctrl-C still seals it. `tack runs` shows recoverable runs; `tack recover <run> --discard` seals and deletes one; journals expire after 7 days. See `DURABILITY.md`.
- **`--on-unknown halt|skip|retry`** (default `halt`): what recovery does with a bash or MCP call whose outcome is unknown, chosen when the run starts and recorded in the log.
- `--allow-host HOST` (repeatable): network only to the hosts you list, such as a package registry. The sandbox reaches only a proxy Tack runs outside it, which allows listed hosts (`*.example.com` for subdomains, `host:port` for other ports), refuses names that resolve to local or cloud-metadata addresses, and logs every connection in the sealed log. Commands get the proxy through `HTTPS_PROXY` and `HTTP_PROXY`; anything that ignores them has no network. On Linux, a relay inside the sandbox (`tack net-bridge`) carries connections to the proxy.
- Inside the sandbox, package-manager caches go to the run's scratch folder, so npm, pip, Yarn, Bun, Go and uv work there instead of failing to write to the home folder.

### Tested

- A crash sweep (`bun scripts/durable-sweep.ts`) kills Tack at each of the 186 crash points of a 5-turn run plus 60 seeded kills during recovery: 246 scenarios with 0 duplicate effects, lost operations, repeated saved model calls, ordering or accounting errors; every completed run matches an uninterrupted one, including the final answer. CI runs a fixed-seed sample on macOS and Linux.

## v0.4.1

Security hardening: the model can no longer read credential files or credential variables from your environment, and provider keys can live in Tack's secret store instead of your shell.

### Security

- The model's commands can't read credential files in the home folder: `~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.kube`, `~/.docker`, `~/.netrc`, `~/.npmrc`, `~/.config/gh`, `~/.config/gcloud`, shell histories, browser profiles, the macOS keychains and similar. The file tools refuse them even under `--sandbox none`, and extensions and MCP servers can't read them either.
- The model's commands no longer get credential-looking environment variables (by name, such as `GITHUB_TOKEN`, `AWS_SECRET_ACCESS_KEY` or `SSH_AUTH_SOCK`, or by a known secret pattern in the value). The removed names are listed in `run_start`. `--keep-env NAME` passes one through.
- `SECURITY.md`: the security model, what's enforced and what isn't.

### Added

- Provider keys can be stored with `tack secret set NAME` instead of set in the shell. The environment still wins when both are set.

## v0.4.0

Tack grows from a minimal harness into a general coding agent: more providers, sessions, skills, extensions, MCP and a new terminal chat, all inside the same sandbox, sealed log and harness-managed context.

### Added

- **Providers.** A Chat Completions wire format and 17 providers with 198 models (Groq, DeepSeek, Together, Cerebras, Moonshot, Z.ai, Hugging Face, NVIDIA, Baseten and others), with context windows, prices and request quirks from [pi](https://github.com/earendil-works/pi)'s catalog. `--provider openai-compatible --base-url <url>` works with any other endpoint. `tack providers` lists them.
- **Sessions.** `tack --resume <run>` and `tack --branch <run> --at <block>` continue a past run in a new run. The parent's log is never changed; the child records the parent's hash, and `tack verify` checks the whole chain. A resumed run reuses the parent's prompt cache.
- **Skills.** `SKILL.md` folders from `~/.config/tack/skills` and the workspace's `.tack/skills`, listed one line each in the prompt and read on demand from read-only copies whose hashes go in the log. `--no-skills` turns them off.
- **Extensions.** Tools and `/commands` from `~/.config/tack/extensions`. Every call runs in its own sandbox, even under `--sandbox none`: the log and receipts are read-only or hidden, `~/.config/tack` is hidden, and the network is off unless the extension asks for it. `--no-extensions` turns them off.
- **MCP.** Servers configured with `tack mcp add`, each in its own sandbox, called with `tack mcp <server> <tool>` under an allow, ask or deny policy. Every call is logged.
- **Named secrets.** `tack secret set NAME` stores a secret that only the extensions and MCP servers naming it receive. It never reaches the model's commands and is scrubbed from the log.
- **Terminal chat** on [pi-tui](https://github.com/earendil-works/pi) (pinned, loaded only for the chat and the run browser): streaming Markdown replies, a multi-line editor, history and a run browser (`tack runs`; Enter resumes a run). Headless runs, `--json`, the GitHub Action and `tack verify` still need no packages.
- **Streaming on the Anthropic API**, with retries for a dropped or failed stream.
- `tack --version`.

### Security

- The model's commands receive no provider's key: alongside the Anthropic and OpenAI variables, every Chat Completions provider's key variable (such as `DEEPSEEK_API_KEY`, `GROQ_API_KEY` and `OPENAI_COMPATIBLE_API_KEY`) is removed from their environment.
- Text from the model and tools is sanitized before display: escape sequences, control characters and text-direction overrides are removed, so a reply can't write your clipboard, paint a fake prompt or hide a link target.
- Approvals take typed keys only. A paste, with or without bracketed paste, never approves.

### Changed

- `tack runs` opens the run browser in a terminal. `tack runs --plain` prints the table.
- Animation settings live in the config directory, so `TACK_CONFIG_DIR` applies to them.
- The system prompt no longer includes run-specific paths; they're in a note at the start of each run's context. The context eval protocol is now 6.

### Tests and CI

- The test suite runs in a temporary home and fails if anything in the real Tack config changes.
- CI cancels superseded runs and runs the macOS self-check only on `main` and tags.

## v0.3.0

One-line install with `bun add -g`, `AGENTS.md` and `CLAUDE.md` loading, `--json` output for scripts, a GitHub Action, and release binaries for macOS and Linux. Earlier work: the sandbox and sealed log, approvals for one command outside the sandbox, `/sandbox off`, log scrubbing, break-even context cuts, `--drop-thinking`, and the context evaluation with its findings in [FINDINGS.md](FINDINGS.md).
