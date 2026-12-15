# agent-teams

Teams of coding agents on [Paseo](https://github.com/getpaseo/paseo): an orchestrator, a team made from a template and approved by you (the charter), roles that check each other's work, approval modes, and tasks between members. Members can be Claude Code, opencode or Codex agents. Every opencode worker also gets an iTerm pane showing its real session, so you can follow it, review it and type into it; Claude and Codex workers are followed in Paseo for now.

**Status: phase 5 is in. The plugin in [`packages/plugin`](packages/plugin) starts a team, opens a pane for every opencode member, puts the charter in every member's prompt, starts charter members (`launch_member`, optionally in their own worktree) and gives members tasks to send, answer and wait for (`task_send`, `task_update`, `task_wait`, ...) across Claude, Codex and opencode. The approval policy (modes, external posting, the user's yes to `approve_team`) is applied for every provider. Members can work in their own git worktree (`worktree: true`), retire on their own when their work is clean and pushed, be resumed, and the whole team can be ended (`agent-teams team end`). Remote members are not built yet (phase 6 and later).**

## How it fits together

- **[Paseo](https://github.com/getpaseo/paseo)** runs the agents (Claude Code, opencode and Codex), their worktrees and permissions.
- **agent-teams** is a Paseo plugin. It adds the team layer for every provider: charter, roles, approvals, tasks and Agent Cards. It opens a pane per opencode worker.
- **[iterm-mcp](https://github.com/BenjixD/iterm-mcp)** is the iTerm shim agent-teams calls to open and close panes and windows. Today it also contains the orchestration this repo replaces.

## Contents

| Path | What |
| --- | --- |
| [`docs/design.md`](docs/design.md) | The design: target shape, why a Paseo plugin, panes, tasks, approvals, remote members, what moves out of iterm-mcp, phases, open decisions |
| [`docs/spikes.md`](docs/spikes.md) | The nine questions to answer on a Mac before building, with steps and a results table |
| [`packages/plugin/`](packages/plugin) | The Paseo plugin: charter and templates (ported from iterm-mcp), `team start` and `team end`, pane hooks, charter in prompts, tasks (A2A data model) and the task tools, `launch_member`, worktrees, retire and resume |
| [`packages/plugin/eval/`](packages/plugin/eval) | The guess-game eval (`npm run eval:guess-game`), the retire and resume live check (`npm run live:retire`) and the token measure (`npm run measure`); see `docs/evals.md` |
| [`spikes/plugin/`](spikes/plugin) | Throwaway Paseo plugin for the spikes. Not the real plugin |

## Install and run

Needs Paseo 0.20.3 or later with plugins enabled, and an [iterm-mcp](https://github.com/BenjixD/iterm-mcp) build for the panes (macOS, iTerm).

```sh
cd packages/plugin
npm install
npm run build            # typecheck, generate the embedded templates, bundle the CLI
npm test
paseo plugin install "$PWD"
```

The plugin looks for the iterm-mcp CLI at `/Users/benjaminzhao/projects/iterm-mcp/build/index.js`. The path is the `itermCli` plugin setting, but a setting can only be edited from a plugin settings screen and this plugin has none yet, so for another path change `DEFAULT_ITERM_CLI` in `packages/plugin/shared/settings.ts`. Sample templates are installed in `~/.config/agent-teams/templates` (`$XDG_CONFIG_HOME` is honoured; the `templatesFolder` setting overrides it, with the same caveat).

Paseo 0.20.3 has no way for a plugin to add a CLI command, so `team start` is a small separate command that talks to the running daemon:

```sh
cd ~/my-project
node /path/to/agent-teams/packages/plugin/dist/agent-teams.mjs team start feature-team
#   --provider claude|codex   pane-less orchestrator (default: opencode, Opus 5.5, medium, in a pane)
#   --project <name> --dir <path> --model --mode --thinking --url
#   --unattended              the eval only: approve_team does not wait for your yes
```

This makes a workspace and an orchestrator with its pane, and the orchestrator proposes the template. Team members run on `opencode-team`, `claude-team` and `codex-team`, provider profiles the plugin adds to the Paseo config: they are the built-in providers without Paseo's own agent tools (`create_agent`, `send_agent_prompt`, ...), so a member cannot launch or message agents outside the plugin's rules. Agents outside a team, and the daemon's tool settings, are not changed. Any agent you create in that workspace joins the team (`paseo run --workspace <id> --title coder-1 --provider opencode`): an opencode member gets a pane in the team's group that closes when it is archived, Claude and Codex members get none. Team state is in `~/.local/state/agent-teams/teams/<team>/` (`TEAM.md`, `team.json`, `tasks/`, `events.jsonl`, `a2a-log.md`).

### Tasks

Members work through tasks, not through Paseo's agent tools. The orchestrator starts a charter member with `launch_member` and gives it work with `task_send`; the member does it and answers with `task_update` (`completed` with the result, or `input-required` with a question); the orchestrator reads answers with `task_wait`. A member may send only to the orchestrator and its links in the charter (reviewer and checked members, `talks-to` pairs). Every prompt the plugin sends is queued (`activeTurnBehavior: "queue"`), so it never cancels a turn running in a pane. The plugin's own tools are allowed without a prompt for every provider; the rest of the approval policy is phase 4.

### Approvals

The charter's `approval` mode (`approve-all`, `orchestrator-only`, `everywhere`) is applied in `agent.permission.before`: the plugin allows a request, denies it, or leaves it to you in Paseo and in the opencode pane. Only the communicator may post outside the team (Slack, Jira, Confluence through `externalTools`, and `gh pr comment`, `gh pr review`, `gh issue`, `gh api` writes); it asks you first unless the charter says `external: auto` and the destination is approved. Every other member is denied. When a member waits for you, the orchestrator gets a `[team approval]` prompt and tells you; it cannot answer for you. The orchestrator is created with the mode too (its own shell and edit prompts go to you under the default `orchestrator-only`). `approve_team` refuses until you have said yes to the proposal in the orchestrator's conversation. For this the plugin sets provider options on team members (opencode `permission: ask`; Claude `default` mode with ask rules; Codex `auto`), and does not start a member whose provider settings would hide requests (Claude `bypassPermissions`, Codex `full-access`). The table and the reasons are in `docs/design.md` 6.3. `team start --unattended` skips the yes check, for the eval only.

### Worktrees, retire and resume

`launch_member` with `worktree: true` (or `worktree: yes` on the charter member) gives a member its own git worktree and branch, as a Paseo worktree workspace (they appear in Paseo's UI, under `~/.paseo/worktrees/`). The branch is `feat/<label>`, or `feat/<project>-<label>` when that is taken, and starts from the team directory's HEAD. All three providers work in it, and an opencode member's pane opens there.

When a member completes its task and has nothing else open, the plugin applies the charter's `retire` policy (`close` or `keep`, per team and per member; `keep` wins). A `close` member retires if its worktree is clean and pushed: its pane closes, its Paseo agent is archived, its worktree is removed (the branch stays), the charter marks it `retired` with what is needed to resume it, and the orchestrator is told. If it is not clean and pushed, the member stays open and the orchestrator is told why (`[team] <label> finished but stays open: ...`); it retires once that is fixed. The orchestrator can use `retire_member` itself (it refuses while the member has open tasks unless `cancelOpenTasks` is set) and `resume_member` to bring a retired member back: the agent is unarchived, told why it is back, its worktree is recreated if needed, and an opencode member gets its pane again. A member you archive by hand in Paseo is recorded as retired the same way (its open tasks stay open until it is resumed or cancelled).

```sh
agent-teams team end [<project>]      # or the orchestrator's end_team tool
```

Ends the team: every member retires under the same checks, what could not be closed is listed with the reason (exit 1; the team keeps running), and when everyone closed the team's workspace is archived. A worktree with uncommitted or unpushed work is never deleted. `HISTORY.md` in the team's folder gets a line for each retire and for the end.

### Evals

```sh
cd packages/plugin
npm run eval:guess-game -- --players 3                      # opencode players
npm run eval:guess-game -- --players 3 --providers opencode,claude,codex
npm run measure                                              # what every member pays per turn
npm run build && npm run live:retire                         # worktrees, retire, resume and team end, in a throwaway repo
```

The guess-game eval starts a team from `eval/scenarios/guess-game/template.md` on the running daemon, lets an unattended orchestrator play only through tasks, grades the result from the players' secret files and the task log, ends the team the way you would (`team end`) and removes what is left. Run folders are in `packages/plugin/eval/runs/` (gitignored). Run it on a quiet machine and from a terminal on your Mac.

## Next

1. Remote members (phase 6), and a settings screen for the plugin.
2. Settle the remaining decisions in `docs/design.md` section 10.
