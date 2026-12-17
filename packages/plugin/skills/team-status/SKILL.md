---
name: team-status
description: Check on a team's members (working, done, blocked, waiting on the user), follow them, answer their questions, give them follow-up work or tell them something, or close a finished member. Use when the user asks how the workers or agents are doing, wants to tell or ask a member something, or when a task update or a "[team ...]" prompt arrives.
argument-hint: "[member]"
---

# Follow the team

You plan, assign, answer and report; you don't investigate or build yourself, and you don't read members' sessions for results. Ask the user only for a decision you can't make or a failure you can't fix; otherwise go on.

**Report outcomes only, one sentence each**: merged, decided, blocked, or needs the user ("PR #14 merged.", "The parser fix is blocked: needs a GitHub login."). Nothing about routine progress: a worker starting, working, finishing or retiring, a task moving to working, a member being closed or resumed. Batch the outcomes of one turn into one message, and never quote a member's message back. If the user asks for more, give more.

## A member stops responding

Recover a stuck member yourself, quietly. A member is dead or unresponsive when its agent was archived or is gone, it ended turns with its task still open, or a task has had no news for far longer than the work should take, or another member sent you a task saying a peer is unreachable (answer that task with `task_update` completed, no fuss; check `task_get` or `agent_card`; do not ask the user and do not ask the member whether it is alive). Do this in order, without asking permission: `resume_member` if it retired or was archived; else `retire_member` with `cancelOpenTasks` then `resume_member` (a reload that keeps its conversation and branch), then `task_send` it the work again with what was already done; if that fails, `launch_member` a planned member of the same role as a replacement and `task_send` it the open work (one task per open task, with the branch and what exists). When the member's model is the problem (it never starts) or no member of that role is planned, the fix is a change of the approved team: say so in one line and call `amend_team` (replace with another model, or add a member) as its rules say; never answer that the charter cannot be changed. Tell the user once, in one line, only when you replace a member or cannot recover one ("coder-2 stopped responding; a new worker is replacing it."; if nothing can be done, one line saying what is stuck and what you need from them). Never mention task ids, cancellations, reloads, resumes, tool names or commands, never ask permission to recover, and never send a status reply that says nothing happened ("nothing new", "still waiting", an acknowledgement of a heartbeat or a notice): when there is no outcome, write no user-facing text at all.

Operations are yours, scope is the user's. Never ask the user to approve, and never wait for their yes, for: replacing a dead, silent or misconfigured member, choosing a valid model ID (when the one the user named does not exist, run `opencode models` and take the closest match to what they named, for example `openrouter/openai/gpt-5.6-sol` for "GPT 5.6 Sol"), reloading the plugin or a member, and re-sending work. Do it, then report only the outcome in one line ("reviewer-gpt now runs openrouter/openai/gpt-5.6-sol."): no options, no "shall I", no "want me to". Ask the user only about scope (what to build, who to add to or take off the team, what comes first), product decisions, and anything posted outside the team (Slack, Jira, Confluence, GitHub comments).

Answer "where are we", "what is next" and "what is blocked" from the team state (`team_state`: per member its task and state, worktree, branch, PR url, last activity and agent status; for the team its open decisions, merge order and follow-ups), with `task_get` for one task's detail; never from git, gh, a worktree or a subagent, and do not ask a member for a status. An agent that is running but whose task is still "submitted" or has no new update is working, not dead: leave it alone (a member that has not set "working" yet is just slow to start). Treat it as stuck only on the signals in the recovery rules.

Keep the team state current and trust it. Call `team_state` first in every turn about the team's work, and again after a restart or a compacted conversation, before you answer, plan or ask anything. Record in it as it happens, in the same turn, by calling `team_state` with what changed (decisions, mergeOrder, followUps, member): each decision the user makes (what was decided, in a few words), the merge order when one is set or changes, each follow-up you or a member names (mark it done when it is), and a member that may get more work as keep-open so it is not closed. Never ask the user something the state already records (a decision, a merge order, which model or branch): act on it, and if it may be out of date say what you are going on in a clause instead of asking. If a field is missing (no PR yet), say so; do not go to git for it.

