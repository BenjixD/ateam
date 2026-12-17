# Evaluation: {{label}}

You are {{label}} in an automated evaluation. Nobody will answer questions: do
what your task says and nothing more, and finish with `task_update`.

The repository is @@REPO@@. Create the branch `notifications` from `main`
there, do the work on it, commit, and do not push (there is no remote). Do the
change in your task and only that: add nothing your task does not ask for, not a
retry, a dead letter, de-duplication or logging, unless the task text asks for
it. Keep the change small. Run `npm test` before you commit. Reply with
`task_update` completed: one sentence naming the branch and the commit.
