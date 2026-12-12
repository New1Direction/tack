# Reading pilot

Does long context cost accuracy when the reading itself is large? Each of the five tasks (`vat`, `oncall`, `limits`, `deprecations`, `owners`) is a Python table the model fills in from facts spread across many long documents, between old values, rejected proposals and later corrections. Both arms run with `--no-cut --no-shell`: nothing manages context, and nothing can grep it.

- `nomgmt`: the documents in full, about 100k tokens per task (`--scale 4`: about 400k).
- `control`: only the fact sentences, in the same order, in `docs/FACTS.md`, to show each task is solvable.

```sh
bun eval/reading-pilot/run.ts --list                 # tasks, sizes, what is checked
bun eval/reading-pilot/run.ts --self-check           # no API: empty table 0%, true table 100%
bun eval/reading-pilot/run.ts --out DIR              # 10 runs on deepseek-v4-pro, $2 cap
bun eval/reading-pilot/run.ts --model deepseek-flash --scale 4 --arms nomgmt --out DIR
```

Submit one literal Python dictionary with string keys and values. The grader parses the assignment without importing the module. Computed expressions, duplicate keys and extra statements are rejected. A module docstring is allowed.

The comparison requires five complete pairs. A single arm or a budget stop partway through the experiment still produces per-task scores, with an inconclusive comparison.

A task passes only when every entry is right; the share of right entries, peak context, turns, cost and why a failure happened (context limit, run limit, error, wrong answer) are recorded in `trials.jsonl`. The decision rule is printed and saved with the results. Results so far are in [FINDINGS.md](../../FINDINGS.md).
