# Goals

How the team turns a user's directive into a goal it can check, and how it is graded. Design: `research/goals-engineering.md`. Terms are in `glossary.md` (Goal, Spec, Criterion, `by`, Grade, Climb, Amend). Phase 1a, the first slice, is a prompt change plus the evals and audit in `docs/evals.md`: no new tools, no new state files.

## The loop

1. **Spec.** The orchestrator turns the user's request into a goal: `Spec G<n> v1 (proposed)` in `PROJECT.md`, written with `project_update`. It asks at most three questions, each with a proposed answer, and does not wait for the answers: it launches with the proposals and amends if the user answers differently.
2. **Work.** The coder's task carries the criteria; so do the reviewer tasks (not the coder's report on its own work).
3. **Grade.** Each reviewer writes a Criteria table and a coverage line. Only `user` and `approved` criteria can block; a `draft` is graded and reported, never blocking. A `signal` criterion is a test: it must fail on the base and pass on the change.
4. **Tell.** The orchestrator's outcome message ends with the coverage line (`G1 graded: 5 criteria: 3 met, 1 unmet, 1 not checkable`).
5. **Amend.** A correction from the user, or what the work shows, rewrites the spec (below).

## The spec

```
Spec G1 v1 (proposed)
Directive: "<the user's words>". Why: <a> -> <b>. Outcome: <what is true if it worked>. Signal: <what will be measured>.
Criteria (at most 7):
C1 [signal; user "<quote>"] <text>; how: <the test or command>
C2 [grader; draft] <text>; how: <what the reviewer looks at>
C3 [human; approved] <text>; how: <what the user looks at>
Not (draft): <what is out of scope>. Horizon: <when it is done>. Review: <who grades>. Alternatives: <what else was considered>.
Questions: Q1 <question> (proposed: <answer>)
```

- A section ends at a blank line, a heading or the next `Spec` header. A new version goes in place of the old one and the version number goes up.
- `check` is `signal` (a test or measurement that can fail), `grader` (a reviewer reads the change) or `human` (the user looks). A goal with no `signal` criterion cannot be shown to work: it is reported as **unverifiable**, and the tally counts it.
- `by` is `user`, `approved` or `draft`. A `user` criterion carries a `"quote"`: words the user typed, character for character. The audit checks that. A hedged phrase ("maybe", "might", "someday") stays a draft.
- The audit's parser (`eval/audit/spec.ts`) also reads the bulleted and table forms in the design, and `approved` as a `by` value.

## Amend

The user corrects the outcome ("that is not enough: failures must never disappear"). The orchestrator:

1. rewrites the spec with the version bumped (`v2`), a new criterion `[signal; user "<the correction, verbatim>"]` and the non-goals changed;
2. forwards the change to the open tasks of the goal (`task_reply`) and tells the user the difference in a line or two;
3. records a lesson scoped to the goal in `HISTORY.md`.

If the first outcome or signal was wrong, that is a **climb miss**; the amend says which field (`climb miss: signal`). Inferred or written, the audit counts it.

## The quote rule and the audit

A `user` criterion is only as good as its quote. `eval/audit/` checks every `Directive` and criterion quote against the user's own messages in the orchestrator's timeline (not what the plugin queued: `[task …]`, `[team …]`, `[permission …]` prompts are dropped). Verbatim up to whitespace passes; a case or punctuation difference is `near` (a warning); anything else is an error and the command exits 1. Also reported: review tasks per PR against PR #30's four, unmet-in-a-row streaks per criterion (the cap is three; a goal is graded in at most five rounds per artifact), and what the user did with each spec (`ok`, `edit`, `answer`, `ignore`).

Reactions are inferred from the timeline unless a `Spec G5 reaction: ok|edit|answer|ignore` line in `HISTORY.md` or `PROJECT.md` says otherwise; an inferred `answer` that was not a yes is marked uncertain.

## The stop rule

After about ten specs, `tally` reports whether to continue or fall back to the baseline (the checklist, B0, plus the coverage line). It falls back if:

- (a) fewer than 30% of specs got a user reaction (ok, edit or answer);
- (b) fewer than 30% of specs had a blocking criterion beyond the directive;
- (c) more than 50% of goals ended unverifiable;
- (d) harm: more than 50% of tagged findings were `rejected-irrelevant`, or review rounds per PR are above PR #30's four.

The thresholds are judgement defaults, in `eval/audit/tally.ts`. Until ten specs exist the tally says "not enough specs yet" and shows what would trip so far.

## Before phase 1b

`eval/audit/calibration/` is the gate: ten seeded defects in a small queue consumer PR, a clean PR, and three reviewer arms (B0 checklist; S1 spec and criteria; S1+anchor, S1 plus the coder's report). S1's miss rate must be at or below B0's, and S1+anchor must not be worse than S1 by the margin set before the run. How to run it: `docs/evals.md`, "Goal-spec eval and audit".
