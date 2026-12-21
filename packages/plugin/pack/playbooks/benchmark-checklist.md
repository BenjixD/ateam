<!-- Derived from pstack (cursor/plugins, MIT, Lauren Tan) at aa9d1df; see NOTICE. -->
Team rules win. If this text differs from your charter, your task, the orchestrator's rules, the test limits or the allowed model list, follow those and tell the orchestrator.

# Benchmark checklist

Use it before you report a number: a before and after, a regression, a choice between options. Answer each question from a run, not from reading the code. A ballpark the user asked for may be one run; still answer 4 and 7, and say it was one run.

An eval of variants (a prompt, a rule): before running, write down the variants, tasks, checks, exclusions and the gap that counts as a win. Run an unmodified control on the same tasks, and a task the change should not affect if it could over-trigger. Check deterministically before you judge by reading. Run each task at least twice; a gap inside the run-to-run range is inconclusive. Count every assigned run, dropouts too, before any slice; read the outputs yourself. If it passes too easily, suspect how you observed it first. Your task's limits on runs, spend and models win.

Before you run anything: write the claim in the words you would report ("export is 30% faster at p50 on the 60k-row set"); read the measurement script (what it times, counts and ignores); check `uptime` and the core count. If the machine is busy, find what is running; if you cannot stop it, alternate the sides and say so.

1. **Why not double?** Name the limiter: CPU per process, a profile taken in a run you do not report, I/O wait. If the load generator saturates first, you measured the load generator.
2. **Was it tuned?** Every side runs as production runs it: release build, production flags, caches as warm or cold as production sees them, same data and versions. An untuned side compares settings, not code: tune it and measure again, or pick no winner.
3. **Did it break limits?** Do the arithmetic: bytes per second against disk and network, the time saved against the time the changed piece took (removing 10% of a run makes it at most about 11% faster). A result past a limit measured something else.
4. **Did it error?** Count failures and check the outputs are right, not only present. Rejections are fast, timeouts are slow.
5. **Does it reproduce?** At least 5 runs per side, alternating A B A B. Report the median and the range; a gap inside the run-to-run range is no difference.
6. **Does it matter?** Beside a micro result, measure the path a user waits on and give the share of the whole.
7. **Did it happen?** Check the work ran inside the timed region (rows written, bytes read, the result used). Lazy code and timeouts give numbers for work that never ran.

Report: the verdict first (faster, slower, no measurable difference, inconclusive), then the number with its unit, run count, range and limiter: "p50 41 ms to 33 ms, median of 7 runs per side, range 32 to 35 ms, bound by JSON parsing on one core." It is inconclusive when you cannot name the limiter, a side ran untuned, or you could not check 4 and 7: name the gap.
