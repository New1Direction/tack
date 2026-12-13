# External 50

This test pairs Tack with Pi, Claude Code and Codex on 50 distinct Exercism exercises from [Aider Polyglot](https://github.com/Aider-AI/polyglot-benchmark/tree/7e0611e77b54e2dea774cdc0aa00cf9f7ed6144f). The 25 Python and 25 JavaScript assignments in [tasks.ts](tasks.ts) were selected before running the clients. They are external to Tack and publicly available, so training exposure is possible. This measures isolated implementation tasks. It cannot establish performance on large repository maintenance, or reproduce an official Aider leaderboard score.

## Protocol

- The workflow verifies the Tack source tree, manifest and dependency lock against the frozen revision. It checks out the exercise repository separately. No exercise code or generated patch is committed.
- Every client gets the same starting file and instructions. Its native system prompt, tools and editing process are part of the comparison. The order rotates. Each trial has an empty home and a fresh workspace in its own Linux network and mount namespaces.
- The common adapter requests Qwen3 4B with thinking disabled, temperature zero, seed 42, a 16,384 token context, four inference requests including corrections, up to 768 generated tokens per request and ten minutes. Reported usage is the backend's token counts. Matched results require a single weights digest. These scores describe each client with those weights, independent of its vendor's hosted models.
- No client receives test output. The same grade applies even if the client hits its request limit after editing. Only the named regular source file enters the separate read-only grader. Python uses unittest. Bun runs the JavaScript specs with practice `xtest` cases enabled and upstream explicit skips preserved. The submission must pass the same positive test count as the reference. Tests run in-process with the submitted module, so this assumes cooperative submissions.
- Before any inference, all 50 reference solutions must pass, all 50 stubs must fail, and every client must complete a simulated model request. Each worker also repeats its fixture and client checks. The model server runs on the worker. Clients can reach only the adapter. Client output, workspaces and model replies are discarded.
- Each worker publishes only numeric measurements, exercise and client identifiers, model identity and outcome flags. The report excludes an exercise from every denominator if any client was unavailable or missing. It labels any such comparison inconclusive. Counts for Tack-only and competitor-only passes are paired differences on matched tasks.

## Running

The **External 50** workflow runs on the benchmark branch. It needs disposable Ubuntu workers with Bubblewrap and no provider credentials. The validation and comparison commands expect `EXERCISES` to point at the pinned checkout. The workflow installs client versions from [install.sh](install.sh).

Use `bun test test/external.test.ts test/benchmark-tools.test.ts` for local offline checks. Concatenate the numeric measurement files and pipe them to `bun eval/external/summary.ts` to regenerate the comparison. Do not combine measurements from different workflow runs.
