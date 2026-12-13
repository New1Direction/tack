# Tack bug benchmark

Does requiring a passing check change how often a model fixes a bug, and what does each successful fix cost?

## Offline validation

Run in a trusted full clone with Bun. The default command lists cases. Neither command uses an API.

```sh
bun eval/bugs/run.ts --list
bun eval/bugs/run.ts --self-check
```

The 20 cases cover specific regressions and missing behaviors in Tack. They include related cases, so treat the results as a pilot. The first ten use historical fixes. The final ten use the current checkout as the reference for issues found in v0.6.0. The [case definitions](tasks.ts) pin the starting SHA, expected implementation files, visible reproducer and extra assertions.

| Starting revision | Reference | Cases |
| --- | --- | --- |
| `aae8001` | `1a753d1` | Empty edits, cache accounting, missing counters, cache pricing |
| `1a753d1` | `b7427fa` | Request affinity, pass-rate denominator, eval budgets, mixed trials |
| `4076e78` | `d2f364b` | Config paths and remaining-turn estimates |
| `efe88b7` | Current checkout | Incomplete pilots, run notes, cuts, paging, branches and provider refusals |

The self-check runs trusted repository code directly in temporary folders with a temporary home. It checks both the public reproducer and the combined public and held-out assertions on the starting revision and the reference. It never loads a previous trial directory.

## Suite versions

Version 2 keeps the 20 case IDs and starting revisions. Each synthetic tool call gets a distinct ID except in `reused-id`. The old `short-result` case could fail solely because its second call shared an ID with the first. The branching case now isolates repeated log sequences across runs. Additional assertions check that short results survive, long results shrink, cache counters remain independent and configuration precedence survives removing an override.

The task descriptions now state requirements the grader already enforced, including the two cache fields, current environment fallback, pricing coverage, empty evaluation histories, configuration overwrite protection, page size and branch references. Grader-only assertions stay outside the trial workspace.

The v1 definitions are available with `git show 29e5e61:eval/bugs/tasks.ts`. Keep existing results unchanged. Unversioned matched-client records belong to v1. The summarizer rejects mixed versions. Compare self-review on and off using the **same** suite version, checkout, model and budgets.

## Astra subscription benchmark

This single-client run uses Tack's ChatGPT sign-in, GPT-6.3 Astra and high reasoning effort. It consumes subscription capacity. Check the native sandbox and account catalog first. The preflight makes no inference requests.

```sh
bun eval/bugs/astra.ts --preflight
bun eval/bugs/astra.ts --run "$HOME/tack-astra-v2-control"
bun eval/bugs/astra.ts --run "$HOME/tack-astra-v2-review" --self-review
```

Choose a new private output directory outside the checkout. Each of the 20 tasks gets one fresh workspace, the public check after edits and on final answers, a ten-minute limit and at most 20 inference requests including retries. The additional request counter runs only in the benchmark process. Each task has its own counter. The runner sends no requests to an alternative provider if the account or model is unavailable.

The two run commands each start a full benchmark. The only difference is the review flag. Each summary records `suiteVersion`, `selfReview` and how many tasks received a review response in `reviewed`. Compare verified fixes, false completions, calls and time. A task that reaches a limit may still have a correct patch, so its grade and completion status are separate.

The separate grader checks submitted patches even if the model used its last turn to edit. `summary.json` is replaced after each task and records verified fixes, failed completions, elapsed seconds, rejected and unchanged edits, and token counts. Cached input is included in total input. The v2 target is 19 fixes, evaluated only after all 20 trials are scorable. A missing receipt, failed sandbox or unavailable provider stops the run. Keep the output folder private because it also contains workspaces, logs and transcripts.

## Paired model runs

Live trials require an API key, a priced model and a working OS sandbox. They incur charges. For example, to run just the empty-edit case with a fresh output directory, use

```sh
bun eval/bugs/run.ts --run --task empty-edit \
  --provider deepseek --model deepseek-v4-pro \
  --budget 1 --per-run 0.50 --out /tmp/tack-empty-edit
```

Omit `--task` for all 20 or repeat it to select a subset. Reserve enough for both runs of each requested task. The cap is checked before new requests and trials. A single in-flight request may exceed its estimate. An incomplete comparison stays inconclusive. The runner refuses an existing output directory.

Each pair uses independent source snapshots from the same commit, the same issue, model, visible reproducer, 40-turn limit, ten-minute limit and cost cap. Order alternates by task. Both agents have read, edit and cut with no shell, skills, project instructions, extensions or MCP. The checked arm also runs `bun --no-install repro.ts` on each proposed completion and pins that file. The baseline gets no automatic feedback.

