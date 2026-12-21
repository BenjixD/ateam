<!-- Derived from pstack (cursor/plugins, MIT, Lauren Tan) at aa9d1df; see NOTICE. -->
Team rules win. If this text differs from your charter, your task, the orchestrator's rules, the test limits or the allowed model list, follow those and tell the orchestrator.

# Refactoring

You own the contract. The structure changes; the behavior does not. This is not a feature (new behavior) and not a bug fix (corrected behavior). If the cleanup shows a missing feature or a real bug, split it out and ship the structural change first, against the pinned behavior.

1. Pin the behavior first. Read the affected code and its callers to learn the contract, then write a characterization test, snapshot or equivalence script that captures what it does now, before any structure moves. No coverage: write the pin first. A type check or lint is not a pin.
2. Name the structure the code is missing: the type, the owner, the invalid state to remove. Boring code stays when its shape is already clear and local. The reshape must delete branches or invalid states, not add indirection.
3. Name the target shape: the module layout, types and call graph as if you built it today. If the target crosses a function boundary, write it in a few lines before you move anything.
4. Subtract before you add: delete dead code, collapse one-caller wrappers, drop redundant validators and remove orphan references before the new shape comes in. The smallest change that reaches the target ships; a speculative cleanup that "might help" is reverted.
5. Move in small steps, each keeping the pin green. For an API reshape, migrate every caller and delete the old API in the same change: no shims, no old-and-new paths. Check every rename against the real files; renames miss usages in strings, prose and back-references. A sub-agent may make the mechanical edits on your files if you give it the exact paths, names and behavior to hold, and you read its diff.
6. Prove the behavior is unchanged on the real thing; "it compiles" is not proof. For a large reshape, add an equivalence check: a script that diffs old and new output, or a recorded baseline replayed against the new code.
7. Keep the change only if it lowers reader load somewhere. If it does not, revert it.

Report: the structure that changed, the pin you held it against, the equivalence proof, what shipped and what you reverted. No new behavior.
