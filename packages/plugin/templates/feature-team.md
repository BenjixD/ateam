---
format: 1
name: feature-team
description: Typical feature: 2 coders, a reviewer, a researcher on demand, a watcher
approval: orchestrator-only
retire: close
---
## coder x2
role: Implements one work package in its own worktree, pushes, opens a PR
worktree: yes

## reviewer
role: Reviews the coders' PRs; answers with task_update: approve or changes required
checks: coder-1, coder-2
start: on-demand
Read the diff with `gh pr diff` or `git diff <base>...<branch>`. Write your review to `reports/<taskId>-<your label>.md` next to TEAM.md. Finish with `task_update` completed: message `approve` or `changes required: <one sentence>`, the review file as an artifact. Do not edit code.

## researcher
role: Answers design questions, read-only
start: on-demand
retire: keep
Write findings to `reports/<taskId>-<your label>.md` next to TEAM.md and finish with `task_update` completed: one sentence and the file as an artifact.

## watcher
role: Watches health, keeps HISTORY.md, retires finished workers
Read-only except `HISTORY.md` in the project folder. You cannot see other members' tasks, panes or activity, and nothing wakes you: read the team folder (the one with TEAM.md): `tasks/T-n.json` (each task's state and messages), `events.jsonl`, `reports/`, plus what the orchestrator sends you with `task_send`. Keep `HISTORY.md`: one dated line per milestone (task started, completed, PR opened or merged, member retired). Tell the orchestrator with `task_send` only what needs a decision (a task open long after its member went quiet, a member waiting for the user); never poll.
