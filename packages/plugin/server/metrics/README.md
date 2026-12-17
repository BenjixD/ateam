# Per-task measurement (goals engineering, phase 0)

The plugin records, per agent and per task, the turns, the wall-clock time in turns, the tool calls and the tokens. Nobody has to report them.

| Where | What |
| --- | --- |
| `<team folder>/metrics.json` | the running figures: `agents.<label>` and `tasks.<T-n>` (`turns`, `activeMs`, `toolCalls`, `tokens`, `tokenGaps`; tasks also `label`) |
| `events.jsonl` | a `task.metrics` event with a task's figures at the end of the turn in which it was found finished (`task_wait` ignores it) |
| `team_state` / `STATE.md` | per member a `total used:` line, and a `T-n used:` line for its current task; `elapsed` is creation to end |

## How the figures are made

- **time**: `agent.turn.before` to `agent.turn.after`. A turn whose start the plugin did not see (it restarted mid-turn) adds no time.
- **tool calls**: the distinct `tool_call` items (by call id) of that turn in the agent's Paseo timeline, any provider.
- **tokens**: opencode agents only. Paseo's `lastUsage` is empty for them, so the totals are read from opencode's session store (`session_v2`: input, output, reasoning, cache read/write, cost; the session and the sessions it started, via the `sqlite3` command, read-only). The totals only grow, so a turn records the growth since the last reading for that agent. The store is `$AGENT_TEAMS_OPENCODE_DB`, else `$XDG_DATA_HOME/opencode/opencode.db`, else `~/.local/share/opencode/opencode.db`.
- **a turn belongs to tasks**: the ones the agent held in it (open at its start or end, or updated in it). With several they share it equally; with none it counts for the agent only (`unattributed`). The tasks' figures plus `unattributed` are the agent's.
- **a replaced or reloaded member** keeps its label's totals; its token baseline starts again.

## The gaps

- **Tokens are not available** for claude and codex members (no source: their agents show time, turns and tool calls and "tokens not available"). Paseo's `lastUsage` could serve them, but it is not documented whether it is per turn or running, so it is not used.
- A turn whose tokens could not be read (no `sqlite3`, no store, no session id yet) adds to `tokenGaps` and not to the tokens: a total with `+N turns unread` is a lower bound. The first turn of an agent whose baseline was not read at its start is a gap too.
- Tool calls made by a subagent session are not in the timeline of the agent that started it (its tokens are, in the totals).
- Members on a connected host are not measured (their turn hooks do not run on this daemon).
- Time is the agent's time in turns, not the task's elapsed time; `elapsed` (creation to end) is shown next to it.
