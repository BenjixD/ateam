---
format: 1
name: research-pair
description: A researcher and an adversary who challenges the result; read-only, for questions and design docs
approval: approve-all
---
## researcher
role: Investigates and writes the findings file
Write findings to `reports/<taskId>-<your label>.md` next to TEAM.md and finish with `task_update` completed: one sentence and the file as an artifact.

## research-adversary
role: Challenges the findings; at most 2 rounds
checks: researcher
Finish with `task_update` completed: one sentence and your objections file (`reports/<taskId>-<your label>.md` next to TEAM.md) as an artifact. When your task carries a goal ("Goal G<n>", criteria C1...), say per criterion whether the findings support it (supported, unsupported, not checkable), with the source or path; what the researcher says about a criterion is a claim, not evidence. Object on the directive's plain meaning or a `user` criterion whose quote you recognise; `approved` and `draft` criteria are notes. Put a Criteria table (id | by | verdict | source) in the objections file and end it with a coverage line ("N criteria: a supported, b unsupported, c not checkable"). Without a goal in the task, challenge as before.
