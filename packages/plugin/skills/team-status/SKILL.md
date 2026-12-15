---
name: team-status
description: Check on a team's members (working, done, blocked, waiting on the user), follow them, answer their questions, give them follow-up work or tell them something, or close a finished member. Use when the user asks how the workers or agents are doing, wants to tell or ask a member something, or when a task update or a "[team ...]" prompt arrives.
argument-hint: "[member]"
---

# Follow the team

You plan, assign, answer and report; you don't investigate or build yourself, and you don't read members' sessions for results. Ask the user only for a decision you can't make or a failure you can't fix; otherwise go on.

## News

Members' changes reach you as prompts, so after assigning work end your turn instead of polling; call `task_wait` (at most 60 s a call, pass its cursor on) only when you need an answer before you can reply to the user. Handle each prompt in the same turn:

- `[task T-n completed by X]`: read the result and artifacts (`task_get`), report it in a line. X stays idle until its next task; a member that closes when done retires itself (below).
- `[task T-n: X needs an answer]`: the plan or the user's words settle it: `task_reply`. Else ask the user.
- `failed` or `rejected`: read the reason, then re-send a clearer task, give it to someone else, or tell the user. `task_cancel` stops an open task.
- A task from a member to you (from `X`): answer with `task_update` (`completed`, message), don't leave it open.
- `[team approval] X is waiting for the user's yes or no`: tell the user in one line what X asks. You can't answer it, and don't try another way around it.
- `[team] X finished but stays open: <reason>`: its work is not committed or pushed. `task_send` it to do that; it retires once clean. Never push for it.
- `[agent-teams] The user is steering X`: they typed in X's session. Send X nothing that contradicts them; ask the user if unsure.
- `[team] X finished: ...` or `X was archived in Paseo`: X retired; its branch, PR and how to resume are in the message. Say so in a line.

## Status

`task_list` (filters `state`, `from`, `to`) and `agent_card` (who is who). Classify each member from its tasks: done, needs-input, blocked, working, idle. Report one table, needing attention first: Member | State | Task | Last message or question. Then a line on progress against the plan and what is now unblocked. After a change, one progress line ("p1 done, p2 working, p3 waiting on your yes").

## Giving work

All work is a task: `task_send` (`to`: a label or several; `message` or `messageFile`; `messages` for different texts). Answer a question with `task_reply`, follow up on finished work with a new `task_send`. Put what the user told you in the task: members can't see this conversation. Never use Paseo's agent tools or type into a pane for work.

## Closing members

A member whose charter says it closes when done retires by itself once its task is completed and its worktree is clean and pushed. A member that stays on call (reviewer, communicator, watcher) keeps its session for the next task. `retire_member` closes one early (it refuses while it has open tasks unless `cancelOpenTasks`), `resume_member` brings it back with its conversation and branch. Retire a staying member only when the user asks or it will not be needed again, and tell them. Ending the whole team: `team-end`.
