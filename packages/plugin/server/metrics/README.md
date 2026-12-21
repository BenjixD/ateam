# Per-task measurement (goals engineering, phase 0)

The plugin records, per agent and per task, the turns, the wall-clock time in turns, the tool calls and the tokens. Nobody has to report them.

| Where | What |
| --- | --- |
| `<team folder>/metrics.jsonl` | the journal: one line per turn (`k:"turn"`, keyed `<agent>:<turn id>`) and per token baseline (`k:"baseline"`). Everything else is a fold of it |
| `events.jsonl` | a `task.metrics` event with a task's figures, once per turn in which the task was found finished (`task_wait` ignores it) |
| `team_state` / `STATE.md` | per member a `total used:` line, and a `T-n used:` line for its current task; `elapsed` is creation to end |

## What started a turn, and what it cost (G7)

A `turn` line also carries `trigger` (`user`, `task`, `schedule`, `event`, `plugin-restart`, `compaction`, `unknown`; see `spend.ts` and `trigger.ts`), `model` and, for a provider that reports no cost, `estCost` (tokens at a rate: the built-in OpenRouter `sol` rates or `~/.agent-teams/rates.json` on top, `pricing.ts`; the model is the session's own, from opencode's store). A `task` turn also has `origin` (`autonomous` or `asked`), inherited through the chain of tasks from the turn that started it (`Metrics.originOf`, kept on the task as `origin`). `spendOf` folds them into autonomous and asked dollars and says when a total is a lower bound; the budget guard, `aoo status` and the team's `idle-cost.py` read that.

## Durability

A turn is appended to the journal **before the `agent.turn.after` hook returns** (the hook waits for it; a failure is logged and never reaches task flow). The hook's order is: task bookkeeping, **metrics**, then auto-retire (`server/team/turnEnd.ts`), because a retired member is no longer on the roster: its final turn, the one that finished its task, is recorded first (and the identity noted at the turn's start stands in if the roster has already lost the agent).

The journal is only appended to, each line starting on a new line so a torn last line is skipped, and a reader folds it, ignoring a key it has already seen. So a repeated hook, a retry, a reload, a second plugin process or a crash between steps cannot lose a recorded turn or count one twice, and nothing is read-modify-written. A turn that was not recorded before a crash is missing; it is never half there.

**Turn key**: agent id + Paseo's turn id. With no turn id, the sequence number of the turn's first timeline entry (stable however often it is read). With neither, the turn is **not guessed**: an `unrecorded` line marks it (`unrecordedTurns`, "N turns not recorded"), the figures are a lower bound, and no usage figure counts it. Its tokens are not charged to the next turn either: the token baseline moves to the unrecorded turn's end, and what it used (when it can be told) is kept apart as `unrecordedTokens` on the agent; if its end cannot be read the baseline is dropped and the next turn reads a fresh one. (A turn with no id and no entries of its own can alias the previous turn's entries; it is then dropped as a repeat, which is the same lower bound.)

**`task.metrics` events are derived, not replayed**: one per finished task that has turns in the journal, written by `reconcile` after every turn (and at a turn start) from the journal alone, after checking events.jsonl for an existing one. Replaying a turn, or a crash between the journal and the event, is repaired by the next turn of anyone in the team, and never writes a second event. The event holds the figures at the time it was written; the journal is the authority.

## How the figures are made

- **time**: `agent.turn.before` to `agent.turn.after`. A turn whose start the plugin did not see (it restarted mid-turn) has **unknown** time (`timeUnknown`), not zero.
- **tool calls**: the distinct `tool_call` items (by call id) of that turn in the agent's Paseo timeline, any provider. A timeline that cannot be read makes the count **unknown** (`toolCallsUnknown`), not zero.
- **tokens**: opencode agents only. Paseo's `lastUsage` is empty for them, so the totals are read from opencode's session store (`session_v2`: input, output, reasoning, cache read/write, cost; the session and the sessions it started, via the `sqlite3` command, read-only). The totals only grow, so a turn records the growth between the end of the agent's last recorded turn and its own end. The store is `$AGENT_TEAMS_OPENCODE_DB`, else `$XDG_DATA_HOME/opencode/opencode.db`, else `~/.local/share/opencode/opencode.db`.
- **a turn belongs to tasks**: the ones the agent held in it (open at its start or end, or updated in it). With several it is **shared**: each gets 1/n of its turn, time, tool calls and tokens (`turns` becomes fractional), and `sharedTurns` counts how many of that task's turns were shared: those figures are estimates, and `describeUsage` says so. With none, it counts for the agent only (`unattributed`). Per agent the figures are exact sums; per task they are exact only while `sharedTurns` is absent.
- **a replaced or reloaded member** keeps its label's totals; its token baseline starts again.

## The gaps (named, never zero)

A turn without tokens carries a reason, counted in `gaps`, per agent and per task:

- `unsupported:<provider>`: no token source for that provider (claude and codex members). Their agents show time, turns and tool calls and "tokens not available". Paseo's `lastUsage` could serve them, but it is not documented whether it is per turn or running, so it is not used.
- `unread`: `sqlite3`, the store or the session id could not be read for this turn.
- `no-baseline`: the agent had no earlier reading (its first turn when the start read failed, or after a gap, or another session).

A `compaction` turn is written by the idle compactor (`server/compaction/`, `Metrics.compactionEnded`) once opencode has finished compacting a session: no task, the tokens that compaction used (read from its own message, by id), autonomous in the spend. The session totals every turn is measured by are without the usage of the compactions the plugin asked for (this process's requests, and the `<agent>:compaction:<id>` keys in this journal), so no turn absorbs a compaction that ran around it, whatever the order the two are recorded in; the compaction leaves the baseline alone. If that usage cannot be read, the turn is a gap (`unread`), not a guess. A compaction that timed out (or whose usage was unread) keeps charging after its line: the next measured turn finds the message grown and writes the difference as a `compaction` line with `topUp: true` (key `<agent>:compaction:<id>:+<n>`), once per charge; `spend.ts` adds its dollars but does not count another compaction.

A gap turn adds **no** tokens, and the baseline starts again from the next reading: what an unread turn used is never charged to a later turn or task. A total with gaps is a lower bound.

Also not measured: tool calls of a subagent session (its tokens are in the totals), and members on a connected host (their turn hooks do not run on this daemon). Tokens used between turns, and after the turn-end reading has been taken, land in the next turn's interval.

## What the PR #39 stop-rule tally would need

Nothing here is wired into `eval/audit`, and the phase-1a stop rules define no turn, time, tool-call or token threshold, so these numbers must not change its verdict. A later PR would need: (1) a separately approved rule saying which figure, per what (task, round, reviewer pass), and the threshold; (2) the audit to read `metrics.jsonl` (fold it as `Metrics` does, or load a `task.metrics` event per task) and to treat `sharedTurns`, `gaps`, `timeUnknown` and `toolCallsUnknown` as "estimate / lower bound", never as exact; (3) a way to map review rounds to tasks (the review tasks are tasks of the reviewer's label, so `task(teamId, id)` already has their figures); (4) for claude/codex members, a token source, or a rule that tolerates the gap.
