# Security model

Tack's claim is that the model **can't escape** its sandbox, **can't lie** about what it did, and **can forget** without losing anything. This page says what each claim rests on, what enforces it, and where it stops. The threat it is built for is a model that makes mistakes or follows a hostile instruction it read in a file, a web page or a tool result. It is not built to protect you from yourself, or from other software running as you.

## What is enforced

**Commands run in an OS sandbox, on by default.** Every `bash` command the model runs goes through `sandbox-exec` on macOS or bubblewrap on Linux.
- It can write only to the workspace and the run's scratch folder. Writes to any `.git` folder, earlier runs, the current run's log and transcript, and Tack's config are refused.
- Network is off unless you start Tack with `--network`.
- Tack's config folder (`~/.config/tack`: keys, receipts, secrets) can't be read at all.
- If the sandbox can't start (for example, bubblewrap is missing on Linux), Tack refuses to run rather than running without it.
- Enforced by: the operating system, set up by Tack before the model's first command.

**Only you can loosen it.**
- The model can ask to run one command outside the sandbox, with a reason. You approve by typing `yes` and Enter as separate keystrokes; a paste never approves, and anything else denies. Unattended runs deny unless started with `--approve-unsandboxed`.
- `/sandbox off` in chat is read by Tack from your keyboard and never sent to the model, so the model can't send it.
- The model can't change Tack's settings: they come from the command line and Tack's config folder, which the sandbox can't write.
- Every request, decision and change is logged before anything runs.

**The model's commands don't get provider keys.** Tack removes from their environment every variable it reads a provider key from (Anthropic, OpenAI and each Chat Completions provider), and every secret named by an extension or MCP server.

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

**Text can't drive your terminal.** Escape sequences, control characters and text-direction overrides are removed from everything the model and tools write before it's shown. A reply can't write your clipboard, paint a fake approval prompt or hide a link's target.

## What is not enforced

- **Reading.** The sandbox restricts writes, not reads: apart from Tack's config, the model can read any file you can, such as `~/.ssh` or `~/.aws`. What it reads goes into its context, and so to the model provider. Run Tack as a user, or in a container, without access to files it shouldn't see.
- **Other environment variables.** Only provider keys and named secrets are removed. Anything else in your environment, such as `GITHUB_TOKEN` or `AWS_SECRET_ACCESS_KEY`, reaches the model's commands. Start Tack from a clean environment for untrusted work.
- **The provider.** Everything in the context is sent to the model provider you chose.
- **Network, once allowed.** With `--network`, a command can send anything it can read anywhere. Tack has no per-host allow-list yet.
- **`--sandbox none`.** Model commands then run as you, with your full access. File tools still refuse the transcript and log, and extensions and MCP servers stay sandboxed, but a shell command can do anything you can.
- **What you run later.** The model can change any file in the workspace, including build scripts and tests you'll run yourself outside the sandbox. Review changes before running them.
- **Receipts are digests, not signatures.** `tack verify` proves the model didn't change the log after the fact. It doesn't prove anything against you or other software running as you, which could rewrite both the log and its receipt, and it isn't proof to a third party.
- **The model's judgment.** Approvals show the command and the model's reason; they don't check that the reason is true.

## Reporting a vulnerability

Please report security problems privately through GitHub's [private vulnerability reporting](https://github.com/New1Direction/tack/security/advisories/new) rather than in a public issue.
