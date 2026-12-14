# Sessions and recovery

[← Tack](../README.md)

## Resume or branch a run

From your home directory, `tack runs`, `tack --resume`, `tack --branch` and `tack recover` look in `~/.tack/scratch`. Use `-w` to select a different workspace. An interactive resume or branch uses the previous run’s last provider and model when you supply no overrides.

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
- A resumed run can reuse the parent’s prompt cache because the system prompt stays the same.

## Recover a run after a crash

After a crash, shutdown or closed terminal, use `tack recover` to list interrupted runs. Continue the latest one with `tack recover last`.

```sh
tack recover            # list runs that can be recovered or are waiting on you
tack recover last
```

- Before each model call and tool call, Tack writes what it's about to do to a recovery journal, and the result before anything depends on it. Recovery restores the transcript as the interrupted request saw it, reuses saved model answers and tool results, and continues.
- **Recovery stops on uncertain commands by default.** Reads and searches run again. Tack checks edits against file hashes. A command can run automatically only if the journal proves it was never released. Once released, a command without a saved result has **outcome unknown**, even if power failed before the command began. Inspect the effects before choosing `--resolve t3.c0=skip` to continue or `--resolve t3.c0=rerun` to accept a possible duplicate.
- `--on-unknown halt|skip|retry` at the start of a run sets that answer for bash and MCP calls in advance (default `halt`). It's recorded in the log and can't be changed by `tack recover`.
- To restore previous permissions, flags such as `--network`, `--allow-host`, `--allow-read`, `--keep-env`, `--approve-unsandboxed` and `--sandbox` must be passed to `tack recover` again, and approvals are asked again. A run started with `--sandbox none` needs `--recover-unsandboxed`.
- Recovery uses the original workspace, even when you run `tack recover last -w /path/to/project` from elsewhere. A moved or copied run cannot be recovered in a different workspace.
- Only one process can own a run. Any surviving command or background child blocks replay, even if its parent shell already returned. `--kill-orphans` stops the group and checks that it exited. An unfinished call still has an unknown outcome.
- Ctrl-C ends a run and seals it. SIGTERM and SIGHUP (shutdown, closed terminal) leave it recoverable.
- The journal holds raw model answers and tool output, so it lives in `~/.config/tack/recovery/`, hidden from the model, extensions and MCP servers. It's deleted when the run seals, by `tack recover <run> --discard`, or after 7 days untouched.
- A chat recovers in a terminal and carries on where it stopped. A run with extensions recovers using the copies it started with. An extension call that may have taken effect halts until you `--resolve` it. See the [recovery guarantees and crash tests](../DURABILITY.md).

## Inspect a run

Tack writes each run to `.harness/runs/<id>/` inside the workspace.

| File | Contents |
| --- | --- |
| `transcript.md` | The pinned task, conversation, tool results, and per-turn usage. Only Tack writes it. |
| `log/execution.log.jsonl` | The execution record, including model turns, tool calls, captured output, and final status. |

The model views a local image by writing a reference such as `<image path="screenshot.png" />` in its reply. Tack shows the image in the next turn. Tack loads it under the read tool's rules (Tack's private state is refused, and with the sandbox on the read goes through it) and only if the file really is a PNG, JPEG, WebP or GIF. If the model shortens a tool result in the transcript, you can still inspect the captured output in the log. To verify the log against the completion receipt on this host, substitute the run ID in this command.

```sh
tack verify ".harness/runs/<id>/log/execution.log.jsonl"
```

Before an entry is hashed, Tack replaces known secret formats (API keys, tokens, private keys, seed phrases) with a `[REDACTED:kind]` marker. The entry records the kind and a short fingerprint, never the secret. A secret that a command prints still reaches the model during that run. Scrubbing keeps it out of the stored log. Earlier runs under `.harness/runs` are read-only to the model, so it can search them but not rewrite them. [Patterns](../src/redact.ts)

Tack writes a receipt in its private config directory (`~/.config/tack`, or `$TACK_CONFIG_DIR`) when the run finishes, and records a `workspace_changes` diff manifest in `run_end`. To sign portable Ed25519 run attestations verifiable without local receipts, create a key pair with `tack keygen`, pass `--sign` (or `--signing-key <path>`) on a run to write `attestation.json`, and verify offline with `tack verify --pubkey ~/.config/tack/signing.pub ".harness/runs/<id>/log/execution.log.jsonl"`. For a copied, older, or unfinished log without an attestation, `verify --chain-only` checks internal consistency. Anyone who controls both the log and the host receipt store controls that local check.

## Budget-sliced read-only subruns

Pass `--subruns` to give the model a `subrun` tool for noisy file or log exploration without invalidating the parent's prompt cache. Each subrun is strictly read-only (`read`, `search`, and `cut` only; no edits, shell, MCP, extensions, or network), bounded to at most 8 turns by default (max 20) and `$0.25`, links its `execution.log.jsonl` back to the parent via `parent_subrun`, and returns only its final answer.

## Trim working context

Tack evaluates each requested context cut against the cost of rebuilding the cached prompt. The model can request a cut, and Tack decides when to apply it.

From the model’s shell, `"$TACK_BIN" cut --list` lists completed tool blocks with their size, log sequence, and estimated tokens after each block. The estimate uses four UTF-8 bytes per token of transcript text. Provider formatting, images and reasoning can change the actual cache cost. You can batch changes by passing several short IDs together.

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

`--cut-nudge` reminds the model once context reaches 40,000 tokens, listing the three largest blocks it has already seen and the exact command to cut them. It repeats after each further 30,000 tokens, at most three times. With `--compact-at <tokens>`, Tack has the model summarize older turns and keeps the most recent quarter of that size (at most 20,000 tokens) as it was.

### When cuts apply

During a run, `tack cut` and the `cut` tool queue requests. Before each model call, Tack compares the savings from removing tokens with the cost of rebuilding the cached suffix. It applies a cut when this condition holds.

```text
removed tokens × turns left × read price > tokens after the cut × (write price − read price)
```

[Model pricing](../src/pricing.ts) defines the read and write rates. Tack estimates the turns left using the smaller of the turns already taken and the median remaining turns at the same point in earlier runs in this workspace. Set `--cut-turns-left` to supply your own estimate.

Cuts near the end of the transcript tend to apply right away. Older blocks can wait until the next task or cache expiry. Nudges list only cuts that would apply now.

- `--cut-timing immediate` applies every cut at once. Use `deferred` to wait.
- `--cache-ttl` accepts `5m` or `1h` for `claude-api` and `30m` or `12h` for `openai-api`.

Tack reads these settings once at startup.

The model cannot write the transcript itself, so it cannot skip this rule. File tools refuse the run directory except its scratch folder (`tmp/`) and `requests/`, where cut requests wait. With the sandbox on, the shell gets the same limits from `sandbox-exec` or `bwrap`, and the sealed log stays read-only. With `--sandbox none` the shell has no such limits.

`--drop-thinking` (off by default) stops replaying earlier turns' reasoning when a new chat message starts a turn, if that pays for itself by the same rule (or the cache has expired). The reasoning of the current task is always kept, and dropped reasoning never comes back, so the cached prefix stays stable. A single unattended task has no new user turns, so the flag changes nothing there.

A deep cut invalidates the cached prefix from that block onward. At $2.50 per million cache-write tokens, rebuilding a 100k-token suffix costs about $0.25. Removing 5k cached tokens at $0.10 per million saves about $0.0005 per later turn. See [the context experiments](../FINDINGS.md) for more detail.
