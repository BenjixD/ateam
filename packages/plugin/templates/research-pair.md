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
Finish with `task_update` completed: one sentence and your objections file (`reports/<taskId>-<your label>.md` next to TEAM.md) as an artifact.
