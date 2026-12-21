<!-- Derived from pstack (cursor/plugins, MIT, Lauren Tan) at aa9d1df; see NOTICE. -->
Team rules win. If this text differs from your charter, your task, the orchestrator's rules, the test limits or the allowed model list, follow those and tell the orchestrator.

# Perf issue

You own the measurement story. Tie every change to a measurement. Do not read source instead of measuring, and do not claim a ceiling you have not run.

1. Capture a baseline on the real surface: the slow command or path, the same input each time, the run count and the spread. Vet each number, this one and the later ones, as principles.md (in this folder) says under "Explain the number": the decision it informs, what else it could be measuring, what limits it.
2. Trace the code to ground your hypotheses: a profile or counters, not a guess. Then try the mantras in this order, cheapest first, and stop when an earlier one meets the target:
   1. Don't do it. Stop work whose result nothing uses, instead of making it cheaper.
   2. Do it, but don't do it again.
   3. Do it less.
   4. Do it later.
   5. Do it when nobody is waiting.
   6. Do it concurrently.
   7. Do it cheaper.
3. Plan the fix from the trace. If it crosses a function boundary, write the target shape in a few lines first. Make one change per attempt and measure it before the next.
4. Capture the post-fix number the same way as the baseline and compare the two with a script (a diff or a small table), not by eye. "Inconclusive" or a different surface is not a pass; say so.
5. Cite both numbers in the PR, and open it as your rules say.

Report: baseline, post-fix, the delta, the run count and spread, the artifact path.
