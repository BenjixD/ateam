# Orchestrator agent

The `orchestrator` opencode agent is [`packages/plugin/agents/orchestrator.md`](../packages/plugin/agents/orchestrator.md). `agent-teams agent install` links it into `~/.config/opencode/agents/` and puts an `agent-teams` command in `~/.local/bin`; `agent-teams agent remove` takes both away again (see the README). `team start --spawn` opens an opencode orchestrator in this agent's mode (`--mode orchestrator`, the default), so a spawned team needs it too. An adopted session keeps the mode the user chose; the `team-start` skill carries the same adoption steps for it.

## Why a body at all

Inside a team the plugin already puts the routing rules in the orchestrator's prompt (`ROUTING_RULES` in `server/team/prompt.ts`; a test keeps the agent file and that constant in step). iterm-mcp's server instructions used to carry them in every session. In a plain `orchestrator` session, one that is not a team's orchestrator, the plugin adds nothing, so the rules have to come from the agent file. The skills (`team-start`, `team-status`, `team-end`) only load once the model has chosen to use them, so the choice itself has to be in the prompt.

## The three paragraphs

The first two are the plugin's routing rules. The third is only for a plain session (design D9, 6.7): this session becomes the orchestrator. It does not ask for a template (the orchestrator picks it once the team exists) and asks for the task only when the first message has none; it passes the message on whole (not a folder: the team gets `~/.agent-teams/projects/<id>`), writes the message to `~/.agent-teams/requests/`, and runs `agent-teams team adopt [<template>] --task-file <file>`. That makes the folder and imports nothing. The session then calls the `session.move` tool to move itself to the folder and ends its turn. A helper that `team adopt` started waits for the move, imports the session into Paseo as the orchestrator, reopens it once it is idle and sends it the request, with no message from the user (`team adopt` run by hand stays the fallback); the team's tools arrive with that turn, and the same conversation starts the team: at once when the request names it explicitly, else it proposes and waits for a yes. Nothing is handed off and no pane opens. A team's orchestrator has `launch_member`, so it skips the third paragraph and follows its prompt from the plugin (for an adopted session that prompt also says what being the user's own session means: notices wait for the user's next message or `task_wait`, and `approve_team` accepts the user's own explicit request, or a yes given after the adoption to a proposal).

## What it says to the user

One paragraph (`REPORTING_RULES` in `server/team/prompt.ts`, repeated in the agent file and in `team-status`): the orchestrator reports only outcomes (merged, decided, blocked, needs the user), in one short sentence, and nothing about routine progress, a worker finishing or retiring, or the user steering a member. The plugin backs it by keeping what reaches the orchestrator small: a completion notice is one line with `task_get` for the rest, a member that retires when done sends no retire notice unless its worktree was kept or tasks were canceled, `task_update` refuses a `completed` result over 600 characters, `task_wait` does not wake it for a worker moving to `working`, and the "user is steering X" note is sent at most once per member per half hour.

## What it replaces

The old orchestrator relied on the iterm-mcp server instructions plus `iterm-fanout`, `iterm-project-status` and `iterm-project-teardown`. With iterm-mcp 2.0 those go away; the skills and this agent take their place.

## Why it says it in turns

Paseo only reaches a session whose folder is the import's `--cwd`, and `session.move` only takes effect after the turn that asked for it. So adopting is three turns, and the agent file spells them out: move, finish, tools. It also tells the model never to reload or restart its own session (a reload interrupts the running turn), to use `team attach` when a team's session lost its tools, and that `team start --spawn` (a separate orchestrator in a new pane) is only for when the user asks for it. Claude Code and Codex sessions do not adopt themselves; the `team-start` skill sends them to `--spawn`.
