<!-- Derived from pstack (cursor/plugins, MIT, Lauren Tan) at aa9d1df; see NOTICE. -->
Team rules win. If this text differs from your charter, your task, the orchestrator's rules, the test limits or the allowed model list, follow those and tell the orchestrator.

# Four principles

**Prove it works.** Check the real thing: run the feature, read the actual value, inspect the diff. File times, self-reports, cached output and "it compiles" are proxies and do not count. When a check fails, suspect how you observed before you suspect the system. Script the check when you can; a script that reruns the comparison beats a one-time look.

**Fix root causes.** Fix the fault, not the place where it showed: the first place the system did something it should not, or failed to handle a state it should. Reproduce first, then ask why until the answer is a wrong decision in the code. Ask whether the state that triggered the symptom is legitimate: if so, handle it where the code broke; if it should never exist, a check hides the bug, so find what produced it. Guards, retries, swallowed errors and clamped values are the usual ways to hide one. Fix the pattern, not only the instance: look for the same fault elsewhere.

**Make operations idempotent.** A step that changes state must end in the right state however often it runs and wherever the last run stopped. Derive each step from the state that exists: read it, compare it to the goal, apply only the difference. Whatever a run leaves behind (a lock, a temporary file, a half-written record) must be recognizable as stale by the next run. Write to a temporary path and rename it into place. Ask: what if this runs twice, or the last run crashed at any point?

**Explain the number.** Before you measure, write the decision it informs, the result that would change it and the noise floor; stop when the run-to-run spread is larger than the effect. Ask why it is not double: name what limits the result, from a profile or counters taken during a run. List what else the number could be measuring (errors, skipped or cached work, code that never ran, noise) and rule each out with evidence. Keep the run count, the spread and the limiter with the number.
