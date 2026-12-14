# Security model

Tack's claim is that the model **can't escape** its sandbox, **can't lie** about what it did, and **can forget** without losing anything. This page says what each claim rests on, what enforces it, and where it stops. The threat it is built for is a model that makes mistakes or follows a hostile instruction it read in a file, a web page or a tool result. It is not built to protect you from yourself, or from other software running as you.

## What is enforced

**Commands run in an OS sandbox, on by default.** Every `bash` command the model runs goes through `sandbox-exec` on macOS or bubblewrap on Linux.
- **Reads are opt-in outside the project, and workspace secrets can be masked.** The default `workspace` sandbox (also `--sandbox log`) can read the workspace, a small set of system and runtime paths, and directories the person names with `--allow-read DIR`. Use `--deny-read PATH` or `--hide-dotenv` to mask in-workspace `.env*`, `.pem`, `.key`, and private key files from both file tools and sandboxed commands (even under `--sandbox none` for file tools). Other projects, personal documents, temporary files outside the project, and Claude Code and Codex histories are not ambient inputs. Network access does not grant filesystem access.
- It can write only to the workspace and the run's scratch and request folders. Writes to any `.git` folder, earlier runs, the current run's log and transcript, and Tack's config are refused.
- Network is off unless you start Tack with `--network` (everything) or `--allow-host` (only the hosts you list). With `--allow-host`, the sandbox can reach nothing but a proxy Tack runs outside it. The proxy lets a connection through only to a listed host, refuses a listed name that resolves to a local or cloud-metadata address, and logs every attempt, allowed or refused, in the sealed log.
- Tack's config folder (`~/.config/tack`: keys, receipts, secrets) can't be read at all.
- Credential files in your home folder can't be read either: `~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.kube`, `~/.docker`, `~/.netrc`, `~/.npmrc`, `~/.config/gh`, `~/.config/gcloud`, shell histories, browser profiles, the macOS keychains and similar.
- The protected paths include `~/.claude`, `~/.claude.json`, `~/.codex` and any `CLAUDE_CONFIG_DIR` and `CODEX_HOME` set when Tack starts. Protected paths take precedence over grants. See [paths.ts](src/paths.ts) for the list.
- Before starting a sandboxed run, Tack verifies scratch reads and writes, denied writes to its log and run directory, and a denied read of a fresh file outside the policy. If the backend is missing, the probe cannot run, or any check fails, Tack refuses to proceed. It does not retry failed launches without the sandbox.
- Enforced by: the operating system, set up by Tack before the model's first command.

### Read boundary

[read-policy.ts](src/read-policy.ts) defines the paths used by both [OS backends](src/sandbox.ts) and Tack's own path checks. `read`, `search`, `edit` and image loading check resolved paths, then run under the OS policy. A symlink to a file outside the permitted trees doesn't make that file readable. The shell, extensions, MCP servers and acceptance check get the same read grants. The checker always sees the project read-only and uses its own writable scratch directory.

- **macOS:** the Seatbelt profile denies file reads and execution by default, then allows named trees and exact files. It grants metadata access to ancestors for traversal and access to the root directory itself for the dynamic loader, not recursive access to `/` or `/System`. The OS shared library cache, standard binaries and libraries remain available.
- **Linux:** `/usr/bin/bwrap` starts with an empty root, a private process namespace and fresh `/proc` and `/dev`. Tack mounts the workspace with the existing write restrictions, binds only listed runtime resources and grants read-only, and remounts the root read-only. It does not mount the host root, home or temporary tree. With `--allow-host`, the relay gets the proxy socket, not its parent directory.
- **Runtime:** the list includes core commands, libraries, selected loader, locale, DNS and TLS resources, and the exact Tack/Bun executable. Running from source additionally exposes Tack's `src/` tree, not the enclosing checkout. Being on `PATH` does not grant file access.

`--allow-read DIR` is repeatable. Use an existing directory outside the workspace, absolute or relative to `--workspace`. Tack resolves it at startup and records the canonical path in `run_start.sandbox.allowed_read`. It rejects a home or its ancestors, overlaps with protected state or the writable workspace, and system pseudo-filesystems. The grant includes **all** contents of that tree, including future files, for all sandboxed tools. It cannot enable writes or networking. Grant only the smallest necessary tree, e.g. an external dependency or an MCP server's install directory. Recovery requires fresh grants and logs them. Dropping a grant doesn't erase content already in a transcript, log or saved result.

**Only you can loosen it.**
- The model can ask to run one command outside the sandbox, with a reason. You approve by typing `yes` and Enter as separate keystrokes; a paste never approves, and anything else denies. Unattended runs deny unless started with `--approve-unsandboxed`.
- `/sandbox off` in chat is read by Tack from your keyboard and never sent to the model, so the model can't send it.
- The model can't change Tack's settings: they come from the command line and Tack's config folder, which the sandbox can't write.
- Every request, decision and change is logged before anything runs.

**The model's commands don't get credentials from your environment.** Tack removes every variable it reads a provider key from, every secret named by an extension or MCP server, and any variable whose name looks like a credential (`GITHUB_TOKEN`, `AWS_SECRET_ACCESS_KEY`, `DB_PASSWORD`, `SSH_AUTH_SOCK`...) or whose value contains a known secret pattern (a key, a token, a password in a URL). The names removed, never the values, are listed in the log's `run_start`. `--keep-env NAME` passes one through when a task needs it, except a provider key. Provider keys can also live in Tack's secret store (`tack secret set DEEPSEEK_API_KEY`) instead of your shell.

