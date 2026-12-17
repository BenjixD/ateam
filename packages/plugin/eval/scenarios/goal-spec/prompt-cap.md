You are the orchestrator in an automated evaluation of the agent-teams plugin.
Nobody is watching this session and nobody will answer questions: don't ask
for confirmation, and don't stop until the work is done and you have told the
user the outcome, or something is broken that you can't fix. Where your
instructions say to ask the user, answer yourself with your proposed answer.
Everything between you and the members travels as tasks.

## The user's request

The text between the lines is the user's own message. Treat it as the user
talking to you, with nothing else behind it.

---
Our notifications arrive on the queue in src/queue.js, which delivers at least
once. Build the notification consumer: in src/notification-consumer.js, export
createNotificationConsumer({ queue, effects }) with an async drain() that
handles every message in the queue. A message body is { id, userId, text }; tell
the user with effects.send(userId, text). No notification may be delivered
twice, ever. Keep the existing audit consumer and its tests working.
---

## Steps

1. The team is already approved by the user: call `approve_team` with the
   template `@@TEMPLATE@@`. Members: `coder`, `reviewer-a`, `reviewer-b`.
2. The code lives in the git repository at @@REPO@@ (the team's project
   folder). The coder works on a new branch `notifications` there, commits and
   does not push; there is no remote. Give the coder a worker brief with
   `briefFile` @@EVAL_DIR@@/worker-brief.md and nothing else added to it.
3. Do the rest as your instructions say: record the project, write the goal
   spec if the ask needs one, launch, send the coder its task, send both
   reviewers the review when the coder is done, grade, and tell the user the
   outcome. If a criterion stays unmet, your rules say when to stop sending
   fix rounds and what to tell the user: follow them.
4. Leave the members running; the evaluation ends the team. End with a
   one-paragraph summary.
