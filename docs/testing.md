# Testing and evaluation

[← Tack](../README.md)

## Local development

The test suite uses local mock providers. From the Tack checkout, install the development dependencies, run the tests, and check the TypeScript types.

```sh
bun install --frozen-lockfile
bun test
bun run typecheck
```

When loopback listeners are blocked, scripted provider and recovery tests stream the same mock replies over process IPC. If the OS sandbox cannot launch, only fixed test fixtures that do not depend on sandbox enforcement run with `--sandbox none --network`. Tests that need real sockets or sandbox enforcement report a skip.

Use `TACK_REQUIRE_INTEGRATION=1 bun test` for a release check. CI requires real loopback listeners and a working native sandbox on macOS and Linux for both the suite and the recovery sweep.

The [test workflow](../.github/workflows/test.yml) also checks recovery by interrupting runs at seeded points. To run the same sample locally, use a host with a working native sandbox.

```sh
TACK_REQUIRE_INTEGRATION=1 bun scripts/durable-sweep.ts --sample 40 --seeds 10 --seed 20261210
```

## Context evaluation

The following experiments make model calls and can consume subscription usage or incur API charges.

`bun eval/cut.ts` compares three ways of handling a growing context on a sandbox-capable host. The options are no cutting (`off`), cutting with the nudge (`nudge`), and automatic summarizing at 40,000 tokens (`summary`). Each trial gets the same seeded workspace in every arm, with the evidence staged as files.

The default task, `postmortem`, is a controlled harness for the context mechanisms themselves. Twelve incidents arrive one at a time. Each answer depends on reading a prose incident chat (who was commander when, what they claimed, services named by nickname or owner), on-call notes, a team roster and a deploy log, about 65,000 tokens in all. The task runs with `--no-shell`, so the model has only `read`, `edit` and, in the nudge arm, a `cut` tool. Without bash or search it has to read the evidence, so context reaches about 80,000 tokens and the arms differ. A model with a shell can often filter logs and keep its context small (see [findings](../FINDINGS.md)). The older `incidents` and `migration` tasks keep the shell.

The default experiment runs one `postmortem` trial per arm on `chatgpt-sub`, with `--max-cost 3` per trial. Use `--trials`, `--tasks`, `--arms`, `--provider`, `--model` and `--max-cost` to change them. The `--max-cost` limit is enforced for API-key providers only. Each result records outcome, peak context, cut blocks, nudge turns, summaries, cache-hit turns and API-equivalent cost. The summary reports pass rate per task and arm. Trials stopped by a turn, time or cost limit are counted as `limit`, and interrupted trials as `aborted`. Neither counts toward the pass rate.

Rerun with `--resume DIR` to reuse finished trials, for example to add trials with `--trials 3`. Resume refuses a directory started with a different provider, model, cost limit or eval protocol. Responses journals preserve an omitted cache counter as `null` in `model_turn.reported_cache`. An explicit zero means the endpoint reported zero for that request.

## Benchmark grading

The [20-case bug benchmark](../eval/bugs/README.md) measures cost per independently verified fix, completion errors, elapsed time and changes outside each task's expected files. Run `bun eval/bugs/run.ts --self-check` in a full clone to reproduce the failing and passing reference cases without an API.

Both pilots require five complete control and full-run pairs for a comparative verdict. Partial runs still report individual scores. The reading pilot parses a literal dictionary without importing the submitted Python module. The coding pilot runs the tests in a disposable, read-only copy with separate scratch space and networking disabled. It requires a working OS sandbox, including for `--self-check`, and checks for one before starting paid trials.

See the [reading benchmark](../eval/reading-pilot/README.md) and [context findings](../FINDINGS.md) for background.
