# The inbox, notifications and the daily budget (always-on teams)

An always-on team runs without a terminal, so what it has to tell the user cannot wait in a conversation. It goes to a local inbox, with a macOS notification. Code: `packages/plugin/server/inbox/`. It watches and tells; it posts nothing outside and deletes nothing.

## The inbox: `~/.agent-teams/inbox.jsonl`

One JSON line per entry: `{id, ts, team, name?, kind, title, summary, url?, read}`. `team` is the team's id, `kind` one word (`pr`, `budget`, `permission`, `team`, `watch`, `notice`), `url` only a web address. Text is cleaned on the way in (secrets masked, newlines dropped, lengths capped). `Inbox` (`Inbox.ts`): `append`, `list({since, team, unread, limit})`, `markRead({ids, team, upTo})`, `unreadCount`. Writers take `inbox.lock`; a reader skips a line it cannot parse. `AGENT_TEAMS_HOME` moves the file.

## Telling the user

`Teller.tell({team, name, kind, title, summary, url})` writes the entry and shows a notification (`terminal-notifier` when installed, else `osascript`; text goes as arguments, never into a script; `AGENT_TEAMS_NO_NOTIFY=1` turns it off). The same entry still unread within ten minutes is not written twice.

- **`tell_user`** is a tool for the agents of a team: `title`, `summary`, `url`, `kind`. A PR event on a subscribed PR reaches the user this way: the agent Paseo wakes calls it.
- **NO_REPLY.** A run that finds nothing new calls nothing and ends its turn with `NO_REPLY`; a `tell_user` whose title or summary is `NO_REPLY` writes nothing.
- **Notices.** For an always-on team (`charter.alwaysOn`), a notice meant for the user (`[permission] ...`, `[team ...]`) also goes to the inbox while no terminal is attached. The orchestrator still reads it as before. A terminal that attaches (`aoo attach`) calls `markAttached(teamFolder)`, which writes `attached.json` with its pid, and `clearAttached` on quitting; a marker whose process is gone does not count.

## The daily budget

`BudgetGuard.run()` (every 5 minutes while the daemon runs, first at one minute) takes each live always-on team, sums today's (local day) cost from its `metrics.jsonl` (`turn` lines, `tokens.cost`, each turn once; a lower bound when a provider is not measured) and compares it with `charter.dailyBudget` (default $5).

- At or over the cap: `paseo schedule pause <id>` for the team's active schedules and heartbeats (those targeting one of its agents, or named `aoo-<first 8 characters of the team id>...` or `aoo-<team name>...`), an inbox entry, and `budget.json` in the team's folder naming what was paused.
- On a later day: `paseo schedule resume <id>` for exactly those, an inbox entry, and `budget.json` removed. A schedule the user paused is never in that list, so it is never resumed.
- It only runs `schedule ls --all --json`, `pause` and `resume`. PR subscriptions are not touched: an event still wakes the team, and its cost counts.
