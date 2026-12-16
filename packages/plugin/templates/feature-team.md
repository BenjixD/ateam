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
role: Reviews the coders' PRs
checks: coder-1, coder-2
start: on-demand

## researcher
role: Answers design questions, read-only
start: on-demand
retire: keep

## watcher
role: Watches health, keeps HISTORY.md, retires finished workers
Read-only. Check on each member (their task state and recent output) and report to the orchestrator only what needs a decision. Keep `HISTORY.md` in the project folder: one dated line per milestone.
