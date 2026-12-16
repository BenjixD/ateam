# agent-teams

Teams of coding agents on [Paseo](https://github.com/getpaseo/paseo): an orchestrator, a team made from a template and approved by you (the charter), roles that check each other's work, approval modes, and tasks between members. Members can be Claude Code, opencode or Codex agents. Every opencode worker also gets an iTerm pane showing its real session, so you can follow it, review it and type into it; Claude and Codex workers are followed in Paseo for now.

**Status: phase 6 is in. The plugin in [`packages/plugin`](packages/plugin) starts a team, opens a pane for every opencode member, puts the charter in every member's prompt, starts charter members (`launch_member`, optionally in their own worktree) and gives members tasks to send, answer and wait for (`task_send`, `task_update`, `task_wait`, ...) across Claude, Codex and opencode. The approval policy (modes, external posting, the user's yes to `approve_team`) is applied for every provider. Members can work in their own git worktree (`worktree: true`), retire on their own when their work is clean and pushed, be resumed, and the whole team can be ended (`agent-teams team end`). A member can run on another Paseo daemon you have connected (`host:` and `cwd:` in the template, or on `launch_member`): it gets the charter as its first prompt, answers a task with its final message, and retires, resumes and ends with the team like any other member (no pane and no worktree). It was run with a second daemon on the same Mac; hosts over SSH or relay are untried. Three skills (`team-start`, `team-status`, `team-end`) tell an orchestrator how to run all this and replace iterm-mcp's fan-out, status and teardown skills; `agent-teams skills install` puts them where Claude Code, opencode and Codex read them.**

## How it fits together

