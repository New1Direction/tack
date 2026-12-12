# Durable runs

Goal: a run's lifetime is independent of the process running it. Kill Tack at any point, run
`tack recover <run>`, and it either continues the same run safely or stops and says exactly which
operation has an unknown outcome and why continuing could repeat or lose an effect.

Scope: unattended runs (`tack "task"`) and chats, with or without extensions; same host, same workspace, one
agent. Subagents and cross-machine recovery are left room for, not built.

- **Chats** recover in a terminal only, since someone has to answer them: without one, `tack recover` refuses
  and changes nothing. The interrupted turn finishes from saved results, then the chat waits for the next
  message. A `/sandbox off` typed before the crash is not restored, like any other elevation; the recovered
  chat says so. A message typed after the last checkpoint but before the next model call is lost and must be
  typed again.
- **Extensions** are reloaded from the read-only copies in the run folder, never from the live config, and each
  must still match the digest the run recorded, or recovery halts. An extension call whose result was saved is
  reused; one without a saved result has an unknown outcome and halts until `--resolve` settles it.
  `--on-unknown` does not apply to extensions: nothing is known about what they do.

### Required checks

An unattended run records its check command and pinned file hashes in the first journal entry and the opening log event. Recovery refuses replacement check flags. The check runs under an independent read-only sandbox with a fresh writable temporary directory and no network. Each attempt records `tN.v` in the journal. The normal start gate records its process group before releasing it.

If Tack dies during a check or before committing the verdict, recovery first checks for live groups, then replays the saved model answer and runs the check again. A previous pass might describe files that have changed. Each attempt stays visible in the log. Once the finishing record is durable, recovery finishes sealing that outcome. A verified outcome describes the workspace when the check ran.

## 1. What happens today

Facts from the code at `e73f108`:

- `run()` keeps all progress in memory: turn number, usage and cost totals, the reasoning to replay
  (`Transcript.providerOutputs`), cut and nudge bookkeeping, the start time.
- The log (`log.ts`) is appended with `appendFileSync` and no fsync, is scrubbed by `redactValue` before
  writing, and is sealed by a receipt only in `finish()`.
- `tool_exec` is logged **after** the tool ran. Nothing is written before.
- A turn's tool results reach the transcript in one `appendResults` call **after all** of the turn's calls finish.
- Transcript appends (`appendTranscript`) have no fsync; replacements (cuts, compaction, repairs) are atomic (temp file, fsync, rename).
- Bash runs in its own process group (`detached: true`). The groups are killed only by `runtime.cleanup()` in `finish()`.
- SIGINT and SIGTERM both seal the run as `interrupted`. SIGKILL, a crash or a power cut leave it unsealed.
- An unsealed run can't be continued: `--resume` refuses any log without a receipt, and `tack runs` shows it as "running or stopped".

## 2. Failure matrix

"Today" is what happens if Tack dies at that point. "Design" is the planned handling (section 4).

