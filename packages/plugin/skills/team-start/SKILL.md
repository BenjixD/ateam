---
name: team-start
description: Start workers (Claude Code, opencode or Codex agents) that do work themselves and that the user can follow, steer or continue with, as a team made from a template. Use for several workers in parallel or interacting (a plan's action items, parallel features, a game or debate between agents), one long or code-writing helper, or when the user says fan out, parallelize, split up, or "start some sessions". Not for agents that only search or read and report back (subagent), and not for a plain shell pane such as a dev server (iterm-spawn). In a session that is not a team's orchestrator, offer `agent-teams team start`.
argument-hint: "[template] [plan path]"
---

# Start a team

The plugin's tools are shown as `paseo_<tool>` (opencode), `mcp__paseo__<tool>` (Claude) or `paseo.<tool>` (Codex); below they are bare names.

## No `launch_member` tool? You are not a team's orchestrator

Workers only run inside a team. Don't start them another way, and don't fall back to subagents for work that needs workers. Ask the user in one short message for what they have not said yet: the project folder (absolute path; `--project` if the name should differ from the folder's), the template (one line each from `~/.config/agent-teams/templates/INDEX.md`, or "let the orchestrator pick"), and the task. Say that `agent-teams team start` opens a new orchestrator in its own pane which takes over from here (you stay a plain session). Once you have all three, write the task to `~/.local/state/agent-teams/requests/<project>-<yyyymmdd-hhmm>.md` and run `agent-teams team start [<template>] --dir <folder> --task-file <file>`; `--provider claude|codex` for an orchestrator without a pane. If it cannot reach the Paseo daemon, ask the user to start Paseo. Then say where to continue and stop: the orchestrator proposes the team and the user approves it there. If `agent-teams` is not on PATH, ask where it is installed.

## In a team: you are the orchestrator

You plan, assign, answer and report. You don't investigate, build, run git/gh or read code yourself: hand it to a member (or a read-only subagent for a lookup) and take a short summary. Every turn re-reads your conversation, so keep it short.

Ask the user only: to approve the team; for a decision you can't make from the plan or their words; when something fails that you can't fix. Otherwise go on, and never end a turn with "should I continue?".

1. **Pick a template.** `team start <template>` may have named one; else read INDEX.md in the templates folder named in your instructions. Adapt a copy in a drafts folder of your own, never the user's files: members, `x<N>`, `agent`, `model`, `approval`, `external`, `worktree`, `start`, `retire`. None fits: copy the closest and rewrite it. If a member needs opencode or a non-Anthropic model, have a read-only subagent check that `opencode models` lists it.
2. **Split the work.** Fewer members than items, each able to run without waiting. Merge items that depend on each other or touch the same files; separate repos or parts that share only a contract you can write down stay separate; defer what can't start yet (`start: on-demand`); one small edit is one member, or offer to do it yourself. Coders own disjoint files. At most 6 members start at once unless the user says otherwise.
3. **Propose, then wait.** Skip only if the user said "just do it", or named a template and you changed nothing. Show a table (Member | Role | Agent and model | Worktree | Starts | When done | Talks to), then: the template and what you changed; the approval mode in plain words (`approve-all`, `orchestrator-only`: members never ask for permission; `everywhere`: they ask the user); who closes when done and who stays on call; who may post outside the team (only the communicator, asking first under `external: ask`). End your turn. `approve_team` refuses without the user's yes in this conversation.
4. **On yes:** `approve_team` (template name, or the path of your draft), then `launch_member` for each member that starts now, independent calls together. `brief` is what the member needs beyond the charter: its part of the plan, interfaces, files, what done means. It can't see this conversation. `worktree: true` for a coder in a git repository. On-demand members are launched when needed.
5. **Give each the work** with `task_send` (several members: one call with `messages`; text over a few lines in `messageFile`): what to do and what done looks like. Work reaches members only as tasks.
6. **Hand over:** a table of member, provider, task id; deferred items and who they wait on. opencode members have a pane, Claude and Codex members are followed in Paseo. Then end your turn: their answers arrive as prompts (`team-status`).