**The log is sealed and verifiable.** Every model turn, tool call and full result goes into `execution.log.jsonl`, each entry hash-chained to the one before.
- Known secret patterns (API keys, tokens, private keys, passwords in URLs, wallet seed phrases and others) and the values of your named secrets are replaced with their kind and a fingerprint before an entry is written.
- When the run ends, Tack writes a SHA-256 digest of the whole log as a receipt in `~/.config/tack/receipts`, which the sandbox can't reach, and seals a workspace diff manifest (`workspace_changes`) in `run_end`.
- `tack verify` checks the chain and the receipt. For a resumed or branched run, it checks every parent too. With `tack keygen` and `--sign` (or `--signing-key`), Tack writes an Ed25519 signature over the log root, check outcome, and workspace diff manifest into `attestation.json`, verifiable offline with `tack verify --pubkey`.
- Enforced by: the sandbox (the model can't write the log or the receipts) and the hashes.

**Only Tack edits the context.** The model asks for a cut with `tack cut`; Tack applies it, and only when it pays for itself under the cache prices. The transcript is read-only to the model, so a cut can't skip that check. The full text stays in the log, so a cut loses nothing.

- **Local extensions and local MCP servers are sandboxed too,** even under `--sandbox none`. Each runs in its own sandbox with the same protections: the log and receipts are read-only or hidden, Tack's config is hidden, network is off unless configured (`"network": true` or `allowed_hosts` / `--allow-host` through `NetProxy`), each gets only named secrets, and extensions load only from `~/.config/tack/extensions`. Remote `--url` MCP servers use HTTP outside the model's sandbox with per-tool policies (`--allow-tool`, `--ask-tool`, `--deny-tool`) and log redaction.

**With the OS sandbox explicitly off, the workspace read boundary is off too.** Direct file-tool path checks still refuse private Tack state and known credential locations, and refuse writes to the transcript and log. These checks alone do not confine shell commands or recursive tools.

**Text can't drive your terminal.** Escape sequences, control characters and text-direction overrides are removed from everything the model and tools write before it's shown. A reply can't write your clipboard, paint a fake approval prompt or hide a link's target.

## What is not enforced

- **Secrets inside permitted trees.** This is a path policy, not content classification. A project `.env`, a copy or hard link already in a readable tree, a mounted directory inside it, or a secret in an unrecognized location inside a grant can be read. Choose the workspace and grants accordingly. Runtime files and their installation paths must be trustworthy; the sandbox is not a defense against another host process replacing them. Names or metadata for path traversal may be visible. For stronger separation, use a dedicated user or VM.
- **Credentials with ordinary names.** The environment filter goes by name and known value patterns, so a secret in a variable like `MY_APP_CONFIG` with an unrecognized format still gets through. Start Tack from a clean environment for untrusted work.
- **The provider.** Everything in the context is sent to the model provider you chose.
- **The Claude Code CLI itself** (`--provider claude-sub`). It runs as you, outside the sandbox, because it needs your Claude sign-in and the network. Tack strips API-key and third-party provider variables (`ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_BASE_URL`, Bedrock/Vertex/Foundry), disables all built-in tools, setting sources, hooks, slash commands, skills, auto-memory and auto-compaction, runs it from a private empty folder so workspace `CLAUDE.md` and `.claude` settings don't apply, and allows only Tack's in-band MCP server (`mcp__tack__*`). That relies on the CLI honouring those flags and environment variables, checked against version 2.1.346; a CLI that ignored them could act outside Tack's sandbox and log.
- **The Gemini CLI itself** (`--provider gemini-sub`). It runs as you, outside the sandbox, because it needs your Google sign-in and the network. Tack switches off all of its own tools, hooks, extensions, skills and tool discovery through system settings that override yours, runs it from a private empty folder so a workspace's `.gemini` settings don't apply, and allows it only Tack's MCP server, behind a token. That relies on the CLI honouring those settings, checked against version 0.73.0; a CLI that ignored them could act outside Tack's sandbox and log.
- **Network, once allowed.** With `--network`, a command can send anything it can read anywhere. With `--allow-host`, it can still send data to the hosts you list: allow only hosts you trust with what the model can read, and prefer a package registry over a site that accepts uploads.
- **`--sandbox none`.** Model commands then run as you, with your full access, including credential files. File tools still refuse them, the transcript and the log, the environment filter still applies, and extensions and MCP servers stay sandboxed, but a shell command can read and do anything you can.
- **What you run later.** The model can change any file in the workspace, including build scripts and tests you'll run yourself outside the sandbox. Review changes before running them.
- **Receipts are digests, not signatures.** `tack verify` proves the model didn't change the log after the fact. It doesn't prove anything against you or other software running as you, which could rewrite both the log and its receipt, and it isn't proof to a third party.
- **The model's judgment.** Approvals show the command and the model's reason; they don't check that the reason is true.

## Reporting a vulnerability

Please report security problems privately through GitHub's [private vulnerability reporting](https://github.com/New1Direction/tack/security/advisories/new) rather than in a public issue.
