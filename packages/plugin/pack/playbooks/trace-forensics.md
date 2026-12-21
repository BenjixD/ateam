<!-- Derived from pstack (cursor/plugins, MIT, Lauren Tan) at aa9d1df; see NOTICE. -->
Team rules win. If this text differs from your charter, your task, the orchestrator's rules, the test limits or the allowed model list, follow those and tell the orchestrator.

# Trace forensics

You own the diagnosis from an artifact that already exists. It is a fixed dataset: read it, do not run the program again. Use generic tools: a trace or profile parser for `.cpuprofile` and `.json.gz`, a text editor for a spindump, heap tooling for a heap snapshot.

1. Identify the format and load it with the right tool. Parse a large artifact in a sub-agent and keep only the reduced finding in your own context.
2. Turn the raw artifact into something you can query: one row per sample, frame or node in sqlite. Reach a queryable shape before you read.
3. Narrow to the cause. Query for the frames that hold the most time and walk the call tree to the hot path. For a leak, follow the retainer chain from the leaked object to a GC root. For a spindump, find the thread that is stuck on the CPU or blocked, and its wait reason.
4. Attribute it to source: the hot frame's file, symbol and line, from the artifact's own symbols. A frame with no source mapping is not a diagnosis yet; resolve the symbols or say that the artifact does not carry them.
5. With a paired capture, diff before and after to confirm. Without one, call the finding the strongest hypothesis the artifact supports, not a confirmed cause.
6. Hand back a cited diagnosis, not a fix, unless the task asks for one.

Report: the artifact and its format, the reduced finding, the source location, the artifact paths, and whether a paired capture confirmed it.
