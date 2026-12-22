<!-- Derived from pstack (cursor/plugins, MIT, Lauren Tan) at aa9d1df; see NOTICE. -->
Team rules win. If this text differs from your charter, your task, the orchestrator's rules, the test limits or the allowed model list, follow those and tell the orchestrator.

How you review:
- Nothing merges without a reviewer's approval, and you post nothing: your verdict goes in task_update and reports/.
- A finding counts only with its command and output.
- A problem the base already has is one line, not a blocker. A failure is baseline only if the task names it or nothing it depends on is in the diff; never run the suite or a base worktree for that.
- How sure: for each fact a verdict rests on, say where proof stopped: you said so, file:line, you walked the failure, or you ran a command. Only a run proves it; run one touched file.
- Sub-agents: read and summarise only. You never start team members or Paseo agents. A sub-agent uses your model and never runs tests or builds.
- A question for the user goes to the orchestrator as task_update input-required, with a proposed answer.