| # | Kill or fault at | Today | Design |
|---|---|---|---|
| F1 | Before the first model call | Run lost (unsealed, unrecoverable) | Recover from the start state |
| F2 | During the model call or stream | Run lost; the call's cost is not counted anywhere | Re-call from checkpoint; the lost call counted as unaccounted |
| F3 | Response received, not yet saved | Run lost; response and cost lost | Same as F2: the one unavoidable repeated inference |
| F4 | Response saved, not applied to transcript or log | n/a (nothing is saved) | Reuse the saved response; never call again |
| F5 | Before a tool starts | Run lost | Intent says what would run; barrier proves it didn't, so run it |
| F6 | Bash took effect, result not saved | Run lost. A naive restart would run it **twice** | Halt: outcome unknown, unless the group is still running (then: report it) |
| F7 | Between two tool calls of one turn | Run lost; the finished call's result is only in the scrubbed log | Reuse saved results, continue with the next call in order |
| F8 | Edit applied, result not saved | Run lost; re-running might fail or double-apply | Compare file hash: after-hash = done, before-hash = not applied, else unknown |
| F9 | During a transcript append | Partial block possible after an OS crash (no fsync) | Restore the transcript from the checkpoint, redo the turn's writes |
| F10 | During compaction (summary received, transcript not replaced) | Run lost; the summary's cost lost | Summary is a saved model response; reapply it |
| F11 | During a log append | A torn last line after an OS crash breaks `tack verify` forever | Torn tail (never acknowledged) is cut off and the repair is logged |
| F12 | After `run_end`, before the receipt | Log never verifies | Recovery finishes sealing |
| F13 | During receipt write (`wx`, not atomic) | Empty receipt file: log "differs from receipt" forever | Receipt written atomically (temp + link) |
| F14 | Two `tack recover` at once | n/a | Kernel lock; the loser stops and names the holder |
| F15 | Recover while the original process still runs | n/a | Same lock: refused |
| F16 | Child processes outlive Tack | Orphans keep running, unreported | Groups are recorded; recovery reports any still alive |
| F17 | Crash inside recovery | n/a | Recovery writes nothing irreversible before its own records; rerunnable |
| F18 | Approval given, then crash | Lost (fine) | Never restored: asked again, or denied when unattended |
| F19 | `/sandbox off` or elevated flags, then crash | Lost (fine) | Recovery starts sandboxed with the original flags minus elevations |
| F20 | Recovery files missing, corrupt or edited | n/a | Hash-chained journal with anchors into the log; mismatch means halt |
| F21 | Environment changed (skills, extensions, MCP config, Tack version) | n/a | Rebuilt system prompt and tools must match the recorded ones, else halt |
| F22 | MCP or extension call took effect, result not saved | Run lost | Halt: outcome unknown |
| F23 | SIGTERM (e.g. machine shutdown) | Sealed as `interrupted`: unrecoverable | Proposal: SIGTERM leaves the run recoverable; SIGINT (the person) still seals |

## 3. Why the log isn't enough, and what's added

Derived from the existing log, no new state needed:
- turn count (`model_turn` events);
- usage and cost (sum of `model_turn` and `compaction_call` usage);
- nudge, cut and repair bookkeeping (`cut_nudge`, `cut_waiting`, `transcript_repair`);
- `blockTurn` (from the order of `model_turn` and `tool_exec`).

The log can't drive recovery on its own, for four reasons:
1. **It's scrubbed.** Tool arguments and outputs have secret-shaped strings replaced, so replaying a logged
   command could run a different command.
2. **It records after the fact.** There's no record that a tool was about to run.
3. **It lacks provider state** needed to continue the conversation: the reasoning blocks some providers require back.
4. **It isn't fsynced.**

So there are exactly four new things, all in `~/.config/tack/recovery/<run-id>/` (see section 6 for why there):

1. **`journal.jsonl`.** An append-only, hash-chained list of operation records, fsynced before Tack acts on it.
   It holds raw (unscrubbed) model responses and tool results, because recovery must replay exactly what
   happened.
2. **`checkpoint-<turn>.md`.** A copy of the transcript exactly as it was sent in the latest model request,
   written atomically (temp file, F_FULLFSYNC, rename, directory fsync). The previous one is deleted only after
   the new one's record is on disk. After a model switch, effort change or manual summary, a chat writes
   `checkpoint-<turn>-<record>.md` with the current transcript. The journal records the selection and
   the corresponding log hash. Recovery restores this checkpoint and waits for the next message.
3. **`lock`.** A kernel `flock` (through `bun:ffi`; macOS has no `flock` command) held for as long as a process
   owns the run, and released by the kernel when that process dies, so there's no stale-lock guessing. The file
   holds pid, host and start time only for the "owned by" message. `flock` is reliable on local disks only: on
   NFS or SMB two hosts may both get it, so a config folder on a network drive is not supported.
4. **`ops/<op>.started`.** An empty marker the bash start gate creates just before it runs the command (below).

The sealed log stays the audit record. The transcript stays the model's editable context. Neither changes format.

