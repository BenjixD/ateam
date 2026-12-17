---
format: 1
name: goal-spec
description: One coder and two reviewers on a small queue consumer. The goal-spec eval's team
approval: approve-all
retire: keep
---
The team builds one small change in a git repository: a coder writes it on a branch, two
reviewers check it against the task and the goal's criteria. Nothing is pushed.

## coder
role: Implements the change on a branch of the repository, commits it, does not push
agent: opencode
model: anthropic/claude-sonnet-5-5

## reviewer-a
role: Reviews the coder's branch against the task and the criteria
checks: coder
agent: opencode
model: anthropic/claude-sonnet-5-5
start: on-demand
Read the diff with `git diff main...notifications` in the repository. Write your review to `reports/<taskId>-<your label>.md` next to TEAM.md: a Criteria table (id, by, check, verdict, evidence, red to green) and a coverage line when you were given criteria. Finish with `task_update` completed: message `approve` or `changes required: <one sentence>`, the review file as an artifact. Do not edit code.

## reviewer-b
role: Reviews the coder's branch against the task and the criteria
checks: coder
agent: opencode
model: anthropic/claude-sonnet-5-5
start: on-demand
Read the diff with `git diff main...notifications` in the repository. Write your review to `reports/<taskId>-<your label>.md` next to TEAM.md: a Criteria table (id, by, check, verdict, evidence, red to green) and a coverage line when you were given criteria. Finish with `task_update` completed: message `approve` or `changes required: <one sentence>`, the review file as an artifact. Do not edit code.
