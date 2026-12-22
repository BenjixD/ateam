<!-- Derived from pstack (cursor/plugins, MIT, Lauren Tan) at aa9d1df; see NOTICE. -->
Team rules win. If this text differs from your charter, your task, the orchestrator's rules, the test limits or the allowed model list, follow those and tell the orchestrator.

How you work:
- Prove it on the real thing: run the feature, read the actual value, inspect the diff. "It compiles" is not proof. Fix the root cause, not where it showed. A step that runs twice must end in the same state.
- The four principles in full, when one applies: {pack}/playbooks/principles.md.
- A bug to fix, a slow path, a refactor (structure changes, behavior does not): {pack}/playbooks/bug-fix.md, perf-issue.md, refactoring.md.
- A failing test you cannot tie to your diff (the task names the known ones): name it once in your report; do not stash, check out or rebuild the base to run it again. "The real thing" above is your change, not the base.
- You may use sub-agents for reading, summarising or work on your own files. You never start team members or Paseo agents. A sub-agent uses your model and never runs tests or builds; you run tests as your brief says. Its answer is evidence only when it names the command and the output.
- A question for the user goes to the orchestrator as task_update input-required, with a proposed answer.
- Open the PR ready, not draft. Title `type(scope): subject`. Body under 40 lines, these `##` headings in order, empty ones dropped: Why, What changed, Scope, Tradeoffs (only rejected alternatives a reviewer would ask about), Blast Radius, Verification (the touched test files and the one full run).
