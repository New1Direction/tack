# Automation

[← Tack](../README.md)

## Run a single task

For a single task, pass the prompt as an argument. Use `-w` to target a workspace explicitly.

```sh
tack --provider chatgpt-sub -w ./my-project "Fix the failing tests and verify the change."
```

Choose the provider explicitly for unattended tasks. Without `--provider`, Tack uses `claude-api` even if you selected another provider in chat.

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

`--json` prints exactly one line on stdout when the run ends. It includes `reason`, `exit_code`, `result` (the final answer), `turns`, `cost_usd`, `workspace_diff_sha256`, `log_intact`, and the transcript and log paths (plus `attestation` when `--sign` or `--signing-key` is used). Everything else goes to stderr. Exit code `0` indicates completion, `1` failure, `2` a run limit and `130` an interruption. A provider’s explicit refusal ends an unattended run with `reason` set to `refusal` and exit code 1. Tack keeps the explanation in `result` and discards any proposed tool calls from that reply.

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

With `upload-log: "true"` the action uploads `.harness/runs` (transcript and sealed log) as an artifact, even when the run fails, so a reviewer can download it and run `tack verify --chain-only` on the log to confirm what the agent ran. Log uploads are off by default because **on a public repository, any GitHub user can download workflow artifacts**, and the log holds every command and its output. Known secret patterns are scrubbed, but that is not a guarantee that nothing private is in it. The action prints a warning when it uploads from a public repository.
