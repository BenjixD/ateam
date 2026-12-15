# Orchestrator agent

The `orchestrator` opencode agent is [`packages/plugin/agents/orchestrator.md`](../packages/plugin/agents/orchestrator.md). `agent-teams agent install` links it into `~/.config/opencode/agents/` and puts an `agent-teams` command in `~/.local/bin`; `agent-teams agent remove` takes both away again (see the README). `team start` opens an opencode orchestrator in this agent's mode (`--mode orchestrator`, the default), so a team needs it too.

## Why a body at all

Inside a team the plugin already puts the routing rules in the orchestrator's prompt (`ROUTING_RULES` in `server/team/prompt.ts`; a test keeps the agent file and that constant in step). iterm-mcp's server instructions used to carry them in every session. In a plain `orchestrator` session, one that is not a team's orchestrator, the plugin adds nothing, so the rules have to come from the agent file. The skills (`team-start`, `team-status`, `team-end`) only load once the model has chosen to use them, so the choice itself has to be in the prompt.

## The three paragraphs

The first two are the plugin's routing rules. The third is only for a plain session (design D9): it asks for the project folder, the template and the task on the user's first message, writes the task to `~/.local/state/agent-teams/requests/`, and hands off with `agent-teams team start ... --task-file`; the new orchestrator opens in its own pane and proposes the team there. A team's orchestrator has `launch_member`, so it skips the third paragraph and follows its first prompt.

## What it replaces

The old orchestrator relied on the iterm-mcp server instructions plus `iterm-fanout`, `iterm-project-status` and `iterm-project-teardown`. With iterm-mcp 2.0 those go away; the skills and this agent take their place.