A successful submission must exit normally, preserve the reproducer and pass the held-out assertions in a fresh, read-only sandbox with no network. The grader copies only source under `src/` and `eval/` into that directory, supplies its own manifest and writes its test after the task. It checks the process exit code and final success marker. Trials with a bad log receipt, external file reads or runner errors stop the comparison. This is a cooperative coding benchmark. The assertion source is public and tests import the candidate in-process, so the score assumes the candidate is trying to solve the task honestly.

## Reading results

- `config.json` records the selected model, caps and task IDs. Each arm retains its workspace, log, transcript and stderr. Keep these private.
- `trials.jsonl` records the outcome, cost, elapsed time including grading, changed files and files outside the declared scope. The latter is a review hint. A legitimate fix can touch additional files.
- `summary.json` reports successes per attempted run, total estimated API spend divided by successes (including the cost of failed attempts), median elapsed milliseconds for successful runs, and false completions divided by all normal completions. Rates with an empty denominator are null. Limits count as unsuccessful attempts. Only complete pairs support a comparison.

## Compare coding clients

The separate `compare.ts` runner uses the same 20 starting revisions, visible checks and held-out assertions for Tack, Pi, Claude Code and Codex. Run the **Matched harness evaluation** workflow on a trusted revision with full Git history. Each job uses a local Ollama server on the disposable Linux runner. No subscription, cloud inference endpoint or repository secret is needed.

- The order rotates by task. All four clients see the same issue, file hints, visible check and excerpt of the starting source. Each gets a fresh home and workspace.
- The clients have different prompts and built-in tools. Tack and Pi use file tools. Claude Code has Read, Edit and Write. Codex uses its native tools inside the same outer isolation boundary. The comparison measures each client with the selected open weights. It says nothing about the vendors’ hosted models.
- Each client runs under Bubblewrap with its own network namespace. Its loopback endpoint reaches only the adapter. Hidden tests, Git metadata, the runner home, the model server and other clients’ workspaces stay outside the sandbox. The grader runs in another sandbox on a fresh copy of submitted source.
- Each trial gets four inference requests, at most 768 generated tokens per request, a 16,384-token model window and ten minutes. The common adapter validates the complete batch before forwarding any call. A malformed batch gets one correction within the same budget. A repeated invalid batch ends the trial. Transport errors are reported separately.
- The score measures the submitted patch. An unchanged submission, altered reproducer or failing held-out check earns no pass. A final edit can pass even if the client later exhausts its response budget. Completion status, invalid calls and timeouts are recorded independently.
- Job logs contain per-case counters and verdicts. Workspaces, transcripts, model output and submitted patches are discarded. Keep local results outside the checkout.

Select `tack_only` to repeat all 20 tasks with Tack and Qwen3.5 9B alone. This keeps the prompts, caps and grader identical. On the benchmark branch, a commit subject beginning with `Run Tack benchmark` selects this run. Compare results against the same model and tasks, and report unavailable trials separately. The four-client summary requires a full run.

Tack rows include read and edit counts, rejected edits, unchanged edits, and the time in milliseconds and model turn of the first edit that changed content. Timing starts at trial setup and ends when Tack records the edit. A later edit can undo it. Only the submitted files determine the score. A missing progress record means the diagnostic data was unavailable.

For a separate experiment, select `tack_only` and set `visible_check` to `final` or `edit-and-final`. The corresponding commit prefixes on the benchmark branch are `Run Tack benchmark with checks` and `Run Tack benchmark with checks after edits`. Tack runs with its workspace sandbox inside the isolated client and pins `repro.ts` for `--check 'bun --no-install repro.ts'`. The second setting adds `--check-after-edit` for feedback after changes. Only the public reproducer runs during the trial. Failures can use the remaining calls for a repair. A preflight checks failure, feedback, edit and success without inference. The same independent grader still decides the score. Rows marked `checked: true` are excluded from four-client comparisons. Check counters record attempts, early checks, failures and blocked checks separately.

To summarize a single model, concatenate its job logs with timestamps and log prefixes removed and pipe them to `bun eval/bugs/results.ts`. Only lines beginning with `CHECK ` are parsed. Duplicate observations are errors. A missing or unavailable observation excludes the entire task from every client’s denominator and makes the comparison inconclusive. Use one set of observations per revision and model.