- **[Paseo](https://github.com/getpaseo/paseo)** runs the agents (Claude Code, opencode and Codex), their worktrees and permissions.
- **agent-teams** is a Paseo plugin. It adds the team layer for every provider: charter, roles, approvals, tasks and Agent Cards. It opens a pane per opencode worker.
- **[iterm-mcp](https://github.com/BenjixD/iterm-mcp)** is the iTerm shim agent-teams calls to open and close panes and windows. Today it also contains the orchestration this repo replaces.

## Contents

| Path | What |
| --- | --- |
| [`docs/design.md`](docs/design.md) | The design: target shape, why a Paseo plugin, panes, tasks, approvals, remote members, what moves out of iterm-mcp, phases, open decisions |
| [`docs/spikes.md`](docs/spikes.md) | The questions to answer on a Mac before building, with steps and a results table; how to set up a second daemon for the remote spikes and the live check |
| [`packages/plugin/`](packages/plugin) | The Paseo plugin: charter and templates (ported from iterm-mcp), `team adopt`, `team attach`, `team start --spawn` and `team end`, pane hooks, charter in prompts, tasks (A2A data model) and the task tools, `launch_member`, worktrees, retire and resume, members on connected hosts |
| [`packages/plugin/skills/`](packages/plugin/skills) | `team-start`, `team-status` and `team-end`, the skills `agent-teams skills install` installs |
| [`packages/plugin/agents/orchestrator.md`](packages/plugin/agents/orchestrator.md) | The `orchestrator` opencode agent, installed by `agent-teams agent install` |
| [`docs/orchestrator-agent.md`](docs/orchestrator-agent.md) | Why the orchestrator agent says what it says |
| [`packages/plugin/eval/`](packages/plugin/eval) | The guess-game eval (`npm run eval:guess-game`), the routing eval (`npm run eval:routing`), the retire and resume live check (`npm run live:retire`), the remote members live check (`npm run live:remote`) and the token measure (`npm run measure`); see `docs/evals.md`; results are in [`docs/results/`](docs/results) |
| [`spikes/plugin/`](spikes/plugin) | Throwaway Paseo plugin for the spikes. Not the real plugin |

## Install and run

Needs Paseo 0.20.3 or later with plugins enabled, and an [iterm-mcp](https://github.com/BenjixD/iterm-mcp) build for the panes (macOS, iTerm).

```sh
cd packages/plugin
npm install
npm run build            # typecheck, generate the embedded templates, bundle the CLI
npm test
paseo plugin install "$PWD"
node dist/agent-teams.mjs agent install    # the `orchestrator` opencode agent, and `agent-teams` in ~/.local/bin
agent-teams skills install                 # team-start, team-status, team-end
```

After that, a plain opencode chat in `orchestrator` mode asks for the template and the task on your first message and then adopts itself as the team's orchestrator with `agent-teams team adopt` (see [Adopting your session](#adopting-your-session) and [Orchestrator agent](#orchestrator-agent)).

The plugin looks for the iterm-mcp CLI at `/Users/benjaminzhao/projects/iterm-mcp/build/index.js`. The path is the `itermCli` plugin setting, but a setting can only be edited from a plugin settings screen and this plugin has none yet, so for another path change `DEFAULT_ITERM_CLI` in `packages/plugin/shared/settings.ts`. The team templates are built in. A file in `~/.config/agent-teams/templates` (`$XDG_CONFIG_HOME` is honoured; the `templatesFolder` setting overrides the folder, with the same caveat) overrides the built-in of the same name, and the plugin writes `INDEX.md` there listing both. `agent-teams templates list`, `show <name>` and `copy <name> [--to <folder>]` read them and copy one out to edit.

Paseo 0.20.3 has no way for a plugin to add a CLI command, so `team adopt`, `team start` and `team end` are a small separate command that talks to the running daemon. `team start --spawn` is the earlier way, and no longer the default: it makes a new orchestrator in its own pane (for unattended and eval runs, Claude Code and Codex orchestrators, and sessions that cannot be adopted):

```sh
cd ~/my-project
node /path/to/agent-teams/packages/plugin/dist/agent-teams.mjs team start --spawn feature-team
#   --provider claude|codex   pane-less orchestrator (default: opencode, Opus 5.5, medium, in a pane)
#   --project <name> --dir <path> --model --mode --thinking --url
#   --unattended              the eval only: approve_team does not wait for your yes
```

This makes a workspace and a new orchestrator with its pane, and the orchestrator proposes the template. Team members run on `opencode-team`, `claude-team` and `codex-team`, provider profiles the plugin adds to the Paseo config: they are the built-in providers without Paseo's own agent tools (`create_agent`, `send_agent_prompt`, ...), so a member cannot launch or message agents outside the plugin's rules. Agents outside a team, and the daemon's tool settings, are not changed. Any agent you create in that workspace joins the team (`paseo run --workspace <id> --title coder-1 --provider opencode`): an opencode member gets a pane in the team's group that closes when it is archived, Claude and Codex members get none. Team state is in `~/.agent-teams/teams/<id>/` (`TEAM.md`, `team.json`, `tasks/`, `events.jsonl`, `a2a-log.md`), and the team's folder is `~/.agent-teams/projects/<id>`; `<id>` is a UUID. Teams from before this are still read from `~/.local/state/agent-teams/teams/<team>/`, and `agent-teams team migrate` moves them.

### Tasks

Members work through tasks, not through Paseo's agent tools. The orchestrator starts a charter member with `launch_member` and gives it work with `task_send`; the member does it and answers with `task_update` (`completed` with the result, or `input-required` with a question); the orchestrator reads answers with `task_wait`. A member may send only to the orchestrator and its links in the charter (reviewer and checked members, `talks-to` pairs). Every prompt the plugin sends is queued (`activeTurnBehavior: "queue"`), so it never cancels a turn running in a pane. The plugin's own tools are allowed without a prompt for every provider; the rest of the approval policy is phase 4.

### Approvals

The charter's `approval` mode (`approve-all`, `orchestrator-only`, `everywhere`) is applied in `agent.permission.before`: the plugin allows a request, denies it, or leaves it to you in Paseo and in the opencode pane. Only the communicator may post outside the team (Slack, Jira, Confluence through `externalTools`, and `gh pr comment`, `gh pr review`, `gh issue`, `gh api` writes); it asks you first unless the charter says `external: auto` and the destination is approved. Every other member is denied. When a member waits for you, the orchestrator gets a `[team approval]` prompt and tells you; it cannot answer for you. A spawned orchestrator is created with the mode too (its own shell and edit prompts go to you under the default `orchestrator-only`). An adopted session keeps your own opencode permission rules instead, plus an allowlist the plugin answers: the team's tools, read-only tools, iterm-mcp's read tools and read-only shell such as `git status`, `git log`, `git diff` and `gh pr view`. `approve_team` refuses until you have said yes to the proposal in the orchestrator's conversation (for an adopted session, a yes after the adoption: earlier turns do not count). For this the plugin sets provider options on team members (opencode `permission: ask`; Claude `default` mode with ask rules; Codex `auto`), and does not start a member whose provider settings would hide requests (Claude `bypassPermissions`, Codex `full-access`). The table and the reasons are in `docs/design.md` 6.3. `team start --spawn --unattended` skips the yes check, for the eval only.

### Worktrees, retire and resume

`launch_member` with `worktree: true` (or `worktree: yes` on the charter member) gives a member its own git worktree and branch, as a Paseo worktree workspace (they appear in Paseo's UI, under `~/.paseo/worktrees/`). The branch is `feat/<label>`, or `feat/<project>-<label>` when that is taken, and starts from the team directory's HEAD. All three providers work in it, and an opencode member's pane opens there.

When a member completes its task and has nothing else open, the plugin applies the charter's `retire` policy (`close` or `keep`, per team and per member; `keep` wins). A `close` member retires if its worktree is clean and pushed: its pane closes, its Paseo agent is archived, its worktree is removed (the branch stays), the charter marks it `retired` with what is needed to resume it, and the orchestrator is told. If it is not clean and pushed, the member stays open and the orchestrator is told why (`[team] <label> finished but stays open: ...`); it retires once that is fixed. The orchestrator can use `retire_member` itself (it refuses while the member has open tasks unless `cancelOpenTasks` is set) and `resume_member` to bring a retired member back: the agent is unarchived, told why it is back, its worktree is recreated if needed, and an opencode member gets its pane again. A member you archive by hand in Paseo is recorded as retired the same way (its open tasks stay open until it is resumed or cancelled).

```sh
agent-teams team end [<project>]      # or the orchestrator's end_team tool
```

Ends the team (an adopted session is unbound and is a plain session again; the folder and `HISTORY.md` stay): every member retires under the same checks, what could not be closed is listed with the reason (exit 1; the team keeps running), and when everyone closed the team's workspace is archived. A worktree with uncommitted or unpushed work is never deleted. `HISTORY.md` in the team's folder gets a line for each retire and for the end.

### Remote members

A member can run on another Paseo daemon that this one has saved as a connected host (`paseo host add ...`, `paseo host ls`). Say where in the template, or on the call:

```
## reviewer
role: reviews on the build box
agent: claude
host: build-box        # the label, server id or registration id `paseo host ls` shows
cwd: /srv/app          # a directory on that host
worktree: no
```

`launch_member` takes `host` and `cwd` as well and overrides the charter. A member on a host is recorded by the host's server id and agent id, and the plugin follows its timeline from here: its first prompt carries the charter (it cannot read `TEAM.md` and has no task tools), each task is a prompt, and when its turn ends its final message becomes the task's result, so the orchestrator uses `task_send` and `task_wait` as for any member. Retire, `resume_member` and `team end` work the same, through the host; the retire policy and the approval policy apply as for a local member, except that the policy answers a request after the host has raised it (the host's hooks never run here). What does not work: a worktree for a remote member (refused: use `worktree: false`), a pane, task tools for the member (it answers by its final message and cannot send tasks), and noticing an agent you archive by hand on the host. The plugin adds the team providers to the host's configuration (`opencode-team`, ...) and does not start the member if it cannot. Each remote agent leaves a workspace on its host; archive them in Paseo there. Details, and what it does not cover, are in `docs/design.md` 6.5; to try it without a second machine, `docs/spikes.md` ("A second daemon").
### Adopting your session

The session you talk to is the orchestrator: it is not replaced and not handed off. For opencode:

```sh
agent-teams team adopt [<template>] --task-file <file>   # turn 1: makes ~/.agent-teams/projects/<id>, prints it, imports nothing
#   the session moves itself to that folder (opencode's session.move tool) and asks you to send a message
agent-teams team adopt                                   # turn 2, in the new folder: imports the session into Paseo as the orchestrator and checks it
agent-teams team attach [<id>]                           # later, after a Paseo or opencode restart: rebind and verify
agent-teams team migrate <team id> | --all [--dry-run]    # copy teams from ~/.local/state/agent-teams to ~/.agent-teams/teams (the old ones are left as they are)
#   --dir <folder> instead of the default folder; $HOME, the current folder and temp folders are refused unless --allow-dir
```

In practice you tell the `orchestrator` session what you want, answer its question about the template, send one more message when it asks, and its team tools are there on the turn after. The same conversation proposes the team and you say yes there. Things to know:

- **The session moves.** Paseo's tools reach a session only through the folder it works in, so the session moves to the team's folder (`~/.agent-teams/projects/<id>`) and works from there. Your repositories are not touched; members get their own worktrees.
- **One reopen at most.** Tools arrive on the turn after the adoption. If they do not, reopen the session; `team attach` brings them back after a restart.
- **Permissions.** Your own opencode permission rules apply, with an allowlist for the team's tools and read-only lookups (6.3 in `docs/design.md`). The charter's approval mode governs the members as before.
- **One interactive terminal.** Use one terminal to talk to the session. A second one that only watches is fine; a second one that also sends messages can race approvals.
- **Notices.** Member approvals and task news reach your session with your next message (or the orchestrator's next `task_wait`), not in the middle of a draft.
- **If Paseo is down,** an adopted session's own turns can fail until the daemon is back, because Paseo's bridge in opencode does not catch that error. Start Paseo again, then `team attach`. This needs a fix in Paseo, and is not done here.
- **Claude Code and Codex** keep the hand-off: `team start --spawn --provider claude|codex`. Making their live sessions the orchestrator would need an import path, a tool path and notices that land in the session; that is untried.
- `team end` returns the session to a plain one.

### Skills

```sh
agent-teams skills install [--for claude,opencode,codex|all] [--dir <skills folder>] [--copy] [--force] [--replace-iterm] [--dry-run]
agent-teams skills remove  [--for ...] [--dir ...]
```

Links `team-start`, `team-status` and `team-end` from `packages/plugin/skills/` into `~/.claude/skills` (the default; opencode reads that folder too), `~/.config/opencode/skills` or `~/.codex/skills`. A link, so a `git pull` updates them; `--copy` for a machine without the checkout. It never overwrites a skill folder it did not make (`--force` does), and `--replace-iterm` removes the symlinks of `iterm-fanout`, `iterm-project-status` and `iterm-project-teardown` (only a symlink into an iterm-mcp checkout; a real folder is left). `iterm-spawn` stays, for shell panes. `--dry-run` shows what would happen. `$CLAUDE_CONFIG_DIR`, `$XDG_CONFIG_HOME` and `$CODEX_HOME` are honoured.

### Orchestrator agent

```sh
agent-teams agent install [--dir <agents folder>] [--bin <folder>] [--no-bin] [--copy] [--force] [--dry-run]
agent-teams agent remove  [--dir ...] [--bin ...]
```

Links `packages/plugin/agents/orchestrator.md` into `~/.config/opencode/agents/` (`$XDG_CONFIG_HOME` is honoured), so a `git pull` updates it, and writes an `agent-teams` command into `~/.local/bin` that runs this checkout's `dist/agent-teams.mjs` (it says so if that folder is not on your PATH). `team start --spawn` opens its separate opencode orchestrator in this agent's mode, so install it before spawning a team; adopting a session does not need it, but the agent is what walks a plain session through the adoption. It never overwrites an `orchestrator.md` or an `agent-teams` command it did not write (`--force` does); `--copy` copies the agent instead of linking it. In a plain session the agent asks you to set up a team and adopts the session with `team adopt`; a team's orchestrator gets the same routing rules from the plugin. Why it says what it says: `docs/orchestrator-agent.md`.

### Autostart at login (macOS)

```sh
agent-teams autostart install [--dry-run]
agent-teams autostart uninstall [--dry-run]
agent-teams autostart status [--json]
```

`install` writes `~/Library/LaunchAgents/io.github.benjixd.agent-teams.paseo.plist` and loads it (`launchctl bootstrap gui/<uid>`), so a small job (`agent-teams autostart run`, from this checkout's `dist/agent-teams.mjs`; build first) runs at every login. It does this, once, with a limit on every step (the wait for opencode to come up is capped at 30 seconds on the clock):

1. `paseo daemon status --json`: only an explicit `stopped` starts it (`paseo daemon start`). A running daemon is left alone, and a status that times out, cannot be read or says anything else (`starting`, ...) starts nothing.
2. `opencode service status`: if no server is running, `opencode service start`. A running server is left alone, even one that does not answer; a status that times out or a missing `opencode` starts nothing.
3. Only if it started one of them: `paseo agent reload <orchestrator>` for each live (not ended) team in `~/.agent-teams/teams` and the old `~/.local/state/agent-teams/teams`, because the Paseo bridge loses its bindings on a restart.

When both are up the job only looks and does nothing else. It never stops, restarts or re-ports either one. There is no `KeepAlive`: `paseo daemon start` leaves Paseo's own supervisor running, and that supervisor restarts the worker when it crashes, so launchd supervising it as well would be two supervisors (`AbandonProcessGroup` keeps launchd from killing it when the job exits). The log is `~/.agent-teams/logs/autostart.log` (every line is redacted; launchd's own output is in `autostart.launchd.log` next to it). `install` is idempotent: when the plist is current and loaded it changes nothing and does not run the job again. `uninstall` unloads the job and removes the plist, and leaves Paseo and opencode as they are. `status` shows installed / loaded and the last exit code, the last run from the log, and the health of the daemon and the server. `AGENT_TEAMS_PASEO_BIN` and `AGENT_TEAMS_OPENCODE_BIN` point the job at other binaries (the tests use stubs).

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
