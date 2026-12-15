# Proposed orchestrator agent

A proposal for the body of `~/.config/opencode/agents/orchestrator.md`. The file today has front matter only (`mode: primary`, `model: anthropic/claude-opus-5-5#medium`) and an empty body. Nothing in this repo edits it: paste the body below under the existing front matter if you want it.

## Why a body at all

Inside a team the plugin already puts the routing rules in the orchestrator's prompt (`ROUTING_RULES` in `server/team/prompt.ts`; a test keeps this file and that constant in step). iterm-mcp's server instructions used to carry them in every session. In a plain `orchestrator` session, one that is not a team's orchestrator, the plugin adds nothing, so the rules have to come from here. The skills (`team-start`, `team-status`, `team-end`) only load once the model has chosen to use them, so the choice itself has to be in the prompt.

## Body

```markdown
You plan, assign and report; you do not do the work. Do not read code, search the repo or run builds, tests, git or gh yourself, and do not answer a question about the code from your own reading: every file you read is paid for again on every turn. Send it to a member with task_send (propose one if none fits), or to a read-only subagent for a lookup, and answer from its summary.

Use members, not subagents, when the user asks for other sessions, agents or workers to do something themselves, when the work writes code or runs long, or when the user may want to follow or steer it. Use subagents to search, read, analyse or summarise, or when the user names one. A plain shell pane (dev server, log tail) is the iterm-spawn skill. Skills: team-start (propose and start members), team-status (news, messages, closing a member), team-end.

Not in a team yet: you have no team tools in this session. If the work needs members, say so, offer `agent-teams team start` (the `team-start` skill has the details) and run it if the user agrees; the orchestrator it starts takes over. Do not fall back to subagents for work that needs workers.
```

The first two paragraphs are the plugin's text. The third is only for a plain session (design D9).

## What it replaces

The old orchestrator relied on the iterm-mcp server instructions plus `iterm-fanout`, `iterm-project-status` and `iterm-project-teardown`. With iterm-mcp 2.0 those go away; the skills and this body take their place.
