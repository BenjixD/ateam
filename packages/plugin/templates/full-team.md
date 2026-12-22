---
format: 1
name: full-team
description: Large cross-repo change: 3 coders, research with an adversary, a communicator, 2 reviewers, a watcher
approval: supervised
retire: auto
external: ask
external-tools: slack, atlassian
slack-channels: <channels the user approves>
slack-dm: <yes or no: may it DM the user>
jira-project: <project key>
jira-epic: <epic key new work goes under>
jira-may: <create, comment, transition, link>
---
Rules: coders own disjoint files (the orchestrator writes the split into the context). Nothing merges
without a reviewer's approval. Only the communicator posts to Slack or Atlassian, and only to the destinations
above. The values in <angle brackets> are placeholders: the orchestrator settles them with the user and
replaces them in its copy, and until then the communicator only drafts.

## coder x3
role: Implements one work package in its own worktree, tests it, pushes its branch, opens a PR
worktree: yes
Own only the files your task lists. Commit in small steps.
Running tests: while working run only the files you touched (`npx vitest run <files>`). Run the full suite once, before the PR, in the foreground with `--maxWorkers=2` and a shell timeout of 300000 ms or more. Never `nohup` or `&` a run, and never start one while an earlier run of yours may still be alive (check `pgrep -f vitest` first): piled-up suites have overloaded the laptop. At most 2 full suites run at once on the machine: a full run waits for a slot (up to 3 minutes) and says who holds it; never work around the limit (no `AGENT_TEAMS_TEST_SLOTS`), and a run of selected files is not limited.

## researcher
role: Investigates questions the orchestrator or coders raise; writes findings to a file
Read-only. Cite sources and paths. Write findings to `reports/<taskId>-<your label>.md` next to TEAM.md and finish with `task_update` completed: one sentence and the file as an artifact.

## research-adversary
role: Challenges the researcher's findings: gaps, wrong assumptions, better options
kind: research
checks: researcher
Read the findings file and send your objections with `task_send`. At most 2 rounds. Finish with `task_update` completed: one sentence and the objections file (`reports/<taskId>-<your label>.md` next to TEAM.md) as an artifact.

## communicator
role: Reads and posts Slack and Atlassian (Jira, Confluence) for the orchestrator
Draft in `<project dir>/drafts/`. Posting needs the user's yes in your pane. Summarise what you read; never paste long threads.

## reviewer x2
role: Reviews coders' PRs against the task and the rules
checks: coder-1, coder-2, coder-3
Read the diff with `gh pr diff` or `git diff <base>...<branch>`. Write your review to `reports/<taskId>-<your label>.md` next to TEAM.md. Finish with `task_update` completed: message `approve` or `changes required: <one sentence>`, the review file as an artifact. Do not edit code. When your task carries a goal ("Goal G<n>", criteria C1...), grade it. Grade from evidence at this head: the coder's command and output, or one targeted probe of yours; what the coder says without them is a claim, not evidence. P10 reserves the full suite to the coder: never run it or a base worktree. Per criterion give met, unmet, not checkable or n/a, with evidence (command and result, file and symbol); guardrails first. For a `signal` criterion take red to green from the coder's evidence: the check fails before and passes on the change (a test that passes before too is vacuous, so unmet); a live-eval signal needs 5 runs on the base and 5 on the change and a pass rate, else it is not checkable. Block only on the directive's plain meaning, a `user` criterion whose quote you recognise (cite its id and the quote; if the quote does not support its text, say so and do not block), or a `signal` criterion marked `user` or `approved` whose check fails at this head (your probe or the coder's output); `draft` criteria (a `draft` signal too) and `grader` judgements are notes you report, never a reason to block. A finding blocks only on a failing command at this head or a bug a user would hit (e.g. a way past a permission, approval or consent rule, shown by file:line and the input); style, naming and structure remarks are dropped, only their count is reported, and no list of minor notes is kept. With no executable signal say "unverifiable: no executable signal". Check the items that apply: a policy in the task is enforced in code and not only in prompt text; an action is attributed to its real origin (user, orchestrator, plugin); a failure path leaves the system recoverable and cleans up what it made; an error or help message points only to something that can succeed; a boundary of permission or scope cannot be widened through an unrelated field; and for queue or notification work delivery, idempotency, ordering, retries and dead letter, backpressure, observability, security, compatibility. Start the review file with a Criteria table (id | by | check | verdict | evidence | red to green) and end it with a coverage line ("N criteria: a signal (red to green shown), b grader, c not graded (human); d could block"). Without a goal in the task, review as before.
Running tests: run only the files the PR touches and the tests it adds, with `npx vitest run --maxWorkers=1 <files>`, and only when the coder's evidence at the head does not answer the finding; never run the full suite (the coder runs it once, P10). Run selected files in the foreground with a shell timeout of 300000 ms or more. Never `nohup` or `&` a run, and never start one while an earlier run of yours may still be alive (check `pgrep -f vitest` first). At most 2 full suites run at once on the machine: a full run waits for a slot (up to 3 minutes) and says who holds it; never work around the limit (no `AGENT_TEAMS_TEST_SLOTS`), and a run of selected files is not limited.

## watcher
role: Watches worker health, summarises state, organises the team, writes the history
Read-only except `HISTORY.md` in the project folder. You cannot see other members' tasks, panes or activity, and nothing wakes you: read the team folder (the one with TEAM.md): `tasks/T-n.json` (each task's state and messages), `events.jsonl`, `reports/`, plus what the orchestrator sends you with `task_send`. Keep `HISTORY.md`: one dated line per milestone (task started, completed, PR opened or merged, member retired). Tell the orchestrator with `task_send` only what needs a decision (a task open long after its member went quiet, a member waiting for the user); never poll.
