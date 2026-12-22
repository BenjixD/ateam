# Always-on orchestrators (AOOs): installable definitions

An always-on orchestrator is a team that runs like a daemon on your machine: it watches something (your PR reviews, a Slack channel), tells
your inbox (`agent-teams aoo status`, a macOS notification), and posts nothing outside without your yes. **Nothing here is on until you install
it.** A fresh agent-teams has no launchd job and no always-on timer; `agent-teams aoo available` lists what you can install.

    agent-teams aoo available
    agent-teams aoo install pr-review --dry-run     # the plan, nothing changes
    agent-teams aoo install pr-review               # shows the plan, asks, installs what it needs
    agent-teams aoo uninstall pr-review

Install shows what it will add and asks (or takes `--yes`). It records what it added in `~/.agent-teams/aoo/installed.json`; uninstall
undoes exactly that: it never removes a team, nor a file you edited since, nor something that was already there (those are listed as
"kept"). A definition that another one needs (`watchdog` for `pr-review`) is uninstalled after it.

## The built-in definitions (this folder)

| Name | What it adds |
|---|---|
| `watchdog` | the launchd job (`~/Library/LaunchAgents/io.github.benjixd.agent-teams.paseo.plist`): at login and every 2 minutes it brings Paseo and the opencode server up and reopens the always-on orchestrators (same as `agent-teams autostart install`) |
| `pr-gate` | turns on the PR gate: every 5 minutes, with no model turn, `gh` reads the pull requests you review for each always-on team that has a `gate.json`, and the inbox hears about a change. Needs `gh` logged in |
| `pr-review` | needs the two above. A PR-review watcher: copies the `pr-review-team` template (its reviewers pull the PR with `gh` and review the code; they run no tests, builds or installs), marks your team always-on ($5/day, counting every turn, retire keep, external ask) and writes its `gate.json` from `--set repos=owner/name,...`. A team is made by a person: run `team start pr-review-team --spawn` (the template's `orchestrator-model` starts the watcher's orchestrator on Sonnet 5.5, `anthropic/claude-sonnet-5-5`, unless you pass `--model`; a bare `team start` adopts your own session and its model instead; the template's communicator is on Haiku 5.5, `anthropic/claude-haiku-5-5`: the work is simple and the always-on cost counts; the second reviewer, `reviewer-gpt`, is on `openrouter/openai/gpt-6.2-sol`, never a direct `openai/...` account; the first reviewer keeps the default worker model), then `aoo install pr-review --team <name> --set repos=...` |

The code behind them (the watchdog, the gate, the budget guard, the inbox, `aoo attach`) is part of the plugin and does nothing until one of
these is installed or you mark a team with `agent-teams aoo enable`.

## Build your own

    agent-teams aoo new my-watcher      # copies aoo/_template to ~/.agent-teams/aoo/my-watcher/
    agent-teams aoo install my-watcher --dry-run

A definition is a folder with an `aoo.json` (and the files it copies, such as a team template). Yours win over a built-in of the same name.
The steps it may use are a fixed list (`launchd`, `gate`, `always-on`, `team-file`, `template`), so a definition cannot run a command; see
`_template/README.md` for the fields. To watch something new (Slack, a release board) a definition can reuse `watchdog`, mark a team
always-on and bring its own team template and config file; a new kind of check (like the PR gate) is code in the plugin's `server/`.

### Compaction at idle

An always-on team's members and orchestrator are compacted when they end a turn with a context above 60000 tokens, while the provider's
prompt cache is still warm (a cold wake would rewrite the whole history; see the root README, "Compaction at idle"). The `always-on` step of
a definition can change it: `{ "type": "always-on", "compact": false }` opts out, `{ "type": "always-on", "compactAt": 90000 }` moves the
threshold (tokens of the last prompt). A team that is already marked keeps what it has; `aoo status` shows the setting.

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
so it keeps running and nothing on the machine is touched. Uninstalling it leaves those pieces in place, the PR gate too: it stays on under an entry called `kept` (`agent-teams aoo uninstall kept` turns it off; the teams' `gate.json` files stay).

## A running plugin

`install`, `uninstall`, `enable` and `disable` leave a signal file, `~/.agent-teams/aoo/changed`, that the running plugin watches (no timer): it arms or takes down its timers at once, with no reload.
