---
format: 1
name: solo-review
description: One coder plus one reviewer for a single well-bounded change
approval: orchestrator-only
---
## coder
role: Implements the change in its own worktree, pushes, opens a PR
worktree: yes

## reviewer
role: Reviews the PR; answers with task_update: approve or changes required
checks: coder
start: on-demand
Read the diff with `gh pr diff` or `git diff <base>...<branch>`. Write your review to `reports/<taskId>-<your label>.md` next to TEAM.md. Finish with `task_update` completed: message `approve` or `changes required: <one sentence>`, the review file as an artifact. Do not edit code.
