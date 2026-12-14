# Roadmap

Tack is a general coding agent, like pi, with three things built in that pi leaves to you:

- **A real sandbox.** Every command and file tool runs under `sandbox-exec` (macOS) or bubblewrap (Linux), on by default. Only the person can turn it off or approve a single command outside it.
- **A sealed log.** Every model turn and tool call goes into a hash-chained log with a completion receipt. The model can read it but never change it.
- **Harness-managed context.** The model asks for cuts, and the harness applies one only when it pays for itself against cache prices. Only the harness writes the transcript.

Each step below keeps those three intact. A feature that would weaken one of them is out of scope, however useful it is.

Steps are in order. Each ships as its own pull request with tests, and is done when its "Done when" line holds.

## 1. Providers

**Status:** done. Chat Completions, 23 catalog providers (886 models) including the Anthropic-format third parties (OpenRouter, Fireworks, MiniMax, Vercel AI Gateway), and a native Gemini provider with an API key. A Gemini subscription login is deliberately left out: Google's terms forbid third-party tools using Gemini CLI or Antigravity sign-ins.

**Today:** Anthropic Messages, OpenAI Responses and the ChatGPT subscription, in about 1,000 lines with no runtime dependencies.

**What pi has:** `@earendil-works/pi-ai` (MIT, Copyright (c) 2026 Earendil Inc.) covers 44 provider catalogs over about 12 wire formats. Measured on version 1.9.0:

| Option | Install size | Packages | What it brings |
| --- | --- | --- | --- |
| Depend on `pi-ai` | 109 MB | 85 | The OpenAI (35 MB), Anthropic (14 MB), Google (13 MB) and AWS (15 MB) SDKs, plus pi's own telemetry contracts |
| Depend on `pi-tui` | 3.5 MB | 4 | 16,600 lines of terminal UI; its only dependencies are `marked` and `get-east-asian-width` |
| Copy parts with credit | 0 | 0 | Only what Tack uses, kept under Tack's tests |

**Decision: copy, don't depend on `pi-ai`.**

- Pi's providers are mostly the same few wire formats at different addresses. Of its 44 catalogs, about 22 speak OpenAI Chat Completions (Groq, DeepSeek, Cerebras, Together, Moonshot, Qwen, Z.ai, Xiaomi, Hugging Face, NVIDIA and others), 8 speak Anthropic Messages (OpenRouter, Fireworks, MiniMax, Vercel AI Gateway, OpenCode, GitHub Copilot) and 2 speak OpenAI Responses (xAI, Meta).
- Tack already has Anthropic Messages and OpenAI Responses. So the work is one new wire format, Chat Completions, written against `fetch`, plus a catalog that maps each provider to a wire format, base URL and key variable. `--provider openai-compatible --base-url …` covers any endpoint not in the catalog.
- Add a native Google Gemini provider, since it has its own wire format. Bedrock and Azure wait until someone asks for them.
- Copy pi's model catalog data (IDs, context windows, prices) and its compatibility quirks, with the MIT notice and a link in `THIRD_PARTY.md` and in each copied file's header.
- A dependency on `pi-ai` would add 85 packages of supply-chain surface to a tool whose pitch is security, and would turn the compiled binary from about 90 MB into far more. Copying keeps Tack at zero runtime dependencies.

**Cost of copying:** about 1,500 lines to own, and pi's catalog to re-sync by hand. A script that diffs pi's `*.models.js` against Tack's catalog keeps that to minutes per release.

**`pi-tui`:** decide in step 6 below, not now. It is small enough to depend on, and it is the one place a dependency might beat writing our own.

**Done when:** `tack --provider openai-compatible --base-url … --model …` and `--provider gemini` pass the same mock-API end-to-end tests as the existing providers, prices come from the copied catalog, and `bun.lock` still has no runtime packages.

## 2. Sessions: resume and branch

**Status:** done. See "Resume or branch a run" in the README.

**Today:** each run has its own folder with a transcript and a sealed log. A finished run can't be continued.

- `tack --resume <run>` starts a **new** run whose transcript begins as a copy of the old one. The old run's log stays sealed and untouched.
- `tack --branch <run> --at <block>` does the same, but copies the transcript only up to a block ID, such as `c12`.
- The new run's `run_start` records the parent run ID, the parent log's final hash and the branch point, so `tack verify` can walk the chain back across runs.
- `tack runs` lists runs in the workspace with their parent, task, outcome and cost.

**Done when:** resume and branch work for all providers, a tampered parent log is detected through the child, and the prompt cache hits on the copied prefix in a live check.

## 3. Skills

**Status:** done. See "Skills" in the README.

