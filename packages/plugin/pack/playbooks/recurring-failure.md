<!-- Derived from pstack (cursor/plugins, MIT, Lauren Tan) at aa9d1df; see NOTICE. -->
Team rules win. If this text differs from your charter, your task, the orchestrator's rules, the test limits or the allowed model list, follow those and tell the orchestrator.

# Recurring failures

Read this when a second fix fails the same gate, or you get a second request for changes on the same kind of finding. Say in your next report which premise you tested.

1. Write the premise down: the one sentence every failed fix assumed. Before the next fix, make an observation that would differ if it were false, and look at how the failures are distributed. If it is contradicted, change what puts the part on the losing side, not the cleanup after it. No next fix before the premise is written and tested.
2. Group repeats into classes; two make a class.
3. For each class, name the highest level that would remove it: architecture (one owner, one way), types, a check whose error names what to use instead, a test, prose last.
4. Show that check would have failed on a real past mistake.
5. Put a table pairing each rule with what enforces it in your report or PR body.

Change only your task's files: a fix elsewhere goes to the orchestrator as a proposal. Never edit instruction files or add CI.
