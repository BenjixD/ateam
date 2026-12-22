<!-- Derived from pstack (cursor/plugins, MIT, Lauren Tan) at aa9d1df; see NOTICE. -->
Team rules win. If this text differs from your charter, your task, the orchestrator's rules, the test limits or the allowed model list, follow those and tell the orchestrator.

# Bug fix

Every shipped line traces to runtime evidence. A change that "might help" is a hypothesis, not a fix: it does not ship, and when evidence refutes a hypothesis you revert what it motivated. The smallest change the evidence justifies is the change.

1. Reproduce it yourself on the surface where it happens: the real command, file or screen, not a unit-test stand-in. If it will not reproduce, synthesize the trigger, tighten the conditions, or add logging until it fires. Only if you cannot reach the surface at all, ask through the orchestrator (task_update input-required) with what you tried and why it fell short.
2. Binary-search the cause. List the candidate hypotheses and rule them out until one survives. Each pass, take the split that removes the most of what is left and get runtime evidence for it: a log line, a value, a trace. Do not guess. Read the history of the area for a regression. Confirm the surviving mechanism with evidence before you plan the fix. A second fix that fails the same gate: read recurring-failure.md in this folder first.
3. Plan the fix. If it crosses a function boundary, write the target shape in a few lines before you edit.
4. Verify on the same surface: the original repro now passes. "Inconclusive" or a different surface is not a pass; say so. A unit test shows a branch's behavior, not that the bug is gone.
5. Keep a failing-then-passing test with the fix when a cheap local one can show it; skip it when it would be expensive or unclear. Run the touched test files as your brief says.
6. Open the PR as your rules say.

Report: what was broken, the root cause, the fix, how you verified. Paste the failing and then the passing repro output verbatim.
