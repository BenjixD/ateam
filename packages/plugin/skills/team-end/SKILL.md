---
name: team-end
description: Wind down a whole team: check for open tasks and unfinished work, then, after the user's yes, end it so every member retires and the team's workspace closes. Use when the user asks to end, close, clean up or tear down the team, or when every member reports done. One finished member: team-status.
argument-hint: "[project]"
---

# End the team

`end_team` closes every member and then your own session. Never call it without the user's explicit yes in this conversation, even if you started this skill yourself because the work looks finished.

1. **Check.** `task_list`: note every task not `completed`, `failed`, `canceled` or `rejected` and who holds it, `input-required` first. `end_team` cancels them.
2. **Ask.** One message: members still busy, tasks that will be canceled, and that a member's worktree is closed only when its work is committed and pushed (a member can be asked, with `task_send`, to commit and push first; nobody does it for it). Wait for the yes.
3. **End.** `end_team`. Each member retires under the same checks as `retire_member`; the answer lists what closed and what stayed.
4. **Report** what closed and, for each member that stayed, why (for example "coder-2: unpushed commits"). The team keeps running then: fix it (ask the member, or the user) and call `end_team` again. Nothing is lost: worktrees with uncommitted or unpushed work and every branch are kept. A branch squash-merged and deleted on origin looks unpushed; once the user confirms it is merged they remove the worktree by hand (`git worktree remove <path>`).

From a terminal the user can end it too: `agent-teams team end [<project>]` (exit 1 when something stays).
