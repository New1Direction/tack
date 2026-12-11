# Findings, 10 December 2026

Numbers only. They come from small pilots and from token counts over one person's 30 days of Claude Code sessions (43 main sessions, 524 subagent sessions). No session content is included. Treat each figure as a first measurement, not a benchmark.

## Fixed overhead per request

| Harness | Tokens before the task |
|---|---|
| Tack, with shell tools | 2.6k |
| Tack, `--no-shell` | 1.7k |
| Claude Code, one heavily configured setup | 68k (tool schemas 18.9k, skills listing 11.2k, memory 10.1k, agent types 8.3k, rules 6.5k, other 13k) |
| Same setup after trimming plugins, skills, agents and rules | 39.4k |

In that setup, fixed overhead was 19% of the main-session input bill and 75% of the subagent input bill over 30 days. Trimming it saves more than any cut rule below.

## Cutting context: what it saves

Replaying the 30 days of sessions with each rule, priced on Opus with the 1-hour cache:

| Rule | Change in input bill |
|---|---|
| Cut tool output after it is used, near the tail, plus after idle gaps | −3.3% (main) |
| Same, also cutting Write/Edit arguments once on disk | −4.9% (main) |
| Same rule, subagents | −9.9% |
| Drop earlier turns' thinking at each new user turn | −7.7% (main), 0% (subagents: they have no new user turns) |
| Drop thinking plus the best cut rule | −13.0% (main) |

So cutting is worth about 3–13% of the input bill in this usage. Thinking was 27% of the context and tool results 19%.

## Forgetting and re-fetching

Over 139 automatic compactions, content the agent re-fetched afterwards cost 0.06% of the tokens compaction saved (0.03% for subagents). File re-reads rose from 3.0% to 7.1% of calls after a compaction, against 4.4% to 5.5% at the same point in sessions without one. Errors went from 1.2% to 1.5%. Forgetting and fetching again when needed was far cheaper than keeping everything.

## Why the cut rule uses break-even

A cut removes tokens from every later request, but it also invalidates the cache for everything after it, which must be written again. With cache prices as multiples of the input price (Opus 5.5: read 0.05, 5-minute write 1.25, 1-hour write 2):

    cut now if  removed × turns_left × read  >  tokens_after_cut × (write − read)

On Opus with the 5-minute cache, a cut pays only if `removed × turns_left > 24 × tokens_after_cut`. A cut near the end of the transcript usually pays. A deep cut usually does not, unless the cache has expired anyway.

The pilots showed the same thing. On the postmortem task (one trial per arm, all 12/12 correct), cutting or summarizing mid-task cut peak context by a third to two thirds but cost about 50% more on Anthropic, because each cut rewrote the cache after it. On gpt-6.2-sol the nudge arm cost 4% more and the summary arm 35% more.

Tack therefore applies a requested cut only when the rule says it pays, at a new task, or once the cache has expired (`--cut-timing auto`, the default). Only the harness writes the transcript, so the model cannot skip the rule.

## Does long context hurt accuracy? (11 December 2026)

Three pilots on DeepSeek asked whether a model gets answers wrong when nothing manages its context. Each ran a full arm (no cutting, no summarizing) against a control arm holding only what the task needs, with the decision rule fixed in the code before running. One trial per task and arm.

**Bug fixes next to big repos (`eval/context-pilot`).** Five Python bugs in about 100k-token repos of unrelated modules, docs and logs. With a shell the model grepped the logs and peaked at 16–74k tokens; without one (`--no-shell`) it opened only the files whose names pointed at the bug and peaked at 17–46k. All arms passed 5 of 5 both times ($0.70 for the second run). Unrelated files don't create context pressure: the model doesn't read them.

**Answers spread across long documents (`eval/reading-pilot`).** Each task fills in a table whose entries are stated across many documents, between old values, rejected proposals and later corrections. Both arms run with `--no-shell`, so the documents have to be read. A task passes only if every entry is right.

| Model | Documents per task | Peak context | Control | Full documents | Cost |
|---|---|---|---|---|---|
| `deepseek-v4-pro` | ~100k tokens | 81–122k | 129/129 entries | 129/129 entries | $0.96 for 10 runs |
| `deepseek-flash` | ~100k tokens | 83–99k | 129/129 | 129/129 | $0.23 for 10 runs |
| `deepseek-flash` | ~400k tokens | 131–374k | (same facts as above) | 129/129 | $0.66 for 5 runs |

No run lost an entry to long context. The weaker model read in smaller pieces (about 50% more turns at 100k, 17–47 turns at 400k) but stayed exact up to 374k tokens, about 37% of its 1M window.

What this does and doesn't show: on lookup-and-override work, these models don't need context managed for accuracy at these sizes, so context management in Tack is for cost and speed. It doesn't cover tasks that need reasoning across what was read, other model families, windows filled closer to their limit, or more than one trial per task.
