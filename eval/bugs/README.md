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
