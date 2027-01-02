# A-team

A-team was called agent-teams. The command is now `ateam`; `agent-teams` still works as an alias. The Paseo plugin id (`agent-teams`), the `~/.agent-teams` folder, the `AGENT_TEAMS_*` variables and the `dist/agent-teams.mjs` bundle are unchanged for now. The GitHub repository is `BenjixD/ateam` (the old `BenjixD/agent-teams` address redirects).

Teams of coding agents on [Paseo](https://github.com/getpaseo/paseo): an orchestrator, a team made from a template and approved by you (the charter), roles that check each other's work, approval modes, and tasks between members. Members can be Claude Code, opencode or Codex agents. The session you are talking to becomes the orchestrator (an opencode session; `team adopt`). Click an opencode worker in the sidebar and its iTerm pane opens, showing its real session, so you can follow it, review it and type into it (no window opens by itself); Claude and Codex workers are followed in Paseo for now. The orchestrator gets no pane (you are already in it); a spawned one (`team start --spawn`) gets one only when you ask (`team pane`).

**Status: the plugin in [`packages/plugin`](packages/plugin) is built and runs on this Mac. Your own opencode session adopts itself as the orchestrator (`team adopt`, `team attach`, `team end`), or `team start --spawn` makes a separate one. A team starts members from a template (`launch_member`, optionally each in its own git worktree), puts the charter in every member's prompt, and gives members tasks to send, answer and wait for (`task_send`, `task_update`, `task_wait`, ...) across Claude, Codex and opencode. The permission policy (modes, external posting, your yes to `approve_team`) is applied for every provider. Members retire on their own when their work is clean and pushed, can be resumed, and can run on another Paseo daemon you have connected. Three skills (`team-start`, `team-status`, `team-end`) and the `orchestrator` agent tell an orchestrator how to run all this, replacing iterm-mcp's fan-out, status and teardown skills. `ateam autostart` brings Paseo and opencode back after a login, and the CLI gives up with a message when the daemon is down. Hosts over SSH or relay are untried; what is left is in [`docs/status.md`](docs/status.md).**

## How it fits together

- **[Paseo](https://github.com/getpaseo/paseo)** runs the agents (Claude Code, opencode and Codex), their worktrees and permissions.
- **A-team** (the `agent-teams` plugin) is a Paseo plugin. It adds the team layer for every provider: charter, roles, permissions, tasks and Agent Cards. It opens no window on its own, none at all: clicking a member in the OpenCode sidebar opens its iTerm pane (or brings it to the front), whatever its state; for a spawned team's orchestrator, which has no sidebar of yours, run `ateam team pane <team> orchestrator`.
- **[iterm-mcp](https://github.com/BenjixD/iterm-mcp)** (2.0 and later) is the thin iTerm shim A-team calls to open and close panes and windows. The orchestration it used to contain lives here now. It refuses a pane titled `orchestrator` unless the caller passes `--spawn`, so the orchestrator of an adopted team never gets one.

## Contents

| Path | What |
| --- | --- |
| [`docs/design.md`](docs/design.md) | The design: target shape, why a Paseo plugin, panes, tasks, permissions, remote members, what moves out of iterm-mcp, phases, open decisions |
| [`docs/spikes.md`](docs/spikes.md) | The questions to answer on a Mac before building, with steps and a results table; how to set up a second daemon for the remote spikes and the live check |
| [`packages/plugin/`](packages/plugin) | The Paseo plugin: charter and templates (ported from iterm-mcp), `team adopt`, `team attach`, `team migrate`, `team start --spawn` and `team end`, `autostart`, `templates`, pane hooks, charter in prompts, tasks (A2A data model) and the task tools, `launch_member`, worktrees, retire and resume, members on connected hosts |
| [`packages/tui/`](packages/tui) | The sidebar: an OpenCode TUI plugin that shows the orchestrator session's team (needs you, members, tracked PRs, spend, run health); see "The sidebar" below |
| [`packages/plugin/skills/`](packages/plugin/skills) | `team-start`, `team-status` and `team-end`, the skills `ateam skills install` installs |
| [`packages/plugin/agents/orchestrator.md`](packages/plugin/agents/orchestrator.md) | The `orchestrator` opencode agent, installed by `ateam agent install` |
| [`docs/orchestrator-agent.md`](docs/orchestrator-agent.md) | Why the orchestrator agent says what it says |
| [`docs/status.md`](docs/status.md) | What is done, what this machine runs, known gaps |
| [`docs/glossary.md`](docs/glossary.md) | The words A-team uses, one meaning each, and the renames made |
| [`packages/plugin/eval/`](packages/plugin/eval) | The guess-game eval (`npm run eval:guess-game`), the routing eval (`npm run eval:routing`), the retire and resume live check (`npm run live:retire`), the remote members live check (`npm run live:remote`) and the token measure (`npm run measure`); see `docs/evals.md`; results are in [`docs/results/`](docs/results) |
| [`spikes/plugin/`](spikes/plugin) | Throwaway Paseo plugin for the spikes. Not the real plugin |

## Install and run

A setup guide from a clean Mac. Every command here was checked against `ateam --help` and the `paseo` and `opencode` help of the versions below.

### 1. Prerequisites

| Need | Version | How |
| --- | --- | --- |
| macOS with [iTerm2](https://iterm2.com) | any recent | the panes are iTerm panes; `autostart` is launchd, so macOS only |
| Node.js | 22 or later (the CLI is bundled for node22 and Paseo's daemon runs on it) | `brew install node@22` |
| [Paseo](https://github.com/getpaseo/paseo) | 0.20.3 or later, with plugins enabled | `npm install -g @getpaseo/cli`, then `paseo daemon start` (see `paseo daemon status`) |
| [opencode](https://opencode.ai) | one with `opencode service` (2.x) | install per its docs; `opencode service start` runs the background server the team's sessions live in |
| [iterm-mcp](https://github.com/BenjixD/iterm-mcp) | a build of its `main`; needs Node 20+ and Yarn | below |
| [`gh`](https://cli.github.com) | any | `brew install gh`, then `gh auth login`; coders open pull requests with it |
| Claude Code, Codex | optional | only if a template uses them as members |

Plugins are trusted code with no sandbox, so Paseo has them off by default. Turn them on once (this is the switch from `docs/spikes.md`):

```sh
paseo daemon config get pluginsEnabled      # is it true?
paseo daemon config set pluginsEnabled true
paseo reload
```

Build iterm-mcp, which A-team calls to open and close panes, and register it with opencode:

```sh
git clone https://github.com/BenjixD/iterm-mcp.git ~/projects/iterm-mcp
cd ~/projects/iterm-mcp
corepack enable
yarn install && yarn build
opencode mcp add iterm-mcp --global -- node "$(pwd)/build/index.js"     # Claude Code: claude mcp add iterm-mcp --scope user -- node "$(pwd)/build/index.js"
```

The plugin runs `build/index.js` of that checkout. It looks in `/Users/benjaminzhao/projects/iterm-mcp/build/index.js`: the `itermCli` plugin setting, which has no settings screen yet, so on any other machine change `DEFAULT_ITERM_CLI` in `packages/plugin/shared/settings.ts` to your path before you build and install the plugin (step 2).

### 2. Install A-team and the plugin

```sh
git clone https://github.com/BenjixD/ateam.git ~/projects/agent-teams
cd ~/projects/agent-teams/packages/plugin
npm install
npm run build              # typecheck, generate the embedded templates, bundle dist/agent-teams.mjs
npm test                   # optional
paseo plugin install "$PWD"
paseo plugin ls            # agent-teams should reach `running`; `paseo plugin logs agent-teams` if it does not

node dist/agent-teams.mjs agent install    # the `orchestrator` opencode agent, and the `ateam` command (with an `agent-teams` alias) in ~/.local/bin
ateam skills install                 # team-start, team-status, team-end (needs ~/.local/bin on your PATH; else use node dist/agent-teams.mjs)
```

`agent install` links the agent into `~/.config/opencode/agents/` and writes `~/.local/bin/ateam` and `~/.local/bin/agent-teams`, which run this checkout's `dist/agent-teams.mjs`. `skills install` links the skills into `~/.claude/skills`, which opencode reads too. Both are links, so a `git pull` updates them. Both take `--dry-run`; the other flags are under [Skills](#skills) and [Orchestrator agent](#orchestrator-agent).

### 3. Start Paseo at every login

```sh
ateam autostart install
ateam autostart status
```

A launchd job makes sure the Paseo daemon and the opencode server are up after a login or a reboot, and reopens your teams' orchestrators if it had to start either. It does nothing when both are already running. Details are under [Autostart at login](#autostart-at-login-macos). Skip this step and you start both yourself (`paseo daemon start`, `opencode service start`) after every reboot.

### Always-on orchestrators

An orchestrator and its project can run like a daemon on this machine, for important watches (the PR reviews, a Slack workspace): it only watches and tells you, posts nothing outside without your yes, and nothing is deleted. A team is marked always-on in its record (`alwaysOn`: a daily budget, default $5, and a pause), and its charter keeps its members and asks before posting outside.

**Opt-in.** Nothing here is on until you install it: a fresh install has no launchd job and no always-on timer in the plugin. The ready-made ones live in [`packages/plugin/aoo/`](packages/plugin/aoo) (`watchdog`, `pr-gate`, `pr-review`) and you can write your own:

```sh
ateam aoo available                                   # the definitions (built in and yours) and whether each is installed
ateam aoo install pr-review --dry-run                 # the plan: what it would add and what is already there
ateam aoo install pr-review --team <team> --set repos=owner/name   # shows the plan, asks, then installs it and what it needs
ateam aoo uninstall pr-review                         # undoes exactly what install added; never a team, never a file you edited
ateam aoo new my-watcher                              # your own definition in ~/.agent-teams/aoo/my-watcher/ (see packages/plugin/aoo/README.md)
```

An existing always-on setup (the launchd job installed by hand, a team with a `gate.json`) is recognised the first time and recorded as installed, with everything marked "already there": it keeps running and uninstall leaves it.

```sh
ateam aoo enable <team> [--budget 3] [--budget-counts all|autonomous]   # mark an existing team (it needs an approved charter); the budget counts every turn by default (`--budget-counts autonomous` counts only schedule, event and restart turns)
ateam aoo list                         # the always-on teams as a table (NAME, STATE, BUDGET, TEAM ID), the state one word; --json for scripts
ateam aoo status [<team>]              # one team: its state with the reason, what to do, and the inbox entries since you last attached
ateam aoo attach [<team>]              # print the inbox, then opens its session in opencode (`opencode --session <id>`, in the team's folder); quitting leaves it running
ateam aoo pause|resume [<team>]        # a paused team is not brought back and its schedules stay off
ateam aoo disable <team>
```

**The state** (`aoo list`, `aoo status`) is one word: can it carry on with its work, and if not, who has to act. `aoo status` adds the reason on one line (which inbox item, which task, what the watchdog saw) and what to do. When several apply, the first of this table wins:

| State | Means | What you do |
|---|---|---|
| `paused` | you paused it (a user pause also takes over a budget pause) | Nothing, until you want it back: `ateam aoo resume <team>`. |
| `capped` | the daily budget was reached and the budget guard paused it | Nothing: it resumes by itself on the next day. To go on now, `ateam aoo resume <team>`. |
| `faulted` | its agent is up but its model provider refuses or cannot be reached: a key the service does not have (`x-api-key header is required`), a limit, a model the server does not offer, or no connection. Seen by the plugin on a failed turn (a lost connection or an unavailable model: on the third in a row) and cleared by the next turn that completes | Fix what the reason says: use an `openrouter/...` model or sign in, raise the limit, or wait for the connection. The watchdog does not reload an agent in this state. |
| `recovering` | its agent is closed, errored or gone, and the watchdog (which looks every 2 minutes) is bringing it back | Nothing. If it stays this way for long, read `~/.agent-teams/logs/autostart.log`. |
| `down` | the agent or the opencode server is not running and nothing is fixing it: no session recorded, the watchdog's last repair failed, it has not run lately (or at all), or it could not start the server | Check `ateam autostart status`, read the log, and reopen it by hand with `ateam team attach <team>`. |
| `working` | doing work now: its agent is running a turn, or a task is open and moving. Not `blocked`, even if it also waits for you: the reason line says what | Nothing; answer what waits when you like (`aoo attach <team>`). |
| `blocked` | nothing is going and it needs you: an unread inbox entry of kind `permission` (a member waits for your yes or no), `blocked`, `needs-you` or `question`, or a task waiting for a login | `ateam aoo attach <team>` prints the inbox; answering unblocks it. |
| `stuck` | nothing is going and a task failed in the last 6 hours, or an open one has not moved for 3 | `aoo attach <team>` and tell the orchestrator what to do with the task. |
| `unknown` | Paseo did not answer, so the agent's state is not known | Nothing, usually; if it lasts, check `paseo daemon status`. |
| `idle` | on, with nothing moving (the reason says if a task waits for its answer) | Nothing. |

It reads the Paseo agent's status, the watchdog's log, the budget guard's pause, the inbox and the team's tasks; it changes none of them (`server/team/aooState.ts`).

**Compaction at idle.** Most of an always-on team's spend is the cold call after a pause: the provider's prompt cache lives about five minutes, so a member that wakes later rewrites its whole history at the cache-write price. So when an always-on team's member (or its orchestrator) ends a turn with a context above a threshold (the tokens of its last prompt: default **60000**, and never less than **30000** above what the session's latest compaction left, so one compaction leaves real headroom: a pilot orchestrator sat at 47-72k after each compaction, against a trigger of 60000, and compacted again within minutes; its trigger is now about 80k), the plugin asks opencode to compact the session at once, while the cache is still warm (`server/compaction/`). The call is `POST /api/session/<id>/compact` with `delivery: queue` on the server `opencode service` runs, which also holds the sessions Paseo drives (the address comes from `opencode service status`, the password from opencode's `service.json`; nothing is logged). It runs only when the **whole team is idle**: no task of the team is `submitted` or `working` (for anyone), no other agent of the team (members on any host, and the orchestrator, adopted or not) is running, starting, waiting for a permission or has a status that cannot be read (only an agent Paseo no longer has is gone), and the team is not paused or ended. That is read after the slow reads and once more at the last moment (every other agent's status is asked again, on its own host, then the records and the turn starts are read synchronously, and the request goes out right after): a task that arrives in between stops it, and so does any turn that begins on the team after the first look, with or without a task (the plugin counts the turns that begin, those of members on another host too, which its watch of that host reports); opencode's `delivery: queue` only waits for the session itself, it knows nothing of the team. A status from another host is only a snapshot and its watcher event may be late, so no look can reserve the team's idleness: the compaction is also watched while it runs (every poll, the other agents' statuses and the turn starts are looked at again), and a turn that begins on the team meanwhile takes it back: the request is cancelled in opencode's inbox while it is still queued, or the session is interrupted (`POST /api/session/<id>/interrupt`, without `resume`) once it has started and only while it is that session's running compaction; what it cost so far is recorded as a failed compaction. Not after a turn that failed or was canceled, and not for a session that was compacted since its last model call. It runs only for teams marked always-on, and a definition can opt out or move the threshold on its `always-on` step: `"compact": false`, `"compactAt": 90000` (`aoo status` shows which applies). **A compaction is one model call** (a summary of the history, on the model the session runs; opencode's compact request takes no other), so it is an extra turn by nature, paid once to avoid the cold call at the next wake. It is never hidden: it is a turn in the metrics with trigger `compaction` (autonomous, so it counts toward the budget), also when it fails or times out (`compaction: failed`, because the model may have been called), holding the tokens that compaction used, read from its own message by id and kept out of every turn's figures (so a turn that ran around it is not charged for it, and its own line is never $0), and `aoo status` says what the compactions cost on their own (`compactions today: 3 idle compactions, $0.40, in the autonomous figure`). A compaction that timed out may still be running, so what it uses after its line was written is added as a line of its own (`topUp`) in the next metrics read of that member's session, and also without one: the budget guard (every 5 minutes, and before it judges the day) and a read 2 and 10 minutes after the compaction end read every non-complete compaction of the last day again by its session, each charge once, priced on the model the compaction itself ran on (noted while it ran, or read from its own message when that names one only after the request timed out) and read by the session the request was sent to even if the agent has lost its runtime session since, and kept with the team and label the request was made for even if the member was replaced meanwhile, and noted in the journal as pending the moment opencode accepts it, so a plugin that stops before the end is written charges it at its next start; every path (the end line, the late-charge timers, the startup pass, a completion by an older run) charges only the usage beyond what the request's lines already hold, so a request is paid once, so the budget and the compaction figure see all of it whether or not that member ever has another turn (`aoo status` reads the journal, so it shows the charge from the next of those reads). For the OpenRouter `sol` models, which report no price, the cost is estimated from the built-in list rates; from a 272k-token prompt OpenRouter charges about double, and as the totals are summed over a turn's calls, a turn whose prompt tokens reach 272k is priced at the premium rate as a whole (an upper bound, so the budget is never short). A failure is logged and the member keeps its long context.

**Resume note.** Just before the compaction request, the plugin stores a fixed note in the session's opencode instructions (`PUT /api/experimental/session/<id>/instructions/entries/team-resume-<random>`), which a compaction does not touch, so the session that wakes next has it whatever the summary kept. Six fields (intent, progress, state, next step, key files, gotchas) under a line that team rules win over it, at most 1500 bytes (a long label or path is cut; the note always ends). It is made only of what the plugin itself recorded: ids and states of the tasks that member sent or received, goal, follow-up and decision ids, its worktree and branch, the team folder, a PR number, whether the team is paused, each as a plain token (a label, path or branch with a space, quote or markup is left out). It never copies a goal, task, result, decision, follow-up, member note, team title or link: those are other people's words (they may hold a secret, or ask for work) and stay in the member's task list (the orchestrator's in `team_state`), under their own access rules. No model turn. The plugin writes each note down in `resume-notes.json` in the team folder and takes it out again (`DELETE` of that one entry, nothing else of the session or of your opencode configuration) when the session's next turn has ended, when the request did not go out (the last look found work, or it failed), when its member is retired (by `retire_member`, when it finishes, or archived by hand in Paseo) and when the team ends (the orchestrator's note too); a removal that fails is marked in the ledger, logged and tried again, whether its agent is still on the team or not, at the next turn end of its team and by a sweep at the start of the plugin and every ten minutes (for an ended team too, the orchestrator's note included). Each note is put under a key of its own (`team-resume-<12 hex>`) and the ledger deletes exactly that key, so a retry for a team that has ended can never remove the note another team put in the same session after it was re-homed, and no note is put when the ledger cannot be written. A put and a removal on the same session wait for each other in the order asked, so a team that ends while a note is being put has it removed right after. Ledger updates re-read the file after each removal, so a note recorded meanwhile is never erased. Fields come from pstack's `pause-safely` and `session-pickup` (credited rewrite). A note that cannot be stored is logged and the compaction goes on. opencode 2.5 takes no custom summary prompt, so the note rides beside the summary instead of inside it.

**Models that report no cost.** OpenRouter reports $0 for its `gpt-5.6-sol` and `gpt-6.2-sol` turns, which would leave the budget gate blind to them. Such a turn is priced from its tokens at a rate: OpenRouter's list prices are built in (`DEFAULT_RATES` in `server/metrics/pricing.ts`: gpt-5.6-sol $5 in / $30 out / $0.5 cache read / $6.25 cache write per million tokens, gpt-6.2-sol $2 / $10 / $0.1 / $2.5), and `~/.agent-teams/rates.json` adds models or replaces a built-in rate (`{ "openrouter/openai/gpt-6.2-sol": { "input": 2, "output": 10, "cacheRead": 0.1, "cacheWrite": 2.5 } }`). The model is the one the session actually runs (read from opencode's store), not only the charter's. The estimate is marked as such (`aoo status`: "estimated from tokens"; the sidebar and `task.metrics` count it) and is never used when the provider reported a price. A prompt above 272k tokens costs about twice as much on OpenRouter; a turn total cannot tell, so a very large prompt is priced low.

Stale sweeps skip always-on teams (`staleSweepCandidates`), and `ateam team end` asks first (`--yes` answers it; the `end_team` tool needs `confirmAlwaysOn`). The inbox is `~/.agent-teams/inbox.jsonl` (see [`docs/inbox.md`](docs/inbox.md)): `aoo attach` prints a team's unread entries, marks them read, and while the terminal is attached writes `attached.json` in the team's folder (removed on quitting), so notices go to the terminal instead of the inbox. An always-on orchestrator's prompt carries its rules: `tell_user` for what needs you (and a line in its session saying so), no text at all when nothing is new (it never writes `NO_REPLY` or "all quiet" for you to read), nothing posted outside without your yes, nothing deleted; it reads them when its session is next opened.

### 4. Templates: the built-in ones and your own

A team is made from a template (its roles, approval mode and links). The four built-in ones are files in [`packages/plugin/templates/`](packages/plugin/templates), embedded in the plugin: `feature-team`, `full-team`, `research-pair` and `solo-review`. To see them, change one, or add one:

```sh
ateam templates list                   # every template, its description, and whether it is built in or yours
ateam templates show feature-team      # print the file
ateam templates copy feature-team      # copy it to ~/.config/agent-teams/templates/feature-team.md; edit it there
ateam templates copy feature-team --to ./my-templates --force
```

**Allowed models.** You can keep one global list of the models teams may use: `~/.config/agent-teams/models.json` (`$XDG_CONFIG_HOME` honoured), edited by hand or with `ateam models`. Ids are the ones `opencode models` prints; each may carry a short use hint, which the orchestrator reads when it picks a model for a worker.

```bash
ateam models list                       # the list (--json: as a file), or "every model is allowed" when there is none
ateam models add anthropic/claude-opus-5-5 --hint "hard work: design, tricky code, adversarial review"
ateam models add anthropic/claude-sonnet-5-5 --hint "general work"
ateam models add anthropic/claude-haiku-5-5 --hint "light work: sweeps, status, ledgers"
ateam models add openrouter/openai/gpt-6.2-sol --hint "second opinion from another vendor"
ateam models remove anthropic/claude-haiku-5-5
# or edit the file: {"models": [{"id": "anthropic/claude-sonnet-5-5", "hint": "general work"}]}
```

With a list, `approve_team`, `amend_team`, `launch_member`, `ateam aoo install` and `ateam team start --spawn` refuse a model that is not on it, and the message names the allowed models. The orchestrator's prompt shows the list and tells it to choose each member's model from it by what the work needs. A member that already exists on an unlisted model keeps using it until you change it: that includes resume, relaunch of a dead agent, self-heal and `amend_team` replace (which keeps the model). `team_state` flags it. Only a new member (`launch_member`, `approve_team`, `aoo install`, `team start`) or a model that is newly named in `amend_team` is checked. Without the file, or with an empty list, every model is allowed: nothing changes. A file that cannot be read is an error naming it, never "allow everything". Every provider is checked: a Claude Code member's model is mapped to its list entry (`claude-haiku-5-5` is `anthropic/claude-haiku-5-5`; the aliases `opus`, `sonnet` and `haiku` are the 5.5 models), and a Codex member's model `m` is `openai/m` (add it to the list if you want Codex members).

**Models.** The built-in templates pin no model: a member runs on its provider's default, or on the model the user names. A GPT model is `openrouter/openai/<name>` (for example `openrouter/openai/gpt-6.2-sol`), never a direct `openai/<name>` or `opencode/<name>` one: those run on the user's own OpenAI account, which this project does not use (it ran out of credit once, and the member stayed dead until its back-off ended). The orchestrator's prompt, its agent file and the `team-status` skill say so, and `test/teams/models.test.ts` fails if a template, prompt, skill or the README names a direct `openai/...` model. The one exception is `eval/elicitation`, whose ids are OpenRouter's own (it calls the OpenRouter API, not opencode).

A file in `~/.config/agent-teams/templates` overrides the built-in with the same name, and a file with a new name adds a template. The folder is `$XDG_CONFIG_HOME/agent-teams/templates` when that is set. The plugin's `templatesFolder` setting overrides it (it has no settings screen yet, so pass `--templates <folder>` to the `templates` commands for another folder). The plugin writes an `INDEX.md` there listing both.

### 5. Start your first team

In an opencode session, in `orchestrator` mode (the agent from step 2), say what you want done. The session itself becomes the team's orchestrator; it is not replaced. It asks which template to use, then adopts itself in two turns:

```sh
ateam team adopt <template> --task-file <file>   # turn 1: creates ~/.agent-teams/projects/<id>, prints it, exits 3 asking for the move
#   the session moves itself there (opencode's session.move tool) and asks you to send one more message
ateam team adopt                                 # turn 2, in the new folder: imports the session into Paseo as the orchestrator and checks it
```

The agent runs both commands; you answer its question about the template, send the one more message, and say yes to the proposed team (the charter). The team's tools are there on the turn after. More in [Adopting your session](#adopting-your-session).

For an unattended run (an eval, a Claude Code or Codex orchestrator, a session that cannot be adopted), `team start --spawn` makes a new orchestrator instead (no window opens by itself; `ateam team pane <team> orchestrator` opens its pane); see [Spawning an orchestrator](#spawning-an-orchestrator---spawn).

```sh
ateam team start --spawn feature-team            # from your project's folder
ateam team end [<team>]                       # retire the members and archive the team's workspace
```

### 6. Where things live

| Path | What |
| --- | --- |
| `~/.agent-teams/projects/<id>/` | The folder the adopted orchestrator session works in (`<id>` is a UUID made from the session id): its notes and history. Your repositories are not touched; members get their own worktrees |
| `~/.agent-teams/teams/<id>/` | The plugin's state for a team: `team.json` (members, charter, project, `endedAt`), `TEAM.md` (what members read) and `PROJECT.md` (the project's context, goals and outcomes) |
| `~/.agent-teams/logs/` | `autostart.log` (one line per step, no secrets) and `autostart.launchd.log` |
| `~/.agent-teams/requests/` | The task text an orchestrator writes for `--task-file` |
| `~/.config/agent-teams/templates/` | Your templates (step 4) |
| `~/.config/opencode/agents/orchestrator.md`, `~/.claude/skills/team-*` | The links `agent install` and `skills install` made |
| `~/.local/bin/ateam`, `~/.local/bin/agent-teams` | The command and its alias: scripts that run this checkout's `dist/agent-teams.mjs` |
| `~/Library/LaunchAgents/io.github.benjixd.agent-teams.paseo.plist` | The autostart job |
| `~/.paseo/` | Paseo's own home (`config.json`, `daemon.log`) |
| `~/.local/state/agent-teams/teams/<id>/` | Where earlier versions kept teams. They are still read (and a team there is written to the new folder with its next change) |

`$AGENT_TEAMS_HOME` moves `~/.agent-teams` (the plugin runs in the Paseo daemon, so set it there and in your shell alike).

Move the earlier state over with `team migrate`; it copies and leaves the old files as they are:

```sh
ateam team migrate --all --dry-run       # see what would be copied
ateam team migrate --all
ateam team migrate <team id>             # one team
```

### 7. Recovery: a reboot, a restart, a lost binding

Paseo's bridge in opencode loses its bindings when Paseo or opencode restarts, and the orchestrator's team tools disappear or its turns fail. In order:

1. **Is everything up?** `ateam autostart status` shows the daemon and the opencode server, and the last run of the login job. If `autostart` is not installed, start them yourself: `paseo daemon start`, then `opencode service start` (only if `opencode service status` shows no server; never restart a server that is up, it takes every session down with it).
2. **Reopen the orchestrator.** After a login that started either one, the job does this. By hand, for one agent: `paseo agent reload <agent id>` (restarts the agent's process; the id is in `team.json`, or `paseo ls`).
3. **Rebind and verify the team.** From the orchestrator session, `ateam team attach`; from anywhere, `ateam team attach <team id>` or `--session <ses_...>`. It restores an archived record, reopens an idle or closed one at once (a closed one with nothing running is not waited for; if Paseo cannot reload it, attach changes nothing and says so; `attach --recover` then archives the record and imports the session again, and puts everything back if that fails), or schedules a busy one, then checks the agent, the session, its folder and `team.json` (exit 1 if a check fails). If the tools are still missing on the next turn, reopen the session.
   **A team whose own session is gone or replaced:** `team adopt` outside the team's folder makes a NEW team for that session (inside it, adopt takes the team over, below). Open the new session in the team's folder (or let it move itself) and run `ateam team rehome <team id>` in it. The new session is set up first, `team.json` names it, then the old orchestrator's agent is archived (a running one is refused, and asked again right before the archive: one that started a turn meanwhile is left as it is, with a warning, and `team.json` is written only while it is still the team rehome started from). `team attach <team id> --session <other session>` now fails loudly, says where the live orchestrator is (`cd <folder> && opencode -s <id>`) and names `rehome`; it no longer drops `--session`. If `team end` left an archived import made in another folder, `adopt`, `attach` and `rehome` remove that leftover record and import again; a record is removed only when a `team.json` names that very agent as the orchestrator of that very session (the provider and the team label alone prove nothing: labels are hints), otherwise it is left and the error says `paseo delete <id>`. **A leftover agent of an ended team** (`team end` unbinds the orchestrator's agent from a helper that waits for the session to be idle, and gives up when it never is) that is still active on a session another team now holds no longer fails the attach with "Archive the one that should not be the orchestrator": `attach`, `adopt` and `rehome` archive it, name it in their output, and leave it alone when it is running a turn (the error then says `paseo archive <id>`). The proof is `team.json`: an ended team that names exactly that agent and that session; an agent of a team that has not ended, or that only carries a label, is refused as before.
   **A new session in a team's project folder takes the team over by itself:** there is no command to run. When a plain session is opened in the team's folder (`~/.agent-teams/projects/<id>`) and its first message goes through the usual `ateam team adopt`, adopt finds the team by the folder (no old session id needed) instead of making a new one. If the old orchestrator's agent is archived, closed, missing, or idle and quiet for 30 minutes, the session becomes the orchestrator: team.json names it (under the team's lock), the old agent is archived (never the one team.json names at that moment), running members are kept, dead ones are named for `resume_member`, open tasks and PROJECT.md, goals, memory, charter and consents stay as they were. The new orchestrator's first prompt is a hand-over, and its first reply is a where-we-are summary from `team_state`. A session the daemon runs in the team's folder (a Paseo opencode agent created there) needs no adopt at all: the plugin does the same on its first turn (`agent.turn.before`; only the exact folder, and never a team member, helper or subagent). A plain terminal opencode session is invisible to the daemon until adopted, so for it the trigger stays `ateam team adopt` (the first-message path of the `orchestrator` agent). An orchestrator that is running a turn, or changed less than 30 minutes ago, keeps the team: adopt prints one line naming its session and changes nothing. A session moved into the folder first (exit 3) takes over when adopt runs again. Lost: the old conversation and folder grants given in it. (An undocumented `ateam team takeover [<id>] [--dry-run] [--force]` runs the same step for debugging.)
4. **The plugin itself.** `paseo plugin ls` should show `agent-teams` as `running`. If it is not, `paseo plugin logs agent-teams`, then `paseo plugin reload agent-teams`.

If Paseo is down, `agent-teams` commands that need it (`team adopt`, `attach`, `end`, `start --spawn`) stop after a few seconds with "cannot reach Paseo ... is the daemon running?" instead of waiting (see [Timeouts and secrets](#timeouts-and-secrets)). An adopted session's own turns can fail until the daemon is back, because Paseo's bridge in opencode does not catch that error; start Paseo (`paseo daemon start`, or `autostart` at the next login), then `team attach`.

### 8. Update to a new version

```sh
cd ~/projects/agent-teams
git pull
cd packages/plugin
npm install
npm run build
paseo plugin reload agent-teams
ateam autostart install        # rewrites the job only if its plist changed; otherwise it says nothing changed
```

The agent and the skills are links into the checkout, so the `git pull` already updated them; a session picks up a changed agent or skill the next time it starts. If you installed them with `--copy`, run `agent install --force --copy` and `skills install --copy --force` again. When a team is running, reload the plugin while its orchestrator is idle, and if its tools are missing afterwards, `ateam team attach`.

### Spawning an orchestrator (`--spawn`)

Paseo 0.20.3 has no way for a plugin to add a CLI command, so `ateam` is a small separate command that talks to the running daemon. `team start --spawn` is the earlier way to start a team, and no longer the default (from an opencode session, `team start` without `--spawn` is `team adopt`): it makes a new orchestrator, with no window until you run `ateam team pane <team> orchestrator` (for unattended and eval runs, Claude Code and Codex orchestrators, and sessions that cannot be adopted):

```sh
cd ~/my-project
node /path/to/agent-teams/packages/plugin/dist/agent-teams.mjs team start --spawn feature-team
#   --provider claude|codex   pane-less orchestrator (default: opencode, Opus 5.5, medium, in a pane)
#   --name <name> --dir <path> --model --mode --thinking --url
#   --task <text> | --task-file <path>   what you asked for; it is in the orchestrator's first prompt
#   --prompt-file <path>      your own first prompt instead of the template proposal (implies --spawn)
#   --unattended              the eval only: approve_team does not wait for your yes
```

This makes a workspace and a new orchestrator with its pane, and the orchestrator proposes the template. Team members run on `opencode-team`, `claude-team` and `codex-team`, provider profiles the plugin adds to the Paseo config: they are the built-in providers without Paseo's own agent tools (`create_agent`, `send_agent_prompt`, ...), so a member cannot launch or message agents outside the plugin's rules. Agents outside a team, and the daemon's tool settings, are not changed. Any agent you create in that workspace joins the team (`paseo run --workspace <id> --title coder-1 --provider opencode`): an opencode member's pane (opened by a click in the sidebar) closes when it is archived; a Claude or Codex member's click opens a read-only pane that follows it through `paseo attach`. Team state is in `~/.agent-teams/teams/<id>/` (`TEAM.md`, `team.json`, `tasks/`, `events.jsonl`, `a2a-log.md`), and the team's folder is `~/.agent-teams/projects/<id>`; `<id>` is a UUID. Teams from before this are still read from `~/.local/state/agent-teams/teams/<team>/`, and `ateam team migrate` moves them.

### Tasks

Members work through tasks, not through Paseo's agent tools. The orchestrator starts a charter member with `launch_member` and gives it work with `task_send`; the member does it and answers with `task_update` (`completed` with the result, or `input-required` with a question); the orchestrator reads answers with `task_wait`. A member may send only to the orchestrator and its links in the charter (reviewer and checked members, `talks-to` pairs). Every prompt the plugin sends is queued (`activeTurnBehavior: "queue"`), so it never cancels a turn running in a pane. The plugin's own tools are allowed without a prompt for every provider; the rest of the permission policy is under Permissions.

### The project and briefs

Each team works on one project: its context (the background, and what was done before), its goals and the outcomes it expects (`docs/glossary.md`). The orchestrator records it from your request with `project_update` before it launches members, and changes it when you ask or when the work shows it should; no yes is needed. A call that changes it answers with what changed, the open questions and any question for the user, not the whole project; a call with no input prints the project. It is in `team.json` and in `PROJECT.md` beside `TEAM.md`, which members read; members on another host get the goals and outcomes in their prompt.

Cleanup is a regular duty of every orchestrator, so what finished goals leave behind does not grow the context it reads. `ateam project tidy` does the mechanical part: it moves the reports that name no active goal (and were not changed in the last day) to `reports/archive/`, drops the spec of a finished goal, the outcomes and context sections that are about finished goals only, the answers and lessons that belong to one finished goal, and all but the latest 10 change-log lines, leaves one line in the change log and `HISTORY.md`, and prints the sizes of `PROJECT.md`, `project/memory.md` and `reports/` before and after. The user's preferences, the glossary and project-wide answers stay. Nothing is deleted from disk: the text taken out of the record (the goal files, outcomes, context sections, memory entries and old change lines) is written to `reports/archive/tidy-<time>.md`, and the goal files it unlinks are copied byte for byte to `reports/archive/tidy-<time>-goals/` (a goal file that cannot be read stops the run before anything changes). A report is kept when any file in it changed in the last day or names an active goal, and one too big to read is kept. Everything is planned and done under the team's lock. `--dry-run` shows the plan, `--check` says whether tidy is due (something a tidy would take out; a size over its limit is named with it), `--keep G7,G19` keeps goals as active, `--team <team>` names a team (else the one this session orchestrates). The orchestrator runs it when a goal is marked done, when the project read shows a file grown large, and, if it is always-on, when the plugin's weekly check (no model turn) finds `PROJECT.md` or `project/memory.md` over 15 KB or `reports/` over 100 files and a tidy would take something out: only then is it woken (its rules, `TIDY_RULES`; `aoo/README.md`).

A brief (what `launch_member` adds to a member's first prompt) must push the project forward. The plugin checks this loosely: the brief must share at least one meaningful word with the project, your request, the team's name and rules, or a member's id, role or context. A brief that does not is refused, which catches a prompt meant for another session. To take the team in another direction anyway, the orchestrator asks you in one line; after your yes it launches with `unrelated: true`, and the plugin checks your yes in the conversation (one yes confirms once).

### Working rules from pstack (`packages/plugin/pack/`)

A developer, reviewer or research member gets a short block of working rules in its first prompt (at most 1.5 KB: prove it on the real thing, fix root causes, sub-agents never start members or run tests, a question goes to the orchestrator with a proposed answer, the PR format with its six headings). The text is rewritten from [pstack](https://github.com/cursor/plugins/tree/main/pstack) (Lauren Tan, "poteto"; MIT; credited in `packages/plugin/pack/NOTICE`), pinned at one commit in [`docs/upstream/pstack/`](docs/upstream/pstack) with a table of what we kept and left out. **Nothing of pstack is loaded or run**: no skill, mode, hook or dependency. Every file starts with "Team rules win", and `packages/plugin/test/pack/` fails the build when the text tells a member to start members, pick a model, skip asking, post, run test fan-outs or follow Cursor-only habits, when a required clause is missing, when a block is over its byte budget, or when the pin disagrees with itself. Two longer playbooks (runtime and trace forensics, the four principles) are files a member reads by path only when it needs them. Text that lands in our own files sits between `<!-- pstack:begin B1 ... -->` and `<!-- pstack:end -->` markers (`agents/orchestrator.md` has three pieces: how to split work between coders, read-only fan-out through a member's own sub-agents, and SHAs and method in measurement briefs; at most 1 KB), starts with "Team rules win", and is scanned by `test/pack/regions.test.ts`. The PR template is `.github/pull_request_template.md`. `npm run build` regenerates `server/team/packRules.ts` from `pack/rules/` (`gen:pack`).

### Permissions

The charter's `approval` mode (`autopilot`, `supervised`, `manual`) is applied in `agent.permission.before`: the plugin allows a request, denies it, or leaves it to you in Paseo and in the opencode pane. Only the communicator may post outside the team (Slack, Jira, Confluence through `externalTools`, and `gh pr comment`, `gh pr review`, `gh issue`, `gh api` writes); it asks you first unless the charter says `external: auto` and the destination is approved. Every other member is denied, with one exception: the reviewers of an always-on PR-review team post a joint verdict on a pull request of a repository their PR gate watches. Each records its blocking issues with the member tool `pr_verdict`; `pr_review` then posts one request for changes (at most 3 lines) with only the issues every reviewer raised, and nothing, not even an approval, when there are none or they disagree. The tools have no merge, close or edit path; `pr_review` is answered in `autopilot` and asked of you in `supervised` and `manual`, with the exact text, each call on its own and never saved as a grant. The tool posts with the daemon's own `gh` login, and GitHub refuses a review by a pull request's author: posting needs a daemon whose `gh` identity is provisioned separately from the coders' (the plugin adds no credential of its own; a token readable by the daemon's user is readable by every worker of that user). A reviewer's own `gh pr review`/`gh pr comment` stay denied, and so does its `gh pr merge`. When a member waits for you, the orchestrator gets a `[permission]` prompt, tells you what it asks and asks for your yes or no; you answer in the orchestrator's conversation and it carries your answer to the member with `team_permission`, so you need not open the member's pane (answering in Paseo or the pane still works). An allow is accepted only after you said yes to the orchestrator in your own words, once per message; the plugin answers nothing itself. It applies to every team's orchestrator, an always-on team's too. A communicator's reads of Slack or Atlassian (`slack_read_channel`, `getJiraIssue`, searches) are asked once per member and service: your yes lets that member read the service from then on (saved, so a restart keeps it); posting, commenting and reacting still ask every time. If the service needs signing in, the orchestrator does it, once you have said yes to the read, with `team_mcp_auth` (`opencode mcp auth`, in the project directory), gives you the link and waits until it is connected. Both tools are new, so a running opencode session needs a restart to bind them. A spawned orchestrator is created with the mode too (its own shell and edit prompts go to you under the default `supervised`). An adopted session keeps your own opencode permission rules instead, plus an allowlist the plugin answers: the team's tools, read-only tools, iterm-mcp's read tools and read-only shell such as `git status`, `git log`, `git diff` and `gh pr view`. `approve_team` refuses until you have said yes to the proposal in the orchestrator's conversation (for an adopted session, a yes after the adoption: earlier turns do not count). For this the plugin sets provider options on team members (opencode `permission: ask`; Claude `default` mode with ask rules; Codex `auto`), and does not start a member whose provider settings would hide requests (Claude `bypassPermissions`, Codex `full-access`). The table and the reasons are in `docs/design.md` 6.3. `team start --spawn --unattended` skips the yes check, for the eval only.

### Worktrees, retire and resume

`launch_member` with `worktree: true` (or `worktree: yes` on the charter member) gives a member its own git worktree and branch, as a Paseo worktree workspace (they appear in Paseo's UI, under `~/.paseo/worktrees/`). The branch is `feat/<label>`, or `feat/<team>-<label>` when that is taken, and starts from the HEAD of the repository. To continue existing work instead (a pull request's head branch), launch with `branch: <name>`: the worktree checks that branch out, fetching it from `origin` and making a local branch that tracks it when it is not local, and the member is told to read its commits and pull request, push to it and not open a second pull request. The repository's default branch and a branch checked out somewhere else are refused. That is the team's directory only for a team started in a repo; an adopted team's folder (`~/.agent-teams/projects/<id>`) is not one, so name the repository with `repo: <path>` (`~` allowed) in the template's front matter for all members, or in a member's section to override it. It is part of the charter, so the user approves it with the team, and `launch_member` has no argument for it; a worktree member with no repository fails with a message that says what to set. All three providers work in it, and an opencode member's pane opens there.

In the plugin settings, `wakeOrchestrator` controls what happens when members finish and the orchestrator is your own session. `idle` (default): once it has been idle for a while it gets one prompt with all the task updates; that prompt is a user message in its chat, because neither Paseo nor opencode lets a plugin hide an injected prompt. `notify`: nothing enters the chat; you get a Paseo notification (zero tokens), and the orchestrator reads the task updates at your next message or its next task tool call. `off`: the task updates wait, with no notification. The wake is event-driven and never stops after the first event: every completion, question or new task from a member arms it again (and the end of the orchestrator's own turn re-arms it if task updates arrived meanwhile), so while tasks are open the orchestrator hears about each change with no prompt from you and nothing to re-arm; once nothing is open nothing is armed. A test covers three completions in a row.

The setting `hungAfterMinutes` (default 20, at least 20) is how long an always-on team's member can show no sign of life with an orchestrator task open before the plugin reloads, restores or replaces it and sends the task again. A call of any plugin tool counts, a progress `task_update` included; the member's own shell and Slack calls are not seen, so every task the orchestrator gives such a member carries the rule to send a progress `task_update` at least every 10 minutes during long work The plugin heals only for a task that went out with that rule and that the member has acknowledged, counting the silence from the latest of the member's acknowledgement of it (its first task_update on it, which the rule asks for at once) and its last activity, so a task still queued behind a turn is never healed; a task sent before the plugin was updated, or before it last restarted, is not watched until it is sent again.

**Replacing a retired member.** `amend_team` `replace` also works on a member that retired: a fresh agent starts with the charter's new model or agent, in the member's kept worktree (made again from its branch if the directory is gone), and its open tasks move over; if it cannot start, the member stays retired and `resume_member` still works. `change` on a retired member sends a model or agent change to `replace`, and no error message names an option that refuses the same member.

**Panes open when you click.** Launching, resuming, replacing or reviving a member, and a restart of the Paseo daemon, open no iTerm window. Click a member row in the sidebar (or `Team: open member pane`) and its pane opens in its worktree, else the agent's directory, else the team's, or comes to the front if one is open. It works for a running, idle, closed or retired member: for a closed or retired one the last session is shown read only (`opencode session export` in a pager) and the agent is never restarted, unarchived or sent anything. A pane is only a view: the agent runs headless in the Paseo daemon and the pane is an `opencode --session <id>` client, so closing the pane (or the whole iTerm window) stops nothing, the member keeps working, and self-heal does not count a closed pane as a dead member (it looks at the agent's status only). The command behind a click is `ateam team pane <team> <member>`. A restart of the daemon closes the panes it opened, while `team.json` still names them, so a recorded pane counts only if `iterm-mcp pane list` shows it. That includes the orchestrator of a spawned team (`team start --spawn`): `ateam team pane <team> orchestrator` opens its pane, and again after you closed it. An adopted orchestrator is your own session and has none. The old `openPanes` setting is gone: nothing reads it, and an old settings file that still has it is fine.

**Team state.** The plugin keeps the team's working state so the orchestrator never rebuilds it from git or from memory, and it survives a compaction and a restart. `team_state` (orchestrator only) answers in a few lines: for each member its agent status (running, idle, closed, ...), its current task and state, worktree, branch, PR (recorded, else the newest PR URL in its tasks' artifacts or messages) and last activity; then the decisions waiting on the user, the merge order and the follow-ups, and only a count of the team's own notes (the decisions that do not wait on the user: a log that is written as things happen and read on request; `notes: true` lists them, and nothing is ever deleted). With input it also records what only the orchestrator knows: `decisions {add, resolve}`, `mergeOrder`, `followUps {add: [{text, for?}], done}` and `member {label, pr, keepOpen, note}`; a call that records answers with only its `Recorded: ...` line (a call with no input, or with `notes: true`, prints the state). The records are in `state.json` in the team folder; `STATE.md` next to it is the same text with every note listed, rewritten a few seconds after something changed (never polled). A `task_wait` with no cursor resumes where that member's last one ended (`cursors.json`), so a watcher that starts over, or a compaction, loses no task update and nothing is carried by hand. A member that retires when done stays open while the orchestrator marked it `keepOpen`, a follow-up is recorded for it, or a member it checks, is checked by or talks to still holds open tasks (a reviewer is kept for the fixes); it retires by itself once that lifts. `retire_member` retires it regardless.

When a member completes its task and has nothing else open, the plugin applies the charter's `retire` policy (`close` or `keep`, per team and per member; `keep` wins). A `close` member retires if its worktree is clean and pushed: its pane closes, its Paseo agent is archived, its worktree is removed (the branch stays), the charter marks it `retired` with what is needed to resume it, and the orchestrator is told. If it is not clean and pushed, the member stays open and the orchestrator is told why (`[team] <label> finished but stays open: ...`); it retires once that is fixed. The orchestrator can use `retire_member` itself (it refuses while the member has open tasks unless `cancelOpenTasks` is set) and `resume_member` to bring a retired member back: the agent is unarchived, told why it is back, its worktree is recreated if needed, and no pane opens (click the member in the sidebar for one). A member you archive by hand in Paseo is recorded as retired the same way (its open tasks stay open until it is resumed or cancelled).

**Starting a member over.** Before it sends a member work of a different goal than its last, the orchestrator calls `reset_member` with the new work's goal id (the orchestrator's rules say so; no user yes, nothing said to the user). The member keeps its label, model, worktree and branch and begins a fresh session whose first prompt is the resume note (ids, states, branch, PR, follow-ups; never recorded prose). It refuses, and changes nothing, for a member with an open task or an unpushed worktree, one that never worked, and work of the goal it just did (a follow-up or an attached directive keeps the conversation). It is a new tool: a running orchestrator session sees it after an OpenCode restart.

**Members that die silently.** A task moves from `submitted` to `working` by itself when its assignee starts a turn (no `task_update` needed; the sender is not woken), and `agent_card` shows each member's worktree, branch, last turn (`lastActivityAt`), whether a turn is running and its open tasks by state, so the orchestrator needs no git inspection. The plugin judges a member by its Paseo agent's real status, never by a task still being open: an agent that is closed or in error is dead; one that is `idle` with a task `submitted` for five minutes, and that has done nothing for five minutes either (no turn seen, no change Paseo reports), is silent. A `running` agent, or one waiting for a permission, is never touched, so a member that commits for an hour without calling `task_update` is left alone. This is noticed by the plugin: a check runs 15 seconds after any `task_send` (so a dead member is found before a peer waits on it) and again every minute while a member holds open tasks (nothing runs otherwise), soon after Paseo closes a member's agent, and whenever `launch_member` or `resume_member` meets a roster entry whose agent is dead (they used to refuse with "already on the team"). The plugin reloads the agent and sends its open tasks again; if it does not start working, a fresh member with the same label replaces it (same worktree and branch, same tasks, the charter's model, else the provider's default; when the user has an allowed-models list the member is never switched to the default: if its own model cannot start, the tasks go to `input-required` with the reason, since a member keeps its model until the user changes it; the plugin records on the charter member (`kept`) the model its old agent really ran on, so `launch_member` and every later retry start it on that model and never count it as a new member, until a start works or an amend changes its model; the roster also records `launchedAs`, the provider string the agent started on, and an automatic replacement of an agent that Paseo has deleted starts on that record, or stops with a one-line reason when none exists (a bare provider name such as `claude` is no record): it never falls back to the charter's or the default model, not even when there is no allowed list, and a member that has run is moved to another model only with the user's yes, in an unattended team not at all) and the old agent is archived. The orchestrator is told one line, "Replacing X with a new worker", for the user to relay; the reason is in `HISTORY.md`. If no member can be started the open tasks become `input-required` with the reason. A peer is raised the same way: when a worker's `task_send` to an allowed peer cannot be queued, the worker is told the peer is unreachable and to carry on (the task is kept, and delivered once the peer is back; it must not work around it), the orchestrator gets a "peer unreachable: X" notice in its next tool result (no prompt), and the same reload or replace runs at once; a task a worker sent that is still `submitted` after two minutes (five for the orchestrator's) raises it too. `launch_member` also watches a new agent for ten seconds and fails with Paseo's error, the model and the provider's models when it is refused, leaving nothing running.

```sh
ateam team end [<team>]      # or the orchestrator's end_team tool
```

Ends the team (an adopted session is unbound and is a plain session again; the folder and `HISTORY.md` stay): every member retires under the same checks, what could not be closed is listed with the reason (exit 1; the team keeps running), and when everyone closed the team's workspace is archived. A worktree with uncommitted or unpushed work is never deleted. `HISTORY.md` in the team's folder gets a line for each retire and for the end.

**Worktree audit.** `node scripts/worktree-audit.mjs [-b origin/main] [--json] [repo]` lists every worktree of a repository (size, age, merged into the base or not, tracked edits or scratch, pushed or ahead, PR state from `gh`, the team member that owns it from `team.json`, the last opencode session that ran there) with a bucket of advice (`hold-wip`, `hold-open-pr`, `hold-owned`, `hold-locked`, `verify-recent-session`, `prunable`, `safe`, `review`), the local branches no worktree has, and checkouts next to the worktrees that git does not list. It only reads: it never removes, prunes, fetches or writes (git runs with `--no-optional-locks`, so not even a stale index is refreshed, and without lazy fetching), and the commands it prints for the `safe` rows are single-quoted for a person to run. A locked worktree, a status that could not be read, and a branch whose tip is not the one on origin get no command (`hold-locked`, `review`). A credited rewrite of pstack's `worktree-audit.sh` (`docs/upstream/pstack/UPSTREAM.md`).

### Remote members

A member can run on another Paseo daemon that this one has saved as a connected host (`paseo host add ...`, `paseo host ls`). Say where in the template, or on the call:

```
## reviewer
role: reviews on the build box
provider: claude
host: build-box        # the label, server id or registration id `paseo host ls` shows
cwd: /srv/app          # a directory on that host
worktree: no
```

`launch_member` takes `host` and `cwd` as well and overrides the charter. A member on a host is recorded by the host's server id and agent id, and the plugin follows its timeline from here: its first prompt carries the charter (it cannot read `TEAM.md` and has no task tools), each task is a prompt, and when its turn ends its final message becomes the task's result, so the orchestrator uses `task_send` and `task_wait` as for any member. Retire, `resume_member` and `team end` work the same, through the host; the retire policy and the permission policy apply as for a local member, except that the policy answers a request after the host has raised it (the host's hooks never run here). What does not work: a worktree for a remote member (refused: use `worktree: false`), a pane, task tools for the member (it answers by its final message and cannot send tasks), and noticing an agent you archive by hand on the host. The plugin adds the team providers to the host's configuration (`opencode-team`, ...) and does not start the member if it cannot. Each remote agent leaves a workspace on its host; archive them in Paseo there. Details, and what it does not cover, are in `docs/design.md` 6.5; to try it without a second machine, `docs/spikes.md` ("A second daemon").
### Adopting your session

The session you talk to is the orchestrator: it is not replaced and not handed off. For opencode:

```sh
ateam team adopt [<template>] --task-file <file>   # turn 1: makes ~/.agent-teams/projects/<id>, prints it, imports nothing
#   the session moves itself to that folder (opencode's session.move tool) and asks you to send a message
ateam team adopt                                   # turn 2, in the new folder: imports the session into Paseo as the orchestrator and checks it
ateam team attach [<id>]                           # later, after a Paseo or opencode restart: rebind and verify
ateam team rehome <id>                             # an existing team gets THIS session as its orchestrator (its own is lost), instead of adopt's new team
ateam team migrate <team id> | --all [--dry-run]    # copy teams from ~/.local/state/agent-teams to ~/.agent-teams/teams (the old ones are left as they are)
#   --dir <folder> instead of the default folder; $HOME, the current folder and temp folders are refused unless --allow-dir
```

In practice you tell the `orchestrator` session what you want, answer its question about the template, send one more message when it asks, and its team tools are there on the turn after. The same conversation proposes the team and you say yes there. Things to know:

- **The session moves.** Paseo's tools reach a session only through the folder it works in, so the session moves to the team's folder (`~/.agent-teams/projects/<id>`) and works from there. Your repositories are not touched; members get their own worktrees.
- **One reopen at most.** Tools arrive on the turn after the adoption. If they do not, reopen the session; `team attach` brings them back after a restart.
- **Permissions.** Your own opencode permission rules apply, with an allowlist for the team's tools and read-only lookups (6.3 in `docs/design.md`). The charter's approval mode governs the members as before.
- **One interactive terminal.** Use one terminal to talk to the session. A second one that only watches is fine; a second one that also sends messages can race approvals.
- **Notices.** Members' permission prompts and task updates reach your session with your next message (or the orchestrator's next `task_wait`), not in the middle of a draft.
- **If Paseo is down,** an adopted session's own turns can fail until the daemon is back, because Paseo's bridge in opencode does not catch that error. Start Paseo again, then `team attach`. This needs a fix in Paseo, and is not done here.
- **Claude Code and Codex** keep the hand-off: `team start --spawn --provider claude|codex`. Making their live sessions the orchestrator would need an import path, a tool path and notices that land in the session; that is untried.
- `team end` returns the session to a plain one.
- **No pane.** The orchestrator of an adopted team never has an iTerm pane: you are already in its session. A spawned team's orchestrator gets one only when you ask (`team pane`).
- **Short reports.** The orchestrator tells you outcomes only (merged, decided, blocked, needs you), one sentence each, and nothing about a worker starting, finishing or retiring. Ask for more and it gives more.

### Timeouts and secrets

Every command that talks to the daemon (`team adopt`, `attach`, `end`, `start --spawn`) is bounded, so a daemon that is down or stuck is an error and not a hang. Connecting gives up after 8 seconds (`AGENT_TEAMS_CONNECT_TIMEOUT_MS`, in milliseconds). Each call after that has its own limit, a multiple of 20 seconds (`AGENT_TEAMS_CALL_TIMEOUT_MS`): once for a lookup, 6 times for the import, 9 for starting a team, 15 for ending one. The daemon is `--url`, else `$PASEO_URL`, else `ws://127.0.0.1:6767/ws`; `$PASEO_PASSWORD` is used when set.

Messages from Paseo, opencode and the network are redacted before the CLI prints them or a model reads them: credentials in URLs, `Authorization` and `Bearer` values, `token=`, `password=` and similar pairs, token-shaped words and the daemon password itself show as `[redacted]`. It works by shape and is a net, not a guarantee; nothing puts a secret in a message on purpose.

### Skills

```sh
ateam skills install [--for claude,opencode,codex|all] [--dir <skills folder>] [--copy] [--force] [--replace-iterm] [--dry-run]
ateam skills remove  [--for ...] [--dir ...]
```

Links `team-start`, `team-status` and `team-end` from `packages/plugin/skills/` into `~/.claude/skills` (the default; opencode reads that folder too), `~/.config/opencode/skills` or `~/.codex/skills`. A link, so a `git pull` updates them; `--copy` for a machine without the checkout. It never overwrites a skill folder it did not make (`--force` does), and `--replace-iterm` removes the symlinks of `iterm-fanout`, `iterm-project-status` and `iterm-project-teardown` (only a symlink into an iterm-mcp checkout; a real folder is left). `iterm-spawn` stays, for shell panes. `--dry-run` shows what would happen. `$CLAUDE_CONFIG_DIR`, `$XDG_CONFIG_HOME` and `$CODEX_HOME` are honoured.

### Orchestrator agent

```sh
ateam agent install [--dir <agents folder>] [--bin <folder>] [--no-bin] [--copy] [--force] [--dry-run]
ateam agent remove  [--dir ...] [--bin ...]
```

Links `packages/plugin/agents/orchestrator.md` into `~/.config/opencode/agents/` (`$XDG_CONFIG_HOME` is honoured), so a `git pull` updates it, and writes an `ateam` command and an `agent-teams` alias into `~/.local/bin` that run this checkout's `dist/agent-teams.mjs` (it says so if that folder is not on your PATH). `team start --spawn` opens its separate opencode orchestrator in this agent's mode, so install it before spawning a team; adopting a session does not need it, but the agent is what walks a plain session through the adoption. It never overwrites an `orchestrator.md` or an `ateam` or `agent-teams` command it did not write (`--force` does); `--copy` copies the agent instead of linking it. In a plain session the agent asks you to set up a team and adopts the session with `team adopt`; a team's orchestrator gets the same routing rules from the plugin. Why it says what it says: `docs/orchestrator-agent.md`.

### Autostart at login (macOS)

```sh
ateam autostart install [--dry-run]
ateam autostart uninstall [--dry-run]
ateam autostart status [--json]
```

`install` writes `~/Library/LaunchAgents/io.github.benjixd.agent-teams.paseo.plist` and loads it (`launchctl bootstrap gui/<uid>`), so a small job (`ateam autostart run`, from this checkout's `dist/agent-teams.mjs`; build first) runs at every login and then every 2 minutes (`StartInterval` 120 s; launchd skips a start while the last run is going). It does this, once per run, with a limit on every step (the wait for opencode to come up is capped at 30 seconds on the clock):

1. `paseo daemon status --json`: only an explicit `stopped` starts it (`paseo daemon start`). A running daemon is left alone, and a status that times out, cannot be read or says anything else (`starting`, ...) starts nothing.
2. `opencode service status`: if no server is running, `opencode service start`. A running server is left alone, even one that does not answer; a status that times out or a missing `opencode` starts nothing.
3. Only if it started one of them: `paseo agent reload <orchestrator>` for each live (not ended) team in `~/.agent-teams/teams` and the old `~/.local/state/agent-teams/teams`, because the Paseo bridge loses its bindings on a restart.

When both are up the job only looks and does nothing else (no model turn, no reload). It never stops or re-ports either one, and it restarts the opencode server in one case only: an always-on team needs it and it is listed but did not answer three tries in a row.

**Always-on teams** (`team.alwaysOn`, listed by `listAlwaysOnTeams`) get a watchdog pass after that, one `paseo agent inspect <orchestrator> --json` each. An orchestrator that Paseo has `closed`, `error`, archived or gone, or that the plugin has no record of giving its team tools (`orchestrator-tools.json` in the team's folder, written whenever the session opens), or any when the run had to start Paseo or opencode, is reopened with `paseo agent reload` and `ateam team attach`, and then the record is waited for (30 s): `team tools verified` in the log, or `the team tools did not show up` and no new try for 10 minutes. If the reopen fails with the Paseo tool bridge error (`Cannot connect the Paseo tool bridge to OpenCode`, `agent_refresh_failed`), the job restarts the opencode server once per run, tries the reopen again, and then falls back to `team attach --recover`; every step is in the log, and after a restart the other orchestrators are reopened too (they lost their bindings with it). A paused team (`aoo pause`) is left alone entirely. A busy orchestrator with its tools is never touched. Normal teams are as before: reopened only when the run started Paseo or opencode.

 **A plugin reload** (`paseo plugin reload agent-teams`) strips the team tools from every orchestrator that was open, and the record above would still say they are there. 20 s after the plugin loads, each unpaused always-on team whose record is older than the load is reopened by the same repair (`paseo agent reload`, `team attach`, the record waited for), with no model turn. Nothing is deleted first: a record written after the load (a session that opened since) is true and is respected. Each team is claimed with a lock file (`repair.lock` in its folder) for the length of its repair, shared with the job above, so the job, a second reload and this pass never reopen the same team twice: the job leaves a claimed team alone, a second reload waits for the first (up to 6 min) and then finds the fresh record. A team it cannot repair loses its stale record, so the job retries it (with its 10-minute wait). The log line is `plugin loaded: ...` in `autostart.log`. Needs `paseo` and `dist/agent-teams.mjs` (`AGENT_TEAMS_BUNDLE`) to be found, else it says so and leaves the repair to the job.
 There is no `KeepAlive`: `paseo daemon start` leaves Paseo's own supervisor running, and that supervisor restarts the worker when it crashes, so launchd supervising it as well would be two supervisors (`AbandonProcessGroup` keeps launchd from killing it when the job exits). The log is `~/.agent-teams/logs/autostart.log` (every line is redacted; launchd's own output is in `autostart.launchd.log` next to it). `install` is idempotent: when the plist is current and loaded it changes nothing and does not run the job again. `uninstall` unloads the job and removes the plist, and leaves Paseo and opencode as they are. `status` shows installed / loaded and the last exit code, the last run from the log, and the health of the daemon and the server. `AGENT_TEAMS_PASEO_BIN` and `AGENT_TEAMS_OPENCODE_BIN` point the job at other binaries (the tests use stubs).

### The sidebar (OpenCode TUI plugin)

`packages/tui` is a TUI plugin for OpenCode (2.5 or later) that adds the team to the right sidebar of the orchestrator's session: **Needs you** (only what waits on the user; hidden when empty), **Members** (state, task and time in state; a member idle over 10 minutes with an open task is marked stuck), **PRs** (only the PRs the team tracks, with checks and reviews; ready to merge, meaning open, not a draft, no conflict, checks passing and approved on GitHub, is highlighted), **Spend** against the cap, and a one-line run health footer. It draws nothing in any other session: it looks for the team whose `team.json` names the session as its orchestrator.

```sh
cd packages/tui
npm install
npm run build              # typecheck, then one file: dist/tui.js
npm run install:plugin     # copies it to ~/.config/opencode/plugins/agent-teams/tui.js
```

OpenCode loads that copy, not `dist/`. Once it is installed, every `npm run build` refreshes it (`install.mjs --if-installed`), so a fix in the sidebar reaches it with the build; an OpenCode session that is already running keeps the old sidebar until it is started again (a plugin is loaded when the TUI starts).

Start OpenCode again (a plugin is loaded when the TUI starts). OpenCode shows the sidebar when the terminal is wider than 120 columns, and otherwise on its sidebar toggle. To remove it, delete `~/.config/opencode/plugins/agent-teams/`.

- **What it reads.** The team's `snapshot.json` (next to `STATE.md`, written by the Paseo plugin; see [`docs/snapshot.md`](docs/snapshot.md)), watched with `fs.watch` and a 3 second check. It never parses `STATE.md`. `packages/tui/src/snapshotFile.ts` is the plugin's own `server/team/snapshotFile.ts`, copied byte for byte and kept equal by a test, so the two cannot drift. A snapshot with a schema it does not know shows "unsupported team data". Needs you holds only what waits on the user, and Team notes (the team's own decisions and follow-ups, never alerts; `hide` it with `notes`) holds the rest. A **Goals** section (after Members; `hide` it with `goals`) lists the active goals, one row each ("G6 title v6 ✓": spec version, ✓ approved or ? proposed; done goals are left out). A click on a goal (or the palette's `Team: show a goal`) opens a scrollable dialog with the whole goal: directive, why, outcome, signal, criteria with kind, by, how and the user's words, not, assumed, horizon, review, alternatives and the open questions (↑↓ or the wheel scroll, Esc closes); the dialog shows whichever of these the snapshot's goal carries. Needs you and Team notes show one summary row per kind ("3 open decisions", "2 open follow-ups", a kind with nothing is left out, a section with nothing is hidden); click a row to open its full list under it, click again to close it. The open rows are kept for the session only. The palette has `Team: expand or collapse a list` and `Team: expand or collapse all lists` for the keyboard. The footer's `!n` counts only Needs you items.
- **GitHub.** At most one poll every 30 minutes, one `gh api graphql` call per repo, asking only for the tracked PRs by number, so another PR in the same repo is never fetched. A render never calls `gh`; the last poll is kept in the plugin's storage, so a restart inside the interval does not poll again. A PR that was not tracked at the last poll shows "not polled" until the next poll or `Team: refresh PRs now`.
- **Commands** (palette, `ctrl+p`; only in a team session): `Team: open PR` (a click on a PR row does the same), `Team: open member pane` (a click on a member row does the same, in any state: a pane that is open is brought to the front with `node <iterm-mcp>/build/index.js pane focus <id> --json`, then `iterm-mcp` on PATH if that build is not there, then `osascript`; otherwise `ateam team pane <team> <member>` opens one, read only for a closed or retired member; for a member on another Paseo host, whose opencode server this machine cannot reach, a read-only snapshot of its last turns, with a note saying so; a claude or codex member has no opencode session, so its pane follows the agent through Paseo, `paseo attach` for a running one and `paseo logs` in a pager for a closed one, read only (talk to it through the orchestrator); when nothing can be opened the toast is one plain line, the plugin's reason with the RPC wrapper stripped), `Team: refresh PRs now`.
- **The Paseo dot.** The first row: a dot and the word Paseo, nothing else when green; red adds the one word `disconnected`. Green when `paseo` says the orchestrator agent is idle or running (not archived). `orchestrator-tools.json` in the team folder (the Paseo plugin writes it when the session opens, and again on plugin load and on any team hook when missing) is only evidence against: a record for this agent without `task_send` is red. A missing or unreadable record is unknown, and the agent's state decides. Red also for closed, error, archived, not found, `paseo` unreachable. A session that two team.json files name (an ended team it was adopted into by mistake, and the team it was moved to with `team rehome`) shows the team that has not ended, then the later adoption. A session that only an ended team names (`team end`) is not an orchestrator session any more: no sidebar renders for it. It does not read `snapshot.json`, so it works when the plugin's server side is down. Checked when the sidebar shows, every 30 seconds while it shows, and when the terminal gets the focus (unless the last check is under 5 seconds old). What a check costs: every `paseo` command is a new node process (0.14 to 0.25 s of CPU), so the check spawns nothing when it can. While the daemon's pid (`~/.paseo/paseo.pid`) is alive, the orchestrator agent's own record the daemon keeps (`~/.paseo/agents/<folder>/<agent id>.json`: last status and `archivedAt`) is read. When that is not there (a custom `paseoBin`, no record, a dead daemon, or right after a reconnect), the agents are read with one `paseo ls -a -g --json` for all of them, kept in `~/.agent-teams/paseo-agents.json` (with its `.lock`) for every TUI to reuse while it is under 20 seconds old, so the machine runs about one `paseo ls` per 30 seconds however many TUIs are open; a daemon that is down is asked once, not by every TUI. A paseo that does not list that way is checked with `agent inspect`. (It was one `paseo agent inspect` per TUI every 20 seconds.) `packages/tui/scripts/sidebar-cost.ts` measures it. A record can be stale: a binding lost after the last open (an opencode server restart) leaves the old record, so the dot can be green until the autostart watchdog reopens the session and writes a new one. A click (or `Team: reconnect to Paseo`) opens a dialog with the reason and the command, and on Reconnect runs `ateam team attach --session <id>`; if that says `--recover` it asks again and re-runs with `--recover`. The result is a toast.
- **The permission mode.** The row under the Paseo dot: `Permissions` and the team's approval mode in plain words ("Autopilot", "Supervised", "Manual"; `(default)` is added while the team has no charter), read from the charter in `team.json`. The old names (`approve-all`, `orchestrator-only`, `everywhere`) are still read, in a charter, a template and the command, and mean the new ones; nothing writes them. A click (or `Team: change the permission mode`) opens a modal listing the three modes in that order, each with its description ("(auto approvals)", "(auto approvals for members only)", "(manual approvals needed)") and `current` on the active one. Choosing one runs `ateam team approval <team> <mode>`, which asks the plugin in the daemon to set the charter's `approval`: the next request a member raises is decided under it, and a team note records the change. autopilot asks for a confirmation first (the plugin refuses it without the user's yes). Switching to `manual` also drops the allows the plugin had kept on its own for members (what the user allowed stays). Members keep the setup they were started with, and an allow the provider already remembers ("always") is not asked again. A team with no charter has no mode to change.
- **The footer** shows the run health line and, under it, this session's id; a click on the id (or `Team: copy session id`) copies it (OSC 52, so the terminal must allow it).
- **Options.** None are needed. To set one, list the plugin in object form in `cli.json` (OpenCode's "CLI plugins" page) with `options`: `ghIntervalMinutes` (default 30, at least 5), `itermCli` (the iterm-mcp CLI, a `.js` file run with node or a binary; default `/Users/benjaminzhao/projects/iterm-mcp/build/index.js`), `paseoBin` (default `paseo`), `agentTeamsCli` (default `agent-teams`; both must be on the PATH OpenCode runs with), `hide` (any of `needs`, `members`, `prs`, `spend`, `notes`, `footer`), `teamsDir`. The environment variable `AGENT_TEAMS_HOME` moves the teams folder (the checks use it).

### Evals

```sh
cd packages/plugin
npm run eval:guess-game -- --players 3                      # opencode players
npm run eval:guess-game -- --players 3 --providers opencode,claude,codex
npm run eval:routing                                         # 30 routing scenarios x 3 providers, dry-run (about 40 minutes, about $10)
npm run eval:routing -- --sizing                             # the six team-size plans
npm run measure                                              # what every member pays per turn, and the skills
npm run build && npm run live:retire                         # worktrees, retire, resume and team end, in a throwaway repo
npm run build && npm run live:remote                         # members on a second daemon (needs one: docs/spikes.md)
```

The guess-game eval starts a team from `eval/scenarios/guess-game/template.md` on the running daemon, lets an unattended orchestrator play only through tasks, grades the result from the players' secret files and the task log, ends the team the way you would (`team end`) and removes what is left. Run folders are in `packages/plugin/eval/runs/` (gitignored). Run it on a quiet machine and from a terminal on your Mac.

The routing eval needs a built iterm-mcp checkout at tag `v1.2.6` (`--iterm <path>` or `$ITERM_MCP_V126`; default `~/projects/iterm-mcp-v1.2.6`). It starts its own Paseo daemon on port 6877 with a temporary home and this checkout's plugin, with the plugin's `dryRun` setting on (every team tool answers "not executed") and hermetic Claude, Codex and opencode skill folders, so it touches neither your daemon, your teams nor your skills. It checks that `paseo plugin ls` on your daemon is the same before and after.

## Next

1. Task tools for remote members (option c in design 6.5; option b waits on Paseo, S8), and a settings screen for the plugin.
2. Settle the remaining decisions in `docs/design.md` section 10.
