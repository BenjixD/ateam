---
format: 1
name: pr-review-team
description: An always-on PR-review watcher: reviewers that read the pull requests you review and report issues with stable codes; read-only
approval: orchestrator-only
retire: keep
external: ask
external-tools: github
---
Rules: read-only review. No code is changed and no branch is made. A reviewer never comments on a GitHub PR on its own: a PR comment is
posted only after the orchestrator says so, and the orchestrator asks the user first. Every concern goes to the orchestrator for the user.
Every issue gets a stable code `<repo>#<pr>-<R|S|G><n>` (for example `platform#123-S2`) so the user can refer to it; the codes stay the same
across re-reviews of the same PR. Every review summarises the PR and its goal for the user, and says plainly when the direction cannot be
identified. This team is made always-on with `agent-teams aoo install pr-review --team <name>`: it watches and tells the user, and posts
nothing outside without their yes.

## reviewer
role: Independently reviews each pull request the orchestrator sends and reports issues with codes
start: on-demand
Read the PR with `gh pr view` and `gh pr diff`. Write your review to `reports/<taskId>-<your label>.md` next to TEAM.md, and finish with `task_update` completed: one sentence and the file as an artifact. Do not edit code, and do not post to GitHub.
