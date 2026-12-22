# Migration status

Where the move from iterm-mcp orchestration to A-team (agent-teams) on Paseo stands, and what is left. Updated 2026-12-17.

## Done

| Phase | Where |
| --- | --- |
| 0 Spikes S1-S6, S9, S10 | `docs/spikes.md` |
| 1 iterm-mcp window tools, pane groups, CLI | iterm-mcp #89 |
| 2 Plugin skeleton, `team start`, pane hooks, team provider profiles (S10) | #1 |
| 3 Tasks, `launch_member`, guess-game eval, token measure | #2 |
| 4 Approval modes, external-posting rules, `approve_team` gate | #3 |
| 5 Worktrees, retire, resume, `team end` | #4 |
| 6 Remote members, option a; S7 pass, S8 fail (no plugin RPC in the SDK) | #5 |
| 7a iterm-mcp 2.0, the thin shim | iterm-mcp #90 (`f087a0c`), lockfile fix `72aefcf` |
| 7b Skills `team-start` / `team-status` / `team-end`, `skills install`, routing eval | #6 (`59dbc20`) |
| 8 `agent install`; the four built-in templates as files in the repo, overridden by `~/.config/agent-teams/templates`; `templates list`, `show` and `copy` | #7, #8 |
| 9 The session is the orchestrator: `team adopt`, `attach`, `migrate`, `start --spawn`; one identity record; state in `~/.agent-teams/{projects,teams}/<id>`; behaviour tests | #9 to #12 |
| 10 The CLI gives up on a dead or stuck daemon (connect and per-call timeouts) and redacts secrets in what it prints | #14 |
| 11 No iTerm pane for the orchestrator unless `--spawn` | #15, iterm-mcp #91 |
| 12 Outcomes-only orchestrator reporting; one-line notices | #16 |
| 13 `autostart install`, `uninstall` and `status` (launchd), and the README setup guide | #17, #18 |
| 14 Resume restores the bound `task_update`; a member Paseo re-archives during resume is not counted as back | #19 |
| 15 Glossary (`docs/glossary.md`); the project record (`project_update`, `PROJECT.md`) and the brief check; the renames (`[permission]`, `provider:`, team, task update, `label`, `retire: auto`, permission policy, replace and resume, policy class) | #34, #35 |
| 16 `launch_member` continues an existing branch (`branch`), fetched from `origin` when it is not local | #36 |

Results: `docs/results/baseline-v1.2.6-2026-12-14.md` (routing 178/180, guess-game 5/12 under heavy load), `docs/results/routing-agent-teams-2026-12-15.md` (Claude 90/90, opencode 90/90, Codex 24/30).

## This machine

- Paseo plugin `agent-teams` installed from `~/projects/agent-teams/packages/plugin` (the checkout's `main`; it was `59dbc20` on 2026-12-15; after a `git pull` rebuild and `paseo plugin reload agent-teams`, see the README). The spike plugin `agent-teams-spike` is still installed.
- Skills `team-start`, `team-status`, `team-end` linked in `~/.claude/skills` (opencode reads it too).
- `~/.config/opencode/agents/orchestrator.md` is a link to `packages/plugin/agents/orchestrator.md` (`ateam agent install`), and `~/.local/bin/ateam` (and the `agent-teams` alias) runs this checkout's bundle; the old file is `orchestrator.md.bak-20261215`. In a plain session the agent asks for the template and task, then adopts the session with `team adopt` (before 2026-12-15 it asked for a project folder and handed off with `team start`; that is now `team start --spawn`).
- iterm-mcp main checkout is at 2.0 (`72aefcf`, clean build, tagged `v2.0.0`): 11 tools, CLI unchanged.
- Old skill links removed; `iterm-spawn` (shell panes only) stays.
- iterm-mcp projects (agent-teams phases, sandbox-stacks, sandbox-stacks-step1, sandbox-stacks-crd-smoke) are deleted; their files are in `~/.iterm-mcp/archive/`. All iterm-mcp event automations and the sandbox-stacks daily reminder are deleted. The `iterm-mcp health` automation is deleted too (it only kept the 1.x event feed alive). Kept: `PR review watch`.
- Worktrees kept: `~/projects/iterm-mcp-v1.2.6` (baseline), `~/projects/iterm-mcp-wt/split-first` (unrelated, older).

## Switch-over (done 2026-12-15)

iterm-mcp 2.0 pulled, clean-built and tagged `v2.0.0`; old skill links removed; `iterm-mcp health` automation deleted. Smoke test: `team start` (now `team start --spawn`) in a throwaway repo, one opencode member added with `paseo run --workspace`, both panes opened in the team's group through the 2.0 CLI, `team end` retired the member, closed the panes and archived the workspace.

Left for the user: restart opencode and Claude Code sessions so they load the 11-tool server and the new skills. Optional: `npm link` in `packages/plugin` so `agent-teams` is on the PATH; remove the spike plugin when no longer needed.

## Sandbox-stacks on agent-teams

No importer exists; start a new team with a handoff note:

1. Write the handoff from `~/.iterm-mcp/archive/sandbox-stacks-step1-*/` (`TEAM.md`, task log), `~/projects/worktrees/stacks/PLAN.md` and the state of its branches and PRs: done, in progress (branch, PR), next.
2. Optionally write a `sandbox-stacks` template in `~/.config/agent-teams/templates/` from step1's roles.
3. In a plain opencode session, ask for the team and give it the handoff note: the session adopts itself (`ateam team adopt <template> --task-file <handoff>.md`, then the move and one more message) and proposes the team in the same conversation; approve it there. (From a script or a Claude Code/Codex session: `ateam team start <template> --spawn --dir ~/projects/worktrees/stacks --project sandbox-stacks --task-file <handoff>.md`.)

## The session is the orchestrator (done)

`team adopt`, `team attach`, `team migrate` and `team start --spawn`; the UUID team id and the `~/.agent-teams` folders; one identity record (`team.json.orchestrator`) for every tool, task, hook and route. Decisions and contracts are in `docs/design.md` 6.7; timeouts, redaction, autostart and recovery in 6.8. Not covered: Claude Code and Codex sessions as the orchestrator (they use `--spawn`), an already open TUI with a typed draft, and an adopted session's own turns while the Paseo daemon is down: Paseo's bridge in opencode does not catch that error, so the fix is in Paseo. The CLI itself no longer waits for ever on a dead daemon: it stops with a message, and `team attach` after Paseo is back rebinds the session.

## Known gaps

- The evals (`eval:routing`, `eval:guess-game`) have not been run since the prompt and tool wording changed in #34 to #37; run them on the Mac after the next restart of opencode.
- Codex routing: 6 lookup scenarios propose a team instead of answering (not tuned).
- `approve_team` gate is a text match on the user's last message.
- Remote members: approvals answered after B raises them; archive on B by hand isn't noticed; S7/S8 tested only with a second daemon on the same Mac.
- Pending task notices are in memory; a plugin restart drops them (tasks are on disk).
- Plugin settings have no UI in Paseo 0.20.3.
- Running `team start --spawn --name <name>` for a team that already exists: behaviour not checked.
