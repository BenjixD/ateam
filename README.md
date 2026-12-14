# agent-teams

Teams of coding agents on [Paseo](https://github.com/getpaseo/paseo): an orchestrator, a team made from a template and approved by you (the charter), roles that check each other's work, approval modes, and tasks between members. Members can be Claude Code, opencode or Codex agents. Every opencode worker also gets an iTerm pane showing its real session, so you can follow it, review it and type into it; Claude and Codex workers are followed in Paseo for now.

**Status: phase 2 is in. The plugin in [`packages/plugin`](packages/plugin) starts a team, opens a pane for every opencode member and puts the charter in every member's prompt. Tasks, approvals, retire/resume and remote members are not built yet (phase 3 and later).**

## How it fits together

- **[Paseo](https://github.com/getpaseo/paseo)** runs the agents (Claude Code, opencode and Codex), their worktrees and permissions.
- **agent-teams** is a Paseo plugin. It adds the team layer for every provider: charter, roles, approvals, tasks and Agent Cards. It opens a pane per opencode worker.
- **[iterm-mcp](https://github.com/BenjixD/iterm-mcp)** is the iTerm shim agent-teams calls to open and close panes and windows. Today it also contains the orchestration this repo replaces.

## Contents

| Path | What |
| --- | --- |
| [`docs/design.md`](docs/design.md) | The design: target shape, why a Paseo plugin, panes, tasks, approvals, remote members, what moves out of iterm-mcp, phases, open decisions |
| [`docs/spikes.md`](docs/spikes.md) | The nine questions to answer on a Mac before building, with steps and a results table |
| [`packages/plugin/`](packages/plugin) | The Paseo plugin: charter and templates (ported from iterm-mcp), `team start`, pane hooks, charter in prompts |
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
```

This makes a workspace and an orchestrator with its pane, and the orchestrator proposes the template. Team members run on `opencode-team`, `claude-team` and `codex-team`, provider profiles the plugin adds to the Paseo config: they are the built-in providers without Paseo's own agent tools (`create_agent`, `send_agent_prompt`, ...), so a member cannot launch or message agents outside the plugin's rules. Agents outside a team, and the daemon's tool settings, are not changed. Any agent you create in that workspace joins the team (`paseo run --workspace <id> --title coder-1 --provider opencode`): an opencode member gets a pane in the team's group that closes when it is archived, Claude and Codex members get none. Team state is in `~/.local/state/agent-teams/teams/<team>/` (`TEAM.md`, `team.json`).

## Next

1. Phase 3: task tools and A2A, approval policy, retire/resume with worktrees.
2. Remote members, and a settings screen for the plugin.
3. Settle the remaining decisions in `docs/design.md` section 10.
