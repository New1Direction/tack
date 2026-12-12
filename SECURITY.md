# Security model

Tack's claim is that the model **can't escape** its sandbox, **can't lie** about what it did, and **can forget** without losing anything. This page says what each claim rests on, what enforces it, and where it stops. The threat it is built for is a model that makes mistakes or follows a hostile instruction it read in a file, a web page or a tool result. It is not built to protect you from yourself, or from other software running as you.

## What is enforced

**Commands run in an OS sandbox, on by default.** Every `bash` command the model runs goes through `sandbox-exec` on macOS or bubblewrap on Linux.
- It can write only to the workspace and the run's scratch folder. Writes to any `.git` folder, earlier runs, the current run's log and transcript, and Tack's config are refused.
- Network is off unless you start Tack with `--network` (everything) or `--allow-host` (only the hosts you list). With `--allow-host`, the sandbox can reach nothing but a proxy Tack runs outside it. The proxy lets a connection through only to a listed host, refuses a listed name that resolves to a local or cloud-metadata address, and logs every attempt, allowed or refused, in the sealed log.
- Tack's config folder (`~/.config/tack`: keys, receipts, secrets) can't be read at all.
- Credential files in your home folder can't be read either: `~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.kube`, `~/.docker`, `~/.netrc`, `~/.npmrc`, `~/.config/gh`, `~/.config/gcloud`, shell histories, browser profiles, the macOS keychains and similar.
- If the sandbox can't start (for example, bubblewrap is missing on Linux), Tack refuses to run rather than running without it.
- Enforced by: the operating system, set up by Tack before the model's first command.

**Only you can loosen it.**
- The model can ask to run one command outside the sandbox, with a reason. You approve by typing `yes` and Enter as separate keystrokes; a paste never approves, and anything else denies. Unattended runs deny unless started with `--approve-unsandboxed`.
- `/sandbox off` in chat is read by Tack from your keyboard and never sent to the model, so the model can't send it.
- The model can't change Tack's settings: they come from the command line and Tack's config folder, which the sandbox can't write.
- Every request, decision and change is logged before anything runs.

**The model's commands don't get credentials from your environment.** Tack removes every variable it reads a provider key from, every secret named by an extension or MCP server, and any variable whose name looks like a credential (`GITHUB_TOKEN`, `AWS_SECRET_ACCESS_KEY`, `DB_PASSWORD`, `SSH_AUTH_SOCK`...) or whose value contains a known secret pattern (a key, a token, a password in a URL). The names removed, never the values, are listed in the log's `run_start`. `--keep-env NAME` passes one through when a task needs it, except a provider key. Provider keys can also live in Tack's secret store (`tack secret set DEEPSEEK_API_KEY`) instead of your shell.

**The log is sealed and verifiable.** Every model turn, tool call and full result goes into `execution.log.jsonl`, each entry hash-chained to the one before.
- Known secret patterns (API keys, tokens, private keys, passwords in URLs, wallet seed phrases and others) and the values of your named secrets are replaced with their kind and a fingerprint before an entry is written.
- When the run ends, Tack writes a SHA-256 digest of the whole log as a receipt in `~/.config/tack/receipts`, which the sandbox can't reach.
- `tack verify` checks the chain and the receipt. For a resumed or branched run, it checks every parent too.
- Enforced by: the sandbox (the model can't write the log or the receipts) and the hashes.

**Only Tack edits the context.** The model asks for a cut with `tack cut`; Tack applies it, and only when it pays for itself under the cache prices. The transcript is read-only to the model, so a cut can't skip that check. The full text stays in the log, so a cut loses nothing.

**Extensions and MCP servers are sandboxed too,** even under `--sandbox none`.
- Each runs in its own sandbox, with the same protections: the log and receipts are read-only or hidden, Tack's config is hidden, and network is off unless that extension or server is allowed it.
- Each gets a clean environment with only the secrets it names.
- Extensions load only from `~/.config/tack/extensions`, never from the workspace.

**The file tools follow the same rules,** even under `--sandbox none`: `read` and `edit` refuse Tack's config, credential files, the log and the transcript.

**Text can't drive your terminal.** Escape sequences, control characters and text-direction overrides are removed from everything the model and tools write before it's shown. A reply can't write your clipboard, paint a fake approval prompt or hide a link's target.

## What is not enforced

- **Reading everything else.** Hiding works from a list of known credential locations. Any other file you can read, such as documents or other projects, the model can read too, and what it reads goes to the model provider. A credential kept somewhere unusual isn't hidden. For untrusted work, run Tack as a user, or in a container, without access to files it shouldn't see.
- **Credentials with ordinary names.** The environment filter goes by name and known value patterns, so a secret in a variable like `MY_APP_CONFIG` with an unrecognized format still gets through. Start Tack from a clean environment for untrusted work.
- **The provider.** Everything in the context is sent to the model provider you chose.
- **The Gemini CLI itself** (`--provider gemini-sub`). It runs as you, outside the sandbox, because it needs your Google sign-in and the network. Tack switches off all of its own tools, hooks, extensions, skills and tool discovery through system settings that override yours, runs it from a private empty folder so a workspace's `.gemini` settings don't apply, and allows it only Tack's MCP server, behind a token. That relies on the CLI honouring those settings, checked against version 0.73.0; a CLI that ignored them could act outside Tack's sandbox and log.
- **Network, once allowed.** With `--network`, a command can send anything it can read anywhere. With `--allow-host`, it can still send data to the hosts you list: allow only hosts you trust with what the model can read, and prefer a package registry over a site that accepts uploads.
- **`--sandbox none`.** Model commands then run as you, with your full access, including credential files. File tools still refuse them, the transcript and the log, the environment filter still applies, and extensions and MCP servers stay sandboxed, but a shell command can read and do anything you can.
- **What you run later.** The model can change any file in the workspace, including build scripts and tests you'll run yourself outside the sandbox. Review changes before running them.
- **Receipts are digests, not signatures.** `tack verify` proves the model didn't change the log after the fact. It doesn't prove anything against you or other software running as you, which could rewrite both the log and its receipt, and it isn't proof to a third party.
- **The model's judgment.** Approvals show the command and the model's reason; they don't check that the reason is true.

## Reporting a vulnerability

Please report security problems privately through GitHub's [private vulnerability reporting](https://github.com/New1Direction/tack/security/advisories/new) rather than in a public issue.
