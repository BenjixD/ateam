# The inbox, notifications and the daily budget (always-on teams)

An always-on team runs without a terminal, so what it has to tell the user cannot wait in a conversation. It goes to a local inbox, with a macOS notification. Code: `packages/plugin/server/inbox/`. It watches and tells; it posts nothing outside and deletes nothing.

## The inbox: `~/.agent-teams/inbox.jsonl`

One JSON line per entry: exactly `{at, team, kind, title, text?, url?, read?}` (the names `aoo attach` reads): `text` and `url` are left out when empty, `read` is there only once true, nothing else is written. `team` is the team's id, `kind` one word (`pr`, `budget`, `permission`, `team`, `watch`, `notice`), `url` only a web address. Text is cleaned on the way in (secrets masked, newlines dropped, lengths capped). `Inbox` (`Inbox.ts`): `append`, `list({since, team, unread, limit})`, `markRead({team, upTo})` (an entry has no id: select by team and the time up to which the user saw), `unreadCount`. Writers take `inbox.lock`; a reader skips a line it cannot parse. `AGENT_TEAMS_HOME` moves the file.

## Telling the user

`Teller.tell({team, name, kind, title, text, url})` (`name` is for the notification only) writes the entry and shows a notification (`terminal-notifier` when installed, else `osascript`; text goes as arguments, never into a script; `AGENT_TEAMS_NO_NOTIFY=1` turns it off). The same entry still unread within ten minutes is not written twice.

- **`tell_user`** is a tool for the agents of a team: `title`, `text`, `url`, `kind`. A PR event on a subscribed PR reaches the user this way: the agent Paseo wakes calls it.
- **NO_REPLY.** A run that finds nothing new calls nothing and ends its turn with `NO_REPLY`; a `tell_user` whose title or text is `NO_REPLY` writes nothing.
- **Notices.** For an always-on team (`team.alwaysOn`), a notice meant for the user (`[permission] ...`, `[team ...]`) also goes to the inbox while no terminal is attached. The orchestrator still reads it as before. A terminal that attaches calls `markTerminalAttached(teamFolder)`, which writes `attached.json` with its pid, and `clearTerminalAttached` on quitting; a marker whose process is gone does not count. The same marker governs `tell_user`: while a terminal is attached, the orchestrator's own call is on that terminal's screen and counts as the delivery (nothing written, no notification); a member's call is not, so it always writes. After the terminal detaches the orchestrator's calls write again.

## Schedules, pauses and the daily budget

`BudgetGuard.run()` (every 5 minutes while the daemon runs, first at one minute) takes each live always-on team (`listAlwaysOnTeams`) and keeps its Paseo schedules in line with its pause flag. `aoo pause` and `aoo resume` only set the flag (`pauseAlwaysOn`, `resumeAlwaysOn`); the guard does the schedules. It runs `paseo schedule ls --all --json`, `pause` and `resume`; the `paseo schedule` command refuses a schedule that targets an existing agent ("Schedule not found"), so for those the guard asks the daemon directly (`schedule/pause`, `schedule/resume`).

- **Paused team** (by the user or the budget): its active schedules and heartbeats are paused (those targeting one of its agents, or named `aoo-<first 8 characters of the team id>...` or `aoo-<team name>...`). The ids it paused, and whether the inbox has been told of a budget pause, are kept in `budget.json` in the team's folder, so a resume resumes exactly those, never one the user paused.
- **Resumed team:** the guard resumes the schedules it paused.
- **Daily budget:** the cost of today (local day) is summed from the team's `metrics.jsonl` (`turn` lines, `tokens.cost`, each turn once, and only turns since the team became always-on, `alwaysOn.since`; a lower bound when a provider is not measured). At or over `alwaysOn.dailyBudget` (default $5) the guard calls `pauseAlwaysOn(by: 'budget')`, pauses the schedules and writes an inbox entry. On a later day it resumes the team and the schedules and writes another entry. A pause by the user is never lifted by the day. A user who resumes the team the same day after a budget pause is not paused again until the next day.
- PR subscriptions are not touched: an event still wakes the team, and its cost counts.

A budget pause is recorded before Paseo is asked for the schedules, and the inbox is told once they are handled: if Paseo is down on that pass, the next pass pauses the schedules and tells then, once.

## The PR gate (`server/gate/prGate.ts`)

A model-free watch for an always-on team that reviews pull requests. It runs every 5 minutes inside the daemon (first at 90 s), for each live always-on team (one the user paused is skipped; one the daily budget paused is not, because the gate costs nothing) whose folder holds a `gate.json` (`{ "repos": [], "titlePattern": "", "ignoreAuthors": [...] }`, all optional; the file may be `{}`). It reads GitHub with `gh` only (`gh api user`, `gh search prs --review-requested/--reviewed-by @me`, `gh pr view`, the PR's inline comments) and posts nothing.

- The first run records the open PRs the user reviews in `pr-gate.json` and tells nothing. After that, a new PR, new commits, a newly failing check, a new review, new comments (bots and the user excluded) or a merge/close each give one inbox entry (kind `pr`, with the PR url) and one notification through `Teller`. A run with nothing new writes nothing and costs nothing.
- Six failed runs in a row (`gh` not logged in, offline) give one entry, "PR watch cannot read GitHub".
