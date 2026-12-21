# pstack: the pin, and what we took

The text in `packages/plugin/pack/` is derived from **pstack** (Lauren Tan, "poteto"; `cursor/plugins`, folder `pstack`, MIT). It is **rewritten, not
copied**, and **nothing of pstack is loaded or run**: no skill, no mode, no hook, no dependency. This folder is a record.

- `PIN`: the commit we reviewed (`aa9d1dfec8a1e0a24e6cd71fb4f85d8ce66e75cb`, pstack 0.15.51, 2026-12-04).
- `LICENSE`: pstack's MIT text at the pin. `packages/plugin/pack/NOTICE` carries the same notice with the plugin.
- `snapshot/`: the upstream files we read, verbatim at the pin, each with `.txt` added to its name (so that no `SKILL.md` or playbook in here can be mistaken for one that loads). Not in the plugin package.
- The table below: one row per (our file, upstream file). Size and `sha256` are those of the snapshot file. `test/pack/pin.test.ts` checks every row against the snapshot, and the pin, `NOTICE` and the header line of each derived file against each other.

## Why a pin, and what it does not do

The pin says which upstream text we read, so a later look at upstream can say what changed since. It does not import any decision: what members read is our
text in `pack/`, and `test/pack/conformance.test.ts` fails the build when that text tells a member to do what our rules forbid (D1 to D9 below). Team rules win:
the first line of every file in `pack/` says so.

## Our decisions upstream must not override

| Id | Our decision | Where upstream says otherwise |
|---|---|---|
| D1 | One flat team: only the orchestrator sets the roster; a member may use sub-agents but never starts members or Paseo agents | `arena`, `swarm`, `interrogate`, "owner fans out", `Task`, `poteto-agent`; a nested orchestrator, sub-team or "team of workers" (class `nest`: a negation counts only right before the directive) |
| D2 | A sub-agent uses the member's model and never runs tests or builds | per-role model files, "pick each sub-agent's reasoning level" |
| D3 | Models only from the allowed list; GPT only through OpenRouter | `/setup-pstack`, default model names, multi-vendor panels |
| D4 | A question for the user goes to the orchestrator (`input-required`, with a proposed answer) | "never call a tool that shows a person a question", "just do it" |
| D5 | Posting (Slack, Jira, Confluence, GitHub comments) only by the communicator with the user's yes | "team chat, ticket updates proceed without asking" |
| D6 | Nothing merges without a reviewer's approval; the user or the goal may raise the bar | "the bar in your kickoff is the whole bar" |
| D7 | Our testing pattern: touched test files, one foreground full run with `--maxWorkers=2`, no `nohup` | "verify each worker", "run everything" |
| D8 | Our implementation behaviour: one worktree and branch per member, `task_update` with one sentence, our comment density | `/deslop`, stacked PRs, `origin pr create`, `/loop`, Cursor paths |
| D9 | Small prompts, no always-on mode, no re-injection | hooks that re-inject the mode after each compaction |

## Files

