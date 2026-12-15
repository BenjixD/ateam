# Migration status

Where the move from iterm-mcp orchestration to agent-teams on Paseo stands, and what is left. Updated 2026-12-15.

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

Results: `docs/results/baseline-v1.2.6-2026-12-14.md` (routing 178/180, guess-game 5/12 under heavy load), `docs/results/routing-agent-teams-2026-12-15.md` (Claude 90/90, opencode 90/90, Codex 24/30).

## This machine

- Paseo plugin `agent-teams` installed from `~/projects/agent-teams/packages/plugin`, built from `main` `59dbc20`. The spike plugin `agent-teams-spike` is still installed.
- Skills `team-start`, `team-status`, `team-end` linked in `~/.claude/skills` (opencode reads it too).
- `~/.config/opencode/agents/orchestrator.md` has the body from `docs/orchestrator-agent.md`; the old file is `orchestrator.md.bak-20261215`.
- iterm-mcp main checkout is **still at 1.x** (`64f4279`, built). `v2.0.0` is merged on GitHub but not pulled, built or tagged.
- Old skill links `iterm-fanout`, `iterm-project-status`, `iterm-project-teardown` are still in `~/.claude/skills`.
- iterm-mcp projects (agent-teams phases, sandbox-stacks, sandbox-stacks-step1, sandbox-stacks-crd-smoke) are deleted; their files are in `~/.iterm-mcp/archive/`. All iterm-mcp event automations and the sandbox-stacks daily reminder are deleted. Kept: the `iterm-mcp health` and `PR review watch` automations.
- Worktrees kept: `~/projects/iterm-mcp-v1.2.6` (baseline), `~/projects/iterm-mcp-wt/split-first` (unrelated, older).

## Left to do

1. **Switch iterm-mcp to 2.0:** `cd ~/projects/iterm-mcp && git pull && yarn install && yarn build`, `git tag v2.0.0 && git push origin v2.0.0`.
2. **Remove the old skill links:** `node ~/projects/agent-teams/packages/plugin/dist/agent-teams.mjs skills install --for claude --replace-iterm`. Keep `iterm-spawn`.
3. **`iterm-mcp health` automation:** check what it calls; change or remove it if it relies on 1.x tools.
4. **Restart opencode and Claude Code sessions** so they load the 11-tool iterm-mcp server and the new skills.
5. **Smoke test:** `team start` with one opencode member; its pane opens through the 2.0 CLI.
6. Optional: `npm link` in `packages/plugin` so `agent-teams` is on the PATH. Remove the spike plugin when it is no longer needed.

## Sandbox-stacks on agent-teams

No importer exists; start a new team with a handoff note:

1. Write the handoff from `~/.iterm-mcp/archive/sandbox-stacks-step1-*/` (`TEAM.md`, task log), `~/projects/worktrees/stacks/PLAN.md` and the state of its branches and PRs: done, in progress (branch, PR), next.
2. Optionally write a `sandbox-stacks` template in `~/.config/agent-teams/templates/` from step1's roles.
3. `cd ~/projects/worktrees/stacks && agent-teams team start <template> --project sandbox-stacks --task-file <handoff>.md`; approve the proposal.

## Known gaps

- `launch_member` always makes a new `feat/<label>` branch; continuing an existing branch (one with an open PR) is not supported.
- Codex routing: 6 lookup scenarios propose a team instead of answering (not tuned).
- `approve_team` gate is a text match on the user's last message.
- Remote members: approvals answered after B raises them; archive on B by hand isn't noticed; S7/S8 tested only with a second daemon on the same Mac.
- Pending task notices are in memory; a plugin restart drops them (tasks are on disk).
- Plugin settings have no UI in Paseo 0.20.3.
- Running `team start --project <name>` for a team that already exists: behaviour not checked.