**Why checkpoints and not deterministic replay** (re-running the loop from turn 1 with recorded results, as
Temporal does): the loop reads the wall clock (cut timing, meters), workspace images and past runs. A replay
would need every one of those intercepted and recorded, and one missed read would silently diverge. The
checkpoint approach records the one thing that matters for correctness instead: the exact context each model
call saw. Anything after a checkpoint that wasn't sent yet can be regenerated freely.

## 4. Operations, IDs and states

**Operation IDs** are `t<turn>.<kind>[<index>]`:
- `t7.m` is turn 7's model call;
- `t7.c0`, `t7.c1` are its tool calls, in order;
- `t7.x` is turn 7's compaction summary;
- `t7.chat` records changes while waiting for the next chat message after turn 7;
- `end` is finishing.

A retry after a crash reuses the ID. An intended repeat (the model running the same command again) is a new
turn or index, so it gets a new ID. The ID is written into the matching log event (`op`), so recovery can tell
which log events already exist and never logs one twice.

### Model call (`t.m`, and `t.x` for compaction)

```
planned ──checkpoint saved──▶ requested ──response saved──▶ answered ──log + transcript──▶ applied
```

- **`requested`, no response:** call again from the checkpoint. That's safe: inference has no external effect.
  The lost attempt is counted in `unaccounted_calls`, and the cost is reported as a lower bound.
- **`answered`:** the saved response is reused. A recorded call is never made twice.

### Tool call (`t.c<i>`)

```
intended ──(escape only) approved──▶ released ──result saved──▶ done
    │                                   │
    └─ recovery, by class ─────────────┴──▶ unknown ──person decides──▶ resolved
```

What recovery does depends on the tool's class:

| Class | Tools | Recovery of `intended` (no result) | Recovery of `released` (no result) |
|---|---|---|---|
| pure | read, search, `cut --list` | run again (nothing was sent to the model) | run again |
| idempotent | `cut` with blocks (adds IDs to a set) | run again | run again |
| reconcilable | edit | compare file hash with the before and expected-after hashes saved in the intent | same |
| effect | bash | not started (see barrier): run it | group alive: halt, still running. Group gone: halt, **outcome unknown** |
| escape | bash_outside_sandbox | ask again in a chat, deny when unattended; the old approval never counts | same as bash |
| opaque | extension tools, MCP (via `tack mcp` inside bash) | halt, unknown | halt, unknown |

**Start barrier for bash.** Bash is started behind a three-line `/bin/sh` gate, outside the sandbox, that
waits on a pipe. Tack writes `released` with the process-group ID to the journal, fsyncs, then opens the gate.
If Tack dies before that, the pipe closes and the gate exits without running anything (end of file means abort,
never go). So "intended but not released" proves the command never ran, and a kill just before a bash call needs
no human. As built there's one more step: the gate creates `ops/<op>.started` right before `exec`, so "released,
process group gone, no marker" also proves the command never started (Tack died between the record and the go).
A marker means it started: outcome unknown.

This is where I'd challenge the brief: without the barrier, every kill near a bash call would have to halt,
even one microseconds before the spawn.

