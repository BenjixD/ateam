# Always-on orchestrators (AOOs): installable definitions

An always-on orchestrator is a team that runs like a daemon on your machine: it watches something (your PR reviews, a Slack channel), tells
your inbox (`ateam aoo status`, a macOS notification), and posts nothing outside without your yes. **Nothing here is on until you install
it.** A fresh A-team has no launchd job and no always-on timer; `ateam aoo available` lists what you can install.

    ateam aoo available
    ateam aoo install pr-review --dry-run     # the plan, nothing changes
    ateam aoo install pr-review               # shows the plan, asks, installs what it needs
    ateam aoo uninstall pr-review

Install shows what it will add and asks (or takes `--yes`). It records what it added in `~/.agent-teams/aoo/installed.json`; uninstall
undoes exactly that: it never removes a team, nor a file you edited since, nor something that was already there (those are listed as
"kept"). A definition that another one needs (`watchdog` for `pr-review`) is uninstalled after it.

## The built-in definitions (this folder)

| Name | What it adds |
|---|---|
| `watchdog` | the launchd job (`~/Library/LaunchAgents/io.github.benjixd.agent-teams.paseo.plist`): at login and every 2 minutes it brings Paseo and the opencode server up and reopens the always-on orchestrators (same as `ateam autostart install`) |
| `pr-gate` | turns on the PR gate: every 5 minutes, with no model turn, `gh` reads the pull requests you review for each always-on team that has a `gate.json`, and the inbox hears about a change. Needs `gh` logged in |
| `pr-review` | needs the two above. A PR-review watcher: copies the `pr-review-team` template (its reviewers pull the PR with `gh` and review the code; they run no tests, builds or installs), marks your team always-on ($5/day, counting every turn, retire keep, external ask) and writes its `gate.json` from `--set repos=owner/name,...`. A team is made by a person: run `team start pr-review-team --spawn` (the template's `orchestrator-model` starts the watcher's orchestrator on Sonnet 5.5, `openrouter/anthropic/claude-sonnet-5.5` (through OpenRouter, never a direct `anthropic/...` or `openai/...` account), unless you pass `--model`; a bare `team start` adopts your own session and its model instead; the template's communicator is on Haiku 5.5, `openrouter/anthropic/claude-haiku-5.5`: the work is simple and the always-on cost counts; the second reviewer, `reviewer-gpt`, is on `openrouter/openai/gpt-6.2-sol`, never a direct `openai/...` account; the first reviewer is on `openrouter/anthropic/claude-sonnet-5.5`; if `team start` refuses a model, allow it once with `ateam models add <model>`), then `aoo install pr-review --team <name> --set repos=...` |

The code behind them (the watchdog, the gate, the budget guard, the inbox, `aoo attach`) is part of the plugin and does nothing until one of
these is installed or you mark a team with `ateam aoo enable`.

## Build your own

    ateam aoo new my-watcher      # copies aoo/_template to ~/.agent-teams/aoo/my-watcher/
    ateam aoo install my-watcher --dry-run

A definition is a folder with an `aoo.json` (and the files it copies, such as a team template). Yours win over a built-in of the same name.
The steps it may use are a fixed list (`launchd`, `gate`, `always-on`, `team-file`, `template`, `schedule`), so a definition cannot run a command; see
`_template/README.md` for the fields. To watch something new (Slack, a release board) a definition can reuse `watchdog`, mark a team
always-on and bring its own team template and config file; a new kind of check (like the PR gate) is code in the plugin's `server/`.

### Schedules: declared as cron, shown with their cost

A schedule that wakes an always-on orchestrator belongs in its definition, not in something the orchestrator made up at run time. A `schedule` step has a `name`, a
`cron` (a standard five-field expression), an optional `timezone` (IANA, UTC when absent) and the `prompt` that wakes the orchestrator:

    { "type": "schedule", "name": "morning", "cron": "0 9 * * 1-5", "timezone": "America/New_York", "prompt": "Look at the board and tell me what moved." }

`ateam aoo install` creates it in Paseo, aimed at the team's orchestrator, as `<definition>-<name>` (`--dry-run` shows the cron and what it costs a day);
installing again brings it up to date (a changed cron, time zone or prompt is an update in place; one deleted in Paseo is made again); `aoo uninstall` deletes it.
`aoo status` and `aoo list` show every schedule that wakes the orchestrator with its cron, next run and an estimate of what it costs a day (runs a day times what a
quiet turn of this team cost, or $0.20 until it has three), and mark those no definition declared (a poll the orchestrator made itself, for instance).

A weekly cleanup of the project (`ateam project tidy`, see the root README) is part of every orchestrator's rules, so no schedule is needed for it: an always-on orchestrator tidies at a wake when the change log has no tidy line from the last 7 days. To wake an idle one for it, declare a schedule in the definition (a quiet turn, about $0.03 a week):

    { "type": "schedule", "name": "tidy", "cron": "0 9 * * 1", "prompt": "Weekly tidy: run `ateam project tidy --check`; if it says tidy is due, run `ateam project tidy` and end your turn. If it is not due, end your turn without a message." }

A model turn on a clock costs money, and a watcher does not need one: the PR gate (a model-free check every 5 minutes) wakes `pr-review` when a pull request changed.
So `pr-review` declares **no** schedule by default. Its one is opt-in: `"cron": "{{sweep}}", "optIn": true` makes a schedule only when the user gives the
setting, `ateam aoo install pr-review --team <name> --set sweep="0 * * * *"` (24 turns a day, about $5/day at the pilot's quiet-turn cost). Use `optIn` for any schedule that a definition offers but does not need.
The plugin's own catch-up (below) treats a declared schedule like any other: slots missed while the machine was off become one run.

### Compaction at idle

An always-on team's members and orchestrator are compacted when they end a turn with a context above 60000 tokens, while the provider's
prompt cache is still warm (a cold wake would rewrite the whole history; see the root README, "Compaction at idle"). The `always-on` step of
a definition can change it: `{ "type": "always-on", "compact": false }` opts out, `{ "type": "always-on", "compactAt": 90000 }` moves the
threshold (tokens of the last prompt). Whatever the threshold, a session is not compacted again until its prompt is 30000 tokens above what its latest compaction left (so one compaction leaves real headroom). A team that is already marked keeps what it has; `aoo status` shows the setting.

### A member that stops

An always-on orchestrator is a daemon: nobody types in its session, so it never calls a tool by itself. What the plugin has to tell it (a member
could not be brought back, may be hung, was replaced) wakes it like a task update. When a member dies with a task open the plugin waits for it:
it reloads the agent, or creates a new one, and sends the task again; the orchestrator does not do the member's work. Only when nothing can
bring the member back is the task held and the orchestrator woken to launch it again and task_reply the held task; the new agent gets the original brief with the reply.
A routine replacement is quiet: it is in HISTORY.md, nobody is woken. A member that shows no sign of life the plugin can see (a call of any plugin
tool, a progress task_update included) for 20 minutes with an orchestrator task open (the `hungAfterMinutes` setting, never below 20) is healed the same way:
reloaded, restored or replaced, and the task sent again with its brief. It cannot see the member's own shell or Slack calls, so every task the orchestrator
gives a member of an always-on team ends with the rule to send a progress task_update at least every 10 minutes during long work; the plugin heals only for a task it sent with that rule and the member has acknowledged with a task_update (the rule asks for one at once), counting the silence from the later of that acknowledgement and the last activity, so a turn that keeps reporting, or a task still queued behind a turn, is never healed (G7 C12).

### What every always-on orchestrator gets

Some things run for every always-on team, whichever definition made it (or `aoo enable`): a definition does not list them and cannot turn
them off, and a new one (`aoo new`) has them from the start. They are the plugin's timer jobs in `server/aoo/jobs.ts`: the daily budget
guard, the PR gate (for a team with a `gate.json`) and the **missed-run catch-up**. A scheduled run of an always-on orchestrator either runs on
time or, when the orchestrator or Paseo was offline, all the runs it missed become one run when it is back (nothing missed, nothing runs): see
`docs/inbox.md`, "Missed scheduled runs". The only thing that makes a team get them is being marked always-on, which the `always-on` step does.
A new always-on behaviour for every orchestrator goes in `aooJobs`, with a test in `test/aoo/catchUpDefault.test.ts`.

## Legacy

A machine that already ran an always-on team before this (the launchd job installed by hand, a team with a `gate.json`) is recognised the first
time the plugin or the CLI looks: it is recorded as installed (`watchdog`, `pr-gate`, `pr-review`) with everything marked "already there",
so it keeps running and nothing on the machine is touched. Uninstalling it leaves those pieces in place, the PR gate too: it stays on under an entry called `kept` (`ateam aoo uninstall kept` turns it off; the teams' `gate.json` files stay).

## A running plugin

`install`, `uninstall`, `enable` and `disable` leave a signal file, `~/.agent-teams/aoo/changed`, that the running plugin watches (no timer): it arms or takes down its timers at once, with no reload.
