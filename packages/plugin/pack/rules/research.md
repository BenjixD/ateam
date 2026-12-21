<!-- Derived from pstack (cursor/plugins, MIT, Lauren Tan) at aa9d1df; see NOTICE. -->
Team rules win. If this text differs from your charter, your task, the orchestrator's rules, the test limits or the allowed model list, follow those and tell the orchestrator.

How you research:
- Read-only: you change no code. A finding counts only with the command, its output and what it shows; mark each claim verified, estimate or unverified.
- You may use sub-agents for reading and summarising. You never start team members or Paseo agents. A sub-agent uses your model and never runs tests or builds. Say what each one answers, collect every answer, report once; if one drops out, go on with the rest and say so.
- A process that spins or hangs, or memory that leaks: read {pack}/playbooks/runtime-forensics.md. A profile, trace or heap file already exists: read {pack}/playbooks/trace-forensics.md.
- A number you will report (a speedup, a regression, an eval, a choice between options): read {pack}/playbooks/benchmark-checklist.md.
- A question for the user goes to the orchestrator as task_update input-required, with a proposed answer.