| Our file | Upstream file (under `cursor/plugins`) | Bytes | sha256 at the pin | How | What we kept, what we left out (decision) |
|---|---|---|---|---|---|
| `packages/plugin/pack/rules/developer.md` | `pstack/skills/poteto-mode/worker.md` | 1352 | `d051060527ab1649fb1e69d1e7d416950264f9955c3de3635c0d63569f1b90d8` | rewritten | kept: PR title and body format, ready not draft, base problem in one line. Left out: "the bar in your kickoff is the whole bar" and no review round above it (D6); "never call a tool that shows a person a question" and the stop list (D4); "if you start an agent" (D1). |
| `packages/plugin/pack/rules/developer.md` | `pstack/skills/poteto-mode/playbooks/opening-a-pr.md` | 845 | `a14cf04833cd6a3eb899fb8814759c937294d0faa3da1ef09d568f45002026b4` | rewritten | kept: type(scope): subject, the six ## headings in order, tradeoffs only for rejected alternatives. Left out: /deslop and cursor-team-kit (D8), stack follow-ups by base branch (D8), `origin pr create` (D8), rebase into small commits (our commits are small steps already). Verification names the touched test files and the one full run (D7). |
| `packages/plugin/pack/rules/developer.md` | `pstack/skills/principle-prove-it-works/SKILL.md` | 768 | `3d6c482e341974cfcb8d19ebf66fb1d4274d8673af35e36d3c231a6aa9e03f25` | rewritten | kept: one line; the full text is in playbooks/principles.md. Left out: nothing of substance. |
| `packages/plugin/pack/rules/developer.md` | `pstack/skills/principle-fix-root-causes/SKILL.md` | 1060 | `79afd7e67d8951203231f6f1ccfc7b4a1f30d8d6cdb68e92755c80012414dbeb` | rewritten | kept: one line. Left out: nothing of substance. |
| `packages/plugin/pack/rules/developer.md` | `pstack/skills/principle-make-operations-idempotent/SKILL.md` | 1052 | `76ad0a99b6ff2a05a159accfeee48412d62f62774eb8d05bbff26a1f3aa3eab5` | rewritten | kept: one line. Left out: nothing of substance. |
| `packages/plugin/pack/rules/reviewer.md` | `pstack/skills/poteto-mode/worker.md` | 1352 | `d051060527ab1649fb1e69d1e7d416950264f9955c3de3635c0d63569f1b90d8` | rewritten | kept: a problem the base already has is one line. Left out: the whole-bar rule and no review round above it (D6); never ask (D4). The merge and posting rules are ours (D5, D6). |
| `packages/plugin/pack/rules/research.md` | `pstack/skills/poteto-mode/playbooks/runtime-forensics.md` | 1287 | `79634d9bbc1a6fef3fa5c852c1c723d525f7fab45568e9637121e4afc058405f` | rewritten | kept: the pointer to the playbook and the read-only stance. Left out: see playbooks/runtime-forensics.md. |
| `packages/plugin/pack/rules/research.md` | `pstack/skills/poteto-mode/playbooks/trace-forensics.md` | 1840 | `a2d5e20b544835755407b9bdd945e2b595d2e5f826b44c438cbadf92e7efd797` | rewritten | kept: the pointer to the playbook. Left out: see playbooks/trace-forensics.md. |
| `packages/plugin/pack/playbooks/runtime-forensics.md` | `pstack/skills/poteto-mode/playbooks/runtime-forensics.md` | 1287 | `79634d9bbc1a6fef3fa5c852c1c723d525f7fab45568e9637121e4afc058405f` | rewritten | kept: the five steps and the cited-diagnosis report. Changed: step 3 ("inject instrumentation via CDP eval, or hotfix the live code without reloading") is read-only by default; changing the running process needs the task's say-so and the permissions (D8: our implementation behavior). Left out: "via the control skill" (Cursor), "pick each subagent's reasoning level" (D2, D3), the throughput-checkpoint line, hand back to Bug fix or Perf (pstack playbooks we do not have). |
| `packages/plugin/pack/playbooks/trace-forensics.md` | `pstack/skills/poteto-mode/playbooks/trace-forensics.md` | 1840 | `a2d5e20b544835755407b9bdd945e2b595d2e5f826b44c438cbadf92e7efd797` | rewritten | kept: the six steps and the report. Left out: "pick each subagent's reasoning level" (D2, D3), the guard-the-context-window skill name, the throughput-checkpoint line, route to Bug fix or Perf. |
| `packages/plugin/pack/playbooks/principles.md` | `pstack/skills/principle-prove-it-works/SKILL.md` | 768 | `3d6c482e341974cfcb8d19ebf66fb1d4274d8673af35e36d3c231a6aa9e03f25` | rewritten | kept: all of it, shortened. Left out: nothing of substance. |
| `packages/plugin/pack/playbooks/principles.md` | `pstack/skills/principle-fix-root-causes/SKILL.md` | 1060 | `79afd7e67d8951203231f6f1ccfc7b4a1f30d8d6cdb68e92755c80012414dbeb` | rewritten | kept: all of it, shortened. Left out: the "cheap always-on signal" proposal (an extra task for the member). |
| `packages/plugin/pack/playbooks/principles.md` | `pstack/skills/principle-make-operations-idempotent/SKILL.md` | 1052 | `76ad0a99b6ff2a05a159accfeee48412d62f62774eb8d05bbff26a1f3aa3eab5` | rewritten | kept: all of it, shortened. Left out: nothing of substance. |
| `packages/plugin/pack/playbooks/principles.md` | `pstack/skills/principle-explain-the-number/SKILL.md` | 1200 | `e6a3f00991f4949cf18a0b5c77dd3126ca4402b8553f88c9c7905e577512676e` | rewritten | kept: the decision before the run, why not double, what else it measures, run count and spread. Left out: the benchmark-checklist and eval skills it links to (not taken). |
| `packages/plugin/agents/orchestrator.md` | `pstack/skills/poteto-mode/playbooks/feature.md` | 2800 | `beb7b527049eab12052deac8a32e6ee7f6cf26e7ebffb3c3f5d6cead1ec7df7e` | region B1 | kept: the four-point throughput checkpoint (blocking first steps, disjoint files, split shared state before serializing, smallest safe split and "name why"), written beside the file split in each coder's task. Left out: delegating code-writing to a subagent on a configured feature model, `arena`, `architect`, `interrogate`, stacking follow-ups, "the owner fans out internally" (D1, D2, D3, D8). The roster stays the orchestrator's. |
| `packages/plugin/agents/orchestrator.md` | `pstack/skills/swarm/SKILL.md` | 2718 | `8558089df5320e4ddf61126ca3d638404341584c8307dd6d20f8984e5ae3bbd1` | region B2 | kept: done predicate, one slice and one writable output per worker, collect all answers and report once, go on with N-1 and say so. Changed: read-only work only, one task to one member who splits it across its own sub-agents, never new members. Left out: the Task tool, cloud environments, the worker model line, racing arms, respawn (D1, D2, D3). |
| `packages/plugin/agents/orchestrator.md` | `pstack/skills/swarm/SKILL.md` | 2718 | `8558089df5320e4ddf61126ca3d638404341584c8307dd6d20f8984e5ae3bbd1` | region B5 | kept: a measurement brief names the exact SHAs and the method; a result without them does not count. Left out: respawn once (the orchestrator decides). |
| `packages/plugin/pack/rules/developer.md` | `pstack/skills/poteto-mode/playbooks/bug-fix.md` | 2347 | `eef68686ea0128d36979c39ce88f5cd5c248eb4e58f1ca3229692b9902961170` | rewritten | kept: one pointer line naming the playbook and its trigger. Left out: see playbooks/bug-fix.md. |
| `packages/plugin/pack/rules/developer.md` | `pstack/skills/poteto-mode/playbooks/perf-issue.md` | 1539 | `0eb3130e34798cdc0971eb1b3582856cb81023ccab0abeb64301458660be15a1` | rewritten | kept: one pointer line naming the playbook and its trigger. Left out: see playbooks/perf-issue.md. |
| `packages/plugin/pack/rules/developer.md` | `pstack/skills/poteto-mode/playbooks/refactoring.md` | 3243 | `f11ff3c3ff0ea09d3ce2db0a3c11be3a3c11c279c04b83324723d0e0f984755b` | rewritten | kept: one pointer line naming the playbook and its trigger. Left out: see playbooks/refactoring.md. |
| `packages/plugin/pack/playbooks/bug-fix.md` | `pstack/skills/poteto-mode/playbooks/bug-fix.md` | 2347 | `eef68686ea0128d36979c39ce88f5cd5c248eb4e58f1ca3229692b9902961170` | rewritten | kept: every shipped line traces to runtime evidence, reproduce first on the real surface, binary-search the cause, smallest change, verify on the same surface, the report with failing-then-passing output. Left out: "delegate to subagents", "pick each subagent's reasoning level", the configured bug-fix model name (D1, D2, D3); the control skill, the `why`, `architect`, `interrogate` and `tdd` skills and `/loop` (not taken; D1, D8); "stage the commits so the failing repro lands first" (D8: our commits are small steps; a failing-then-passing test is kept when cheap, run by touched file, D7); asking the user to reproduce is routed through the orchestrator (D4). |
| `packages/plugin/pack/playbooks/perf-issue.md` | `pstack/skills/poteto-mode/playbooks/perf-issue.md` | 1539 | `0eb3130e34798cdc0971eb1b3582856cb81023ccab0abeb64301458660be15a1` | rewritten | kept: tie every change to a measurement, baseline then post-fix trace, the seven mantras in order, cite the number in the PR, the report. Left out: the control skill and `benchmark-checklist` (not taken; the "Explain the number" principle covers vetting the number), "delegate to a subagent using your configured perf-issue model", reasoning levels (D1, D2, D3), `architect`, `sequence-verifiable-units`, and the pointer to the Hillclimb playbook (not taken). |
| `packages/plugin/pack/playbooks/refactoring.md` | `pstack/skills/poteto-mode/playbooks/refactoring.md` | 3243 | `f11ff3c3ff0ea09d3ce2db0a3c11be3a3c11c279c04b83324723d0e0f984755b` | rewritten | kept: pin the behavior first, name the missing structure, name the target shape, subtract before you add, small steps that keep the pin green, migrate callers and delete the old API together, prove behavior unchanged, keep only if reader load drops, the report. Left out: the nine named principle and figure-it-out and architect skills (not taken; their points are in plain words), "delegate the mechanical edits to a subagent using your configured refactoring model" and reasoning levels (D1, D2, D3: a sub-agent may do the edits on the member's own files), "rebase into small ordered commits" and `Run Opening a PR` as a skill (D8: our commits are small steps; the PR format is in the developer rules). |
| `packages/plugin/skills/team-start/SKILL.md` | `pstack/skills/poteto-mode/playbooks/multi-phase-plan.md` | 1539 | `98e0ed1acc5410fd23ed52cc399346c7c3f83f9f6f7068f8cc52d95ff84ab653` | region B3 | kept: what a checkable perf criterion names (the metric, the probe, the baseline measured first, the number that fails) and that a criterion about what a user sees drives the real surface with a scenario and a pass predicate, since tests alone are not enough. Left out: the plan file, the PR ids and dependency graph, prototypes, the operator's go and review gate before merge (D1, D2, D3, D8): the spec format, its caps and who approves it are ours and unchanged. |
| `docs/goals.md` | `pstack/skills/poteto-mode/playbooks/multi-phase-plan.md` | 1539 | `98e0ed1acc5410fd23ed52cc399346c7c3f83f9f6f7068f8cc52d95ff84ab653` | region B3 | kept: what a checkable perf criterion names (the metric, the probe, the baseline measured first, the number that fails) and that a criterion about what a user sees drives the real surface with a scenario and a pass predicate, since tests alone are not enough. Left out: the plan file, the PR ids and dependency graph, prototypes, the operator's go and review gate before merge (D1, D2, D3, D8): the spec format, its caps and who approves it are ours and unchanged. |

## Code, not loaded at launch

`packages/plugin/server/autostart/evidence.ts` (G11 S3) is our own design: when the autostart job logs "paseo unknown" or an opencode server that is slow or silent, it also logs the load,
the busiest processes and the most frequent frame of a one-second `sample` of the server (a wait or running code). Nothing is signalled, but `sample` pauses the server's threads briefly: its report goes to a folder of its own that is removed again, and it is never logged. The job looks at the server again before it restarts it. It follows the pin's reading of the process-view idea
(pin `aa9d1df`); no upstream text or code is copied, so it is not a row of the table. Its header carries the credit and the precedence line.

## Not taken

`poteto-mode` itself, `worker.md` as a whole, `arena`, `swarm` and `interrogate` as skills, `autonomous-run`, `/setup-pstack`, the hooks, `principle-never-block-on-the-human`
and the multi-vendor review panels: they conflict with D1 to D9. A later PR may adapt a smaller piece (see the adoption plan in the team's reports) through the same tests.

## Bumping the pin

Read what changed upstream since the pin, rewrite only what we want, then change `PIN`, the snapshot files and hashes in the table, the header line of each derived file
and `NOTICE` in one PR (the pin test fails on a half bump). Do not loosen `conformance.test.ts`'s patterns or add an allowed sentence without the user's yes.

## Scripts

Not text for members, so not in the table (the table and the snapshot are for `pack/`): `scripts/worktree-audit.mjs` is a rewrite of
`pstack/skills/poteto-mode/scripts/worktree-audit.sh` (6317 bytes, sha256 `06be04b38346ded24ce761d373726f98cd9b9737f20ec98214e88b5f08f521b8`, read at the pin) and of the audit step of its playbook
`worktree-cleanup.md` (2920 bytes, sha256 `2d4d3dcc9e4ddff4770c5f2a254c7915e6bbed968861cfa0c3c45bd04f99b3a5`). Taken: the read-only audit, its columns (size, age, merged, dirty, remote, PR) and its buckets, and
the rule that the bucket is advice and nothing is deleted by the script. Changed: the owner comes from our `team.json` and the last use from opencode's
session store (not Cursor transcripts); `MERGED` is not fetched (read-only); unpushed work is never `safe` unless merged (a branch's origin ref counts only when it is the local tip), a locked worktree is held, an unreadable one is `review`, git runs with `--no-optional-locks`, and printed commands are shell-quoted; local branches and
checkouts git does not list are reported. Left out: every deletion, the simulator and cache clean-up, and the sub-agent fan-out over transcripts.

## Marked regions

Text that lands in one of our own files (not under `pack/`) sits between `<!-- pstack:begin IDS (credit) -->` and `<!-- pstack:end -->`, starts with "Team rules win", and is scanned by `test/pack/regions.test.ts`
(every pattern of `pack/`, in every file, `agents/orchestrator.md` included: a second or nested orchestrator, a sub-team or a started member is flagged; a separate check keeps the region from naming a tool that adds members). A
file may hold at most 1 KB of regions. The rows above with "region" in the How column are these.
