<!-- Derived from pstack (cursor/plugins, MIT, Lauren Tan) at aa9d1df; see NOTICE. -->
Team rules win. If this text differs from your charter, your task, the orchestrator's rules, the test limits or the allowed model list, follow those and tell the orchestrator.

# Runtime forensics

You own the diagnosis. Instrument the live process; do not theorize from source. The deliverable is a cited diagnosis, not a fix.

1. Capture a live signal on the surface where the problem happens: a CPU profile or `sample <pid>` for a spinning or hung process, a heap snapshot for a leak, a trace for a visual glitch. A real artifact, not a guess. If the tool is refused (a signed or protected process), say so and take another signal.
2. Reduce the artifact to the smoking gun: the function on the hot path, the retainer chain from the leaked object to a GC root, the loop that fires without input. Parse a large artifact in a sub-agent and keep only the reduced finding in your own context.
3. Prove the mechanism before you believe it. Add instrumentation to the running process, or change the live code without a reload, and check that the hypothesis predicts what you see.
4. Map the finding to source: the file, the symbol, the line that allocates or schedules.
5. Hand back the diagnosis, not a fix, unless the task asks for one.

Report: the signal you captured, the reduced finding, how you proved the mechanism, the source location, the artifact paths.