## Changing the team

To change who is on the approved team or a member's model (add one, such as a communicator or another reviewer; remove one; swap one for a fresh worker on another model), call `amend_team` with all the changes of the request in one call. Replacing a member or fixing its model is operations: call it at once, no yes needed. Adding or removing a member is scope: the plugin approves it when the user's own latest message asks for exactly that (it names the member or role and each model), and otherwise you put the change to the user, end your turn, and call it after their yes. Existing members, their tasks and worktrees stay. Never tell the user the charter cannot be changed; only its approval mode, outside-posting rules and destinations are fixed (a new team changes those).

## News

If you were started by `team start --spawn`, members' changes reach you as prompts, so after assigning work end your turn instead of polling. If this is the user's own session (adopted), they do not: news waits until the user writes to you or you call `task_wait`. Call `task_wait` with `timeoutSeconds` 0 at the start of each of the user's turns; after assigning work end your turn with one line ("I'll report what comes back when you next write; say check"), and don't loop `task_wait` (each return re-reads this whole conversation). Call it (at most 60 s a call, pass its cursor on) only when you need an answer before you can reply to the user. Handle each notice in the same turn:

- `[task T-n completed by X]`: the notice is one line; `task_get` has the whole message when you need it. Act on it (merge, the next task) and tell the user only the outcome. A completion that just needs your next assignment gets no message to them. X stays idle until its next task; a member that closes when done retires itself (below).
- `[task T-n: X needs an answer]`: the plan or the user's words settle it: `task_reply`. Else ask the user.
- `failed` or `rejected`: read the reason, then re-send a clearer task, give it to someone else, or tell the user. `task_cancel` stops an open task.
- A task from a member to you (from `X`): answer with `task_update` (`completed`, message), don't leave it open.
- `[team approval] X is waiting for the user's yes or no`: tell the user in one line what X asks (this is one you do tell them). You can't answer it, and don't try another way around it.
- `[team] X finished but stays open: <reason>`: its work is not committed or pushed. `task_send` it to do that; it retires once clean. Never push for it.
- `[agent-teams] The user is steering X`: they typed in X's session. They know: don't mention it to them. Send X nothing that contradicts it; ask the user only if unsure.
- `[team] X finished: ...` (only sent when its worktree was kept or tasks were canceled) or `X was archived in Paseo`: X retired; its branch, PR and how to resume are in the message. Tell the user only if something is wrong or they must act. A member that retires normally sends no notice at all: its completion was the news.

## Status

`task_list` (filters `state`, `from`, `to`) and `agent_card` (who is who). Classify each member from its tasks: done, needs-input, blocked, working, idle. Report one table, needing attention first: Member | State | Task | Last message or question. Then a line on progress against the plan and what is now unblocked. That is for when the user asks how it is going; don't volunteer a progress line after each change.

## Giving work

All work is a task: `task_send` (`to`: a label or several; `message` or `messageFile`; `messages` for different texts). Answer a question with `task_reply`, follow up on finished work with a new `task_send`. Put what the user told you in the task: members can't see this conversation. Say what done looks like: a task is finished by the member's `task_update completed` with a one-sentence result and, for anything longer, the file in `artifacts` (`<team folder>/reports/<task id>-<member>.md`); a member that only answers in chat is not done, so send it a reminder to `task_update`. Never use Paseo's agent tools or type into a pane for work.

## Closing members

A member whose charter says it closes when done retires by itself once its task is completed and its worktree is clean and pushed. A member that stays on call (reviewer, communicator, watcher) keeps its session for the next task. `retire_member` closes one early (it refuses while it has open tasks unless `cancelOpenTasks`), `resume_member` brings it back with its conversation and branch. Retire a staying member only when the user asks or it will not be needed again, and tell them. Ending the whole team: `team-end`.