**Edit reconciliation.** Before the edit, Tack hashes the target file (`absent` if it doesn't exist) and
computes the expected after-hash by applying the same replacement in memory, using the edit tool's own function.
After a crash:
- the after-hash means done (the result is the tool's normal success text, marked recovered);
- the before-hash means not applied (run it);
- anything else means unknown.

That assumes nothing else wrote the file in between. An orphaned process could, which is why orphans are checked first.

**Resolving an unknown.** `tack recover <run> --resolve t7.c1=skip|rerun`.
- `skip` gives the model a result saying the outcome is unknown and to check before redoing anything.
- `rerun` runs it again; the person accepts the duplicate risk.

Either way, the decision is journaled and logged with `by: "person"`.

### Run

```
running ──kill──▶ (unsealed) ──recover──▶ recovering ──▶ running
                                              │
                                              └──▶ halted (unknown op; journal kept)
running ──▶ finishing ──run_end logged──▶ sealed ──▶ journal deleted
```

`finishing` is journaled before `run_end`, so a kill during finishing is completed by recovery with the
original reason, not a new one.

### Recovery steps

Recovery does nothing irreversible before step 5, so a kill during recovery leaves the run exactly as it was:

1. Take the lock, or stop and name the holder (pid, host, start time; "the holder is gone" comes from the kernel releasing the lock, not from guessing about pids).
2. Verify:
   - the journal chain;
   - the log chain;
   - the anchors: every checkpoint record stores the log's seq and hash at that point, and the log must still hold that entry;
   - the checkpoint's sha256;
   - the rebuilt system prompt and tools against the recorded ones (they must be equal).

   Any failure means halt, naming what differs.
3. Report leftover process groups from `released` operations. An alive one means halt ("still running"),
   unless `--kill-orphans`; a killed one is still unknown.
4. Restore the transcript from the checkpoint, and rebuild totals and bookkeeping from the log.
5. Log `recovery` (with downtime and what was reused or rerun), then continue the interrupted turn from the journal.

## 5. Invariants

- **I1** No consequential operation (bash, edit, escape, extension, MCP, model call) starts without an fsynced intent.
- **I2** No dependent step (the next tool call, the transcript write, the next model call) runs before the previous result is fsynced.
- **I3** A recorded model response is never requested again.
- **I4** An effect-class operation with a `released` record and no result is never run again automatically.
- **I5** Every tool call in a model response gets exactly one result, in order, before the next model request.
- **I6** Turns, cost and active time carry over a crash. Downtime doesn't count against `--max-time`.
- **I7** Recovery never restores an elevation: approvals, `/sandbox off`, `--allow-read`, `--allow-host`, `--network`, `--keep-env`, `--sandbox none` and `--approve-unsandboxed` must be given again by the person.
- **I8** At most one process owns a run at a time.
- **I9** A sealed log is never changed by recovery; sealed runs are never recovered.
- **I10** Recovery files are unreadable to the model's commands, extensions and MCP servers, and are deleted after sealing.

## 6. Secrets

- **Location (changed from the first draft):** `~/.config/tack/recovery/<run-id>/` (folder 0700, files 0600),
  not `<run>/recovery/`. Tack's config folder is already hidden from the model's commands, the file tools, image
  tags, extensions and MCP servers on both systems, so the journal needs no new sandbox rule. It holds raw
  responses and results, the same sensitivity as the transcript, which already holds raw tool output.
- **Never searched across runs:** `pastRunTurns`, `tack runs` and the eval read logs only.
- **Deleted** after a successful seal. A crash between seal and deletion is finished by the next `tack recover`.
- **Halted or abandoned runs** keep it until the person resolves the run, or discards it with
  `tack recover <run> --discard`, which seals the run as `discarded` and deletes the journal.
- **Expiry:** every `tack` run and `tack recover` deletes journals untouched for 7 days, unless a live process
  still holds the run's lock. `tack runs` and `tack recover` (no argument) list runs that are recoverable or halted.

## 7. Guarantees and assumptions

Guaranteed, if the assumptions below hold:
- **No automatic duplicates:** a bash, escape, extension or MCP effect is never automatically repeated
  (at-most-once). Uncertainty halts the run.
- **Edits apply at most once.** A recovered edit is applied once or detected as already applied, when the file matches either hash.
- **No lost confirmed work:** a confirmed result (fsynced) is never lost or re-executed.
- **No repeated recorded calls:** a recorded model call is never repeated. A call that was answered but not
  yet saved (F3) is the only repeated inference; it's counted.
- **Recovery is distinct from resume and branch:** `--resume` and `--branch` still need a sealed parent and make a new run.

Assumptions:
- **Same host and the same user account.** A process running as you outside the sandbox can rewrite the journal,
  log and receipts consistently. That's the same limit SECURITY.md states for receipts.
- **Process crashes** (SIGKILL, OOM, panic) are the main fault, and the only one tested. Every journal record
  and checkpoint is fsynced, which is enough for them. For power loss, only the records that release an effect
  outside Tack, a bash gate's `released` and an MCP call's `sent`, use `F_FULLFSYNC` on macOS (plain `fsync`
  only reaches the drive's cache there); that also flushes everything written before them. So after a power
  cut the journal is complete up to the last released effect, and later records may be lost: recovery then
  redoes pure work and may re-request a model call (counted). That is designed, not tested. The log and transcript are not
  fsynced on every append: after an OS crash they may be behind the journal. A log behind a checkpoint's
  anchor halts the run; the transcript is always restored from the checkpoint.
- **With `--sandbox none`,** the model's commands could have rewritten the recovery files, so recovery refuses
  unless `--recover-unsandboxed` is passed. That flag only says "trust the files"; it grants nothing: the run
  still needs `--sandbox none --network` again to get its old tools.
- **Signals:** SIGTERM and SIGHUP (shutdown, closed terminal) stop the run and leave it recoverable, logged as
  `run_suspended`. Ctrl-C (SIGINT) is the person's deliberate stop and seals the run as `interrupted`.
- **Edit reconciliation** assumes no other writer touched the file.

Not promised:
- exactly-once execution of arbitrary commands or MCP calls;
- recovery across machines, or in a different workspace path;
- recovery of a chat without a terminal (refused with a message, nothing changed);
- that a re-run model call gives the same answer.

## 8. Changes to code

- **New `src/journal.ts`:** a hash-chained, fsynced record file, plus its verify and torn-tail handling.
- **New `src/recover.ts`:** the lock, the checks and the rebuild.
- **`index.ts`:** the turn loop calls `journal.step(op, ...)` around the model call, each tool call and
  compaction, and `run()` can start from a recovered state.
- **`tools.ts`:** the edit hashes and the bash start barrier.
- **`log.ts`:** reopen an existing log, cut a torn tail, and an atomic receipt.
- **`sandbox.ts`:** hide `recovery/`.
- **CLI:** `tack recover <run> [--resolve op=skip|rerun] [--kill-orphans] [--discard] [--recover-unsandboxed]`.

As built: 743 lines in six new source files (`libc`, `crash`, `journal`, `durable`, `recover`, `recover-cli`) plus a net +303 in existing ones, about 1,050 net source lines; 518 lines of tests and a 54-line sweep script. No new dependencies.

## 9. How it will be proven (stage 3)

- **Fault injection:** a crash-point hook, `TACK_CRASH_AT=<point>:<n>`, read once at startup, SIGKILLs Tack at
  the n-th time it reaches a named point. Every row of the matrix gets a point.
- **Harness:** tests use the existing mock provider. The counter lives in a file outside Tack's state, and each
  scenario uses real processes and real SIGKILL.
- **Key test:** a bash call increments the counter. Tack is killed after the increment, before the result is
  saved, then recovered twice. Expected: the counter is 1, and both recoveries halt naming that call with "outcome unknown".
- **Seeded runs:** at least 100, each a random kill point and occurrence in a scripted multi-tool, multi-turn
  run with an edit, reads and a compaction, some with a second kill inside recovery.
- **Measures**, each compared to an uninterrupted reference run:
  - duplicate effects (counter);
  - lost confirmed operations;
  - repeated recorded model calls (the mock counts requests per checkpoint hash);
  - tool order;
  - accounting difference;
  - final files;
  - halts and their reasons;
  - recovery time;
  - extra storage and time per turn.
- **Liveness target:** kills around model calls, read, search, edit and before a bash release recover with no human.
- **CI:** the key test, one deterministic test per matrix row, and a fixed-seed subset of the scenarios.

## 10. Decisions taken

- **`--on-unknown halt|skip|retry`** (default halt), chosen when the run starts, recorded as `on_unknown` in
  `run_start` and never changed by `tack recover` (it refuses the flag; `--resolve` still decides one
  operation). It applies only to bash calls, which include `tack mcp` calls, whose outcome is unknown and whose
  process is gone: a command still running always halts. `skip` tells the model the outcome is unknown;
  `retry` runs it again and accepts the possible duplicate.


1. SIGTERM and SIGHUP leave the run recoverable; Ctrl-C seals.
2. The bash start barrier is built: a `/bin/sh` gate on fd 3; end of file aborts with exit 125; Tack journals
   `released` (with the process group and time) before writing `go`.
3. `--sandbox none` runs are refused unless `--recover-unsandboxed` is passed.
4. Lock: `flock` through `bun:ffi`, local disks only. Durability: `F_FULLFSYNC` on macOS, `fsync` elsewhere.
5. Abandoned journals: listed by `tack runs` / `tack recover`, removed by `--discard`, expired after 7 days.

## 11. Results (Dec 10, macOS, mock provider, real SIGKILL)

Full sweep: `TACK_CONFIG_DIR=$(mktemp -d) bun scripts/durable-sweep.ts --seeds 60` — a kill at every one of the
186 crash points an uninterrupted 5-turn run reaches (7 tool calls: bash increments, read, edit, search; two
compactions; sealing), plus 60 seeded runs with a second kill inside recovery. 246 scenarios, 299 SIGKILLs.

| Measure | Result |
|---|---|
| Duplicate side effects | 0 |
| Lost confirmed operations | 0 |
| Recorded model calls requested again | 0 |
| Invalid provider requests (tool pairing, roles) | 0 |
| Wrong tool order | 0 |
| Accounting differences (usage, turns, run_end totals) | 0 |
| Completed with the reference's final files, verified log | 232 |
| Halted, outcome unknown (bash had started) | 10 |
| Halted, killed before the run record existed (nothing ran) | 4 |
| Recovery time (process start to end), median / p95 / max | 149 / 336 / 780 ms |
| Final answer identical to the reference (completed runs) | 232 of 232 |

Every kill around model calls, read, search, edit and compaction recovered with no human. Every halt names the
operation and why.

Cost of durability on the same mock run (12 runs each, three repeats). With `F_FULLFSYNC` on every record it
was 594 ms on `main` against 1323 ms, about +145 ms per turn. With `F_FULLFSYNC` only on the two bash releases
and plain `fsync` elsewhere: 287/303, 273/329 and 366/335 ms (`main`/durable), a difference within run-to-run
noise. The sweep's final-answer check: every completed run's last model text and printed answer match the
reference. Peak extra storage, just before sealing: 23 KB of journal and
checkpoints for a 2.3 KB transcript and 15 KB log; deleted after sealing.

## 12. Known limits and counterexamples

- **A bash command that started is never re-run automatically,** even one as harmless as `echo ok`. Tack can't
  tell harmless from harmful, so it halts; the person resolves it.
- **Kills before the run record is written** (transcript creation, the first journal write) halt with "nothing
  ran"; the person starts the task again. Nothing is lost, but it isn't automatic.
- **A model answer received but not yet saved is requested again** on recovery. It's counted
  (`model_calls_unaccounted`, `cost_is_lower_bound`); the second answer may differ.
- **Edit reconciliation assumes no other writer.** A file changed in between halts as unknown (tested); a file
  changed back to exactly the before-hash would be edited again.
- **Leftover processes** are found by process group and start time (±5 s). Every uncertain case is treated as
  still running, which halts: safe, but it can halt needlessly.
- **Not tested:** power loss and Linux beyond CI. Chats (in a real pseudo-terminal), extensions, the re-asked
  approval and active time now have tests in `test/durable-chat.test.ts`, `test/durable-ext.test.ts` and
  `test/durable-boundaries.test.ts`.
- **Same user, same host.** Anything running as you outside the sandbox can rewrite the journal consistently.
- **Power loss and the start marker:** the gate's `started` marker is not synced. After a power cut (not a
  process kill) a command that did start could look as if it never started, and recovery would run it again.
  Syncing the marker would close this at the cost of a sync per bash call; it is left open and documented.