- A skill is a folder with a `SKILL.md` whose front matter has a `name` and a one-line `description`, the same format pi and Claude Code use.
- Skills are read from `~/.config/tack/skills` and from the workspace's `.tack/skills`.
- The system prompt lists only each skill's name and description. The model loads the body with `read` when it needs it.
- The config directory is hidden from the sandbox, so Tack copies personal skills into the run folder at start and records each skill's path and hash in `run_start`. The copies are **read-only** to the model, like the transcript, so a skill can't be edited mid-run.
- Workspace skills are treated like `AGENTS.md`: instructions, never code that runs on its own, and no symlinks out of the workspace.

**Done when:** a skill's body is never in the prompt until the model reads it, the index costs under 50 tokens per skill, the hash test shows which skills a run had, and a test shows the model can't write the copied skills from bash or the file tools.

## 4. Extensions

**Status:** done. Stateless one-process-per-call extensions and opt-in `"persistent": true` long-running sandboxed workers are both supported. See "Extensions" in the README.

- Loaded **only** from `~/.config/tack/extensions`, never from the workspace. The model can't write there, because the config directory is hidden from the sandbox.
- An extension can add **tools** (the model calls them) and **commands** (the person types `/name` in chat).
- An extension runs as a **separate process** speaking JSON over stdin and stdout, not as code inside Tack, and that process runs **in its own sandbox**. A separate process alone is not enough: outside a sandbox it runs as you, so it could `chmod` and rewrite the log and the receipts in `~/.config/tack/receipts`.
- **The extension sandbox profile** (`sandbox-exec` or bubblewrap, the same as for commands):
  - every run's log and the receipts: read-only or hidden;
  - `~/.config/tack`: hidden, except the extension's own folder, read-only;
  - the workspace: the same access the model's commands have;
  - network: off unless that extension is allowed it in its config.
- Its tools' work happens inside that sandbox too.
- The extension protocol has no way to change the sandbox, write the log, write the transcript or see the API key. That holds because there is nothing in the protocol to call, not because extensions promise to behave.
- Each extension's name, version and hash goes into `run_start`, and every call and result goes into the log like any other tool call.

**Why not in-process modules, like pi?** Code inside Tack's process can do anything Tack can, including rewrite the log before it is sealed. A process boundary is the only way to make "extensions can never replace the sandbox, the log or the transcript rules" true rather than a convention.

**Done when:** a test extension adds a tool and a command, and tests show an extension that tries to write the log, change the receipts or read `~/.config/tack` fails, in both sandbox modes, and can't reach the network unless it's allowed.

## 5. MCP, dogu-style

**Status:** done. Local stdio servers (with optional `--allow-host` proxy isolation and `--allow-tool`/`--ask-tool`/`--deny-tool` per-tool policies, verified live against `@modelcontextprotocol/server-everything` via `scripts/live-mcp-check.ts`) and remote Streamable HTTP servers (`--url`, `--header`, secret injection) are supported. Extensions support `"persistent": true` and `"allowed_hosts"` via `NetProxy`, using the same named-secrets mechanism.

- `tack mcp add <name> -- <command>` registers an MCP server in the config directory.
- Each MCP tool appears to the model as a **command** inside the sandbox, `tack mcp <server> <tool> --json '<args>'`, listed in a short index like skills, rather than as dozens of tool schemas in every request.
- **Every MCP server runs in its own sandbox,** with the same profile as an extension: logs and receipts read-only or hidden, `~/.config/tack` hidden, and network only if that server is allowed it. No server ever runs unsandboxed as you.
- Tack starts and talks to the servers. The command inside the model's sandbox sends its request through the run's `requests/` folder; Tack forwards it to the server, logs the request and the result, and returns it. Each server is marked `allow`, `ask` or `deny`, and `ask` uses the same approval flow as running a command outside the sandbox.
- **Credentials:** a server's credentials go only to that server, through its environment. They never reach the model's sandbox, other servers or extensions.

**Done when:** a mock MCP server's tools work, every call is in the sealed log, a denied server's tools fail without reaching it, and tests show a server that tries to write the log or read `~/.config/tack` fails, and that one server can't see another's credentials.

## 6. Terminal interface

**Status:** done, on pi-tui 1.9.1 (pinned). Chosen after building the three screens with it: it adds a multi-line editor, Markdown and overlays for 0.4 MB of binary, and keeps headless runs dependency-free because it loads only for the chat and the run browser. Model and tool text is sanitized before display; approvals take typed keys only.

After steps 1 to 5, decide between growing Tack's own chat view and depending on `pi-tui` (4 packages, 3.5 MB). Pick by building the same three screens with each: chat with streaming, a run browser for sessions, and the approval prompt.

## Not planned

- Any setting the model can change about its own sandbox, log or context rules.
- Loading code from the workspace (extensions, hooks or plugins in the repository).
- Telemetry.
