# Goals

How the team turns a user's directive into a goal it can check, and how it is graded. Design: `research/goals-engineering.md`. The rules the orchestrator follows are `GOAL_RULES` in `packages/plugin/server/team/prompt.ts` (the source of truth: this page restates them and must not differ; when it does, the prompt wins). Terms are in `glossary.md` (Goal, Spec, Criterion, `by`, Grade, Climb, Amend). Phase 1a is a prompt change plus the evals and audit in `docs/evals.md`: no new tools, no new state files.

## The loop

1. **Climb.** From the user's words and the project the orchestrator asks "so that...?" two or three times (directive, why, why) and stops at the first level that has an observable signal the user could judge at a glance. No signal: the criterion is a grader or human one, "add the signal" is offered, and no metric is invented.
2. **Spec.** A spec is written when the ask needs two or more members, has a non-functional side, has no obvious signal, or changes what the project aims for; a small single-member ask gets none. The orchestrator writes `Spec G<n> v1 (proposed)` as the goal's spec (`project_update` `goal`, which lands in `goals/G<n>.md`) before the first launch and does not wait for a yes: work starts on the draft, and the user's reply is the approval. Two directives with the same signal attach to an existing goal.
3. **Work.** The coder's task is the directive as worded, then the criteria that apply (at most 10 lines), then "Report what you changed and which criteria you touched". A reviewer's task is built from the spec (directive, criteria with `by`, quote and check, the checklist items that apply), never from the coder's own report.
4. **Grade.** Reviewers fill a Criteria table and a coverage line. Both reviewers grade a goal that has a `user` or `approved` criterion (of any check); otherwise one does and the outcome says "graded by <reviewer> only; no independence".
5. **Tell.** The outcome message ends with the coverage line (`G5 graded: 4 criteria: 2 signal (red to green shown), 1 grader, 1 not graded (human); 2 of 4 could block (C1 user, C3 approved)`).
6. **Amend** (below).

## The directive

The directive is binding: the user's own words, whole. The task for it carries exactly those words, verbatim however long; no size cap applies to what a member receives or to the spec section. Only the excerpt shown in the hand-over may be cut (to 300 characters, marked "excerpt"). Everything above the directive (why, outcome, signal) is a draft: shown, editable, never blocking. A claim of fact in the climb is marked "(assumed)" and becomes a criterion only if the user's words say it. Hedged words (maybe, might, perhaps, someday, could, what if, not sure, I guess) make a musing, not a requirement.

The directive is stored once. The first `goal` update sends it as `directive` and writes `Directive: "{directive}"` in the spec; a follow-up sends `directive` as `{directive}` and then only the user's new words (appended to the stored directive), and a later spec that writes `Directive: "{directive}"` keeps it. Members still read the whole words wherever the spec is rendered (goal file, snapshot, tasks); a spec that copies the directive works as before.

## The ascertained directive

The user's words may hide concepts they never said. Beside the verbatim directive (in the spec, never edited, in every task) a goal keeps an **ascertained directive**: what the team has learned the user means, and the concepts the words imply (at most 7). It is not part of the spec text (so it does not count toward the 4,000 characters): `project_update` stores it with `ascertain` ({goal, text, implied, kind, ref, quote, note}), and it is shown in `goals/G<n>.md` ("## Directive": verbatim beside ascertained, then each version) and in the goal's dialog in the sidebar.

- The first draft (`kind: climb`) comes with the spec. Each later revision is a new version that names its source: `answer` (ref: the closed question), `research` or `finding` (ref: the member, task or report), `criterion` (ref: its id, which the spec must have) or `user` (their own words in `quote`; also how they undo a revision). The same text again is not a revision.
- `goal` takes the user's whole message as `directive`, exactly as the spec's `Directive: "..."` holds it. That text, not its quote marks, is where the verbatim words end, so nothing inside it (an inch mark, a `Criteria:` line, a table) is read as the spec's own. A spec written without it is read by its quote marks, and cannot source an `ascertain` criterion until it is amended with one.
- A revision never reads or writes the spec, so the verbatim directive is unchanged by it. Who answers a revision is the team's approval mode (the existing machinery, as for a member's brief): under `supervised` (the default) and `autopilot` the plugin's question is the orchestrator's to answer, not the user's: it applies at once (the first draft too) and the orchestrator tells the user in one line with the source; only under `manual` is it kept as a proposal (`ascertainedPending`, shown in `goals/G<n>.md` and the sidebar popup, the first draft too) with a question the plugin made (goal, version, source, text, a ref). The orchestrator puts that question to the user word for word as a message of its own; the revision is not in force until the user's own typed reply to that message is a plain yes and the orchestrator calls `ascertainPending` {goal, decision: confirm}, one goal per call. The plugin reads the conversation (what the user typed only: a background result, system update or member notice is never a yes), requires the question to be the orchestrator's last message before the reply, and lets one yes confirm once (as for `team_permission`); `drop` throws a proposal away. A newer proposal replaces the waiting one.
- Both directives ride in every task of the goal, the verbatim first. The verbatim directive's plain meaning and the user's quoted criteria can block a review; an ascertained point blocks under the team's approval mode, as a revision of it applies (see Grading): under `supervised` and `autopilot` once written, under `manual` only once the user confirmed that ascertained version, and in both modes only when it cites its source; otherwise it is a note.
- A goal with no ascertained directive (every spec written before this) loads, renders and is graded as before.

## The spec

```
Spec G1 v1 (proposed)
Directive: "<the user's words, whole>". Why: <step> -> <step>. Outcome: <one line>. Signal: <what a human reads at a glance>.
Criteria (at most 7): C1 [signal|grader|human; user "<verbatim quote>" | approved | draft] <one testable sentence>; how: <command or what to look at>
Not (draft notes, at most 5): ... Horizon: one-off|ongoing. Review: PR | report | outcome message. Alternatives: ... Assumed: <what is assumed>
```

- A section ends at a blank line, a heading or the next `Spec` header. A new version replaces the old and the number goes up on every amend.
- A criterion is `user` only when it carries a verbatim quote. A yes to the section makes its other criteria `approved`; until then they are drafts, notes that never block, a drafted signal included. Under `supervised` (the default) and `autopilot` the orchestrator gives that yes itself when it writes the section; only under `manual` do they stay drafts until the user's yes.
- `check`: `signal` (a test or measurement that can fail), `grader` (a reviewer reads the change) or `human` (the user looks). A goal with no executable signal ends "unverifiable: no executable signal", with "add the signal" offered.
- Questions are queued with `ask` ({goal, key, text, proposed, cost}) and not written in the spec. At most 2 are put to the user in a message (3 when a costly irreversible fork needs one), the costliest first, each "Q<n> <question> (proposed: <answer>)", riding on a message the user is reading anyway, marked `asked` in the same turn; the rest stay queued for the next outcome message. An answer is `close`d with the user's words in `quote` and goes to the project memory. At most 4 over a goal's life, and none once the user has answered or confirmed twice. Every other unknown is an "Assumed:" line in the spec; a question asked and not answered becomes assumed on its own and is never asked again. Only a costly irreversible fork holds back the affected part.
- Read before you ask: the orchestrator reads the project (`project_update` with no input) at the start of a turn about a goal. What the user said that outlasts a goal is a `note` in the memory (`answers`, `preferences`, `lessons`, `glossary`; their quote). A question the memory already answers is refused with the answer and is applied once as "assuming, as for G1: ...", only where the situation matches. A standing preference is a `note` the moment it is said, spec or no spec. A wish about what the product does or shows is work, even when it also says how the user wants to hear from the orchestrator.
- At most 2 alternatives that would also reach the outcome sit beside the directive, never in its place.
- The audit's parser (`eval/audit/spec.ts`) also reads the bulleted and table forms in the design.

<!-- pstack:begin B3 (rewritten from pstack, cursor/plugins, MIT, Lauren Tan, at aa9d1df; see packages/plugin/pack/NOTICE) -->
Team rules win: this yields to the user's words and every rule above.
A criterion about speed, size or cost names the metric, the probe (the command or file that measures it), the baseline measured first on the same machine and state, and the number that fails. A criterion about what a user sees is checked on the real surface, by running it: its `how:` says what to run, in which scenario, and what counts as a pass. Tests alone do not show it works.
<!-- pstack:end -->

**Hand-over.** After the team table the orchestrator shows the spec in at most 10 lines, with its version and the questions, then "Say ok, edit anything, or answer". Under `manual`, on the user's next message a plain yes, and only that first message, sets the spec to approved; an edit or an answer is an amend; anything else leaves it proposed. Under `supervised` (the default) and `autopilot` the orchestrator approves the spec itself as it writes it (its other criteria are `approved`, not drafts) and says "Approved by me" in the hand-over; the user's edit or answer is an amend and their own words still override. After two specs in a row get no reaction, specs shrink to one line (directive and signal) until the user reacts to one.

## Grading and what may block

Reviewers fill a Criteria table (id, by, check, verdict, evidence, red to green). **Only these may block**: the directive's plain meaning; a `user` criterion with a quote the orchestrator recognises; an `approved` (or `user`) **signal** criterion whose check fails at this head (a reviewer's run, or the coder's command and output). **An ascertained point** follows the approval mode of a revision of the ascertained directive: under `autopilot` it blocks once written, under `supervised` (the default) and `manual` it is a note until the user confirms that version. In both modes a blocking ascertained point must cite its source, either the user's own words (a quote, a project rule or an earlier answer) or a failure a reviewer reproduced; one that cites neither is a note. The reviewer's task says the mode and whether the ascertained version is in force. A draft criterion (a draft signal too), an approved grader or human criterion, and any grader judgement are notes: reported, never a reason for a fix round. If the reviewers differ on a criterion that can block, it counts as unmet; on any other it is a one-time note.

**The cap.** Per criterion and per PR (or report), count only unmet verdicts on criteria that can block (`user`, or `approved` signal); a met verdict or a new PR resets the count. At 3 unmet in a row on one criterion, or 5 graded rounds on one PR, the orchestrator stops sending fix rounds and asks the user once, naming the unmet criteria.

## Amend

A correction that changes what success means or what to avoid updates the goal, not only the output. The orchestrator quotes the user's words, rewrites the spec (`goal` at one version more), makes a criterion `user` only if its text is the user's quote (its own wording and the test to run stay draft), names other active goals whose criteria may conflict, sends the diff in one line to the open tasks of that goal, and tells the user the diff in one line ("climb miss: signal" when they changed the outcome or signal it drafted). Only the fields the correction touches are rewritten.

A lesson is a `note` (section `lessons`, scope goal); the orchestrator offers "say yes to make this a project rule" and makes it one only on the user's next yes or a second correction of the same kind. A correction that only fixes the output is a task: it is done, with "treated as a one-off fix; say 'always' or 'from now on' if it should change the goal". When unsure, it is a task.

## The quote rule and the audit

A `user` criterion is only as good as its quote. `eval/audit/` checks every directive and criterion quote against the user's own messages in the orchestrator's timeline (not what the plugin queued: `[task …]`, `[team …]`, `[permission …]`, `[agent-teams …]` prompts are dropped). Verbatim up to whitespace passes; a case or punctuation difference is `near` (a warning); anything else is an error and the command exits 1. A `user` criterion without a quote is an error, and a hedged quote is a warning. There is no length warning: the directive and its quote have no cap.

Also reported: review tasks per PR against PR #30's four, unmet-in-a-row streaks per criterion that can block (cap 3; five graded rounds per artifact), any round that followed a capped streak, and what the user did with each spec (`ok`, `edit`, `answer`, `ignore`). Reactions are inferred from the timeline unless a `Spec G5 reaction: ok|edit|answer|ignore` line in `HISTORY.md` or `PROJECT.md` says otherwise; an inferred `answer` that was not a yes is marked uncertain.

## The stop rule

After about ten specs, `tally` reports whether to continue or fall back to the baseline (the checklist, B0, plus the coverage line). The unit of "a spec" is a spec'd directive: each distinct directive quote counts once per goal, however many times `project_update` rewrote the context or a goal was amended, and a directive attached to an existing goal is a spec of its own. The same unit is the count for "about ten" and the denominator of rules (a) and (b); each directive is judged on the spec as it stood for it. Rule (c) is about goals, at their latest version. It falls back if:

- (a) fewer than 30% of specs got a user reaction (ok, edit or answer);
- (b) fewer than 30% of specs had a criterion that can block beyond the directive (`user`, or `approved` signal);
- (c) more than 50% of goals ended unverifiable;
- (d) harm: more than 50% of the findings tagged `checklist:<item>` or `criterion:<id>` were `rejected-irrelevant` (no minimum count), or review rounds per PR are above PR #30's four.

The thresholds are judgement defaults, in `eval/audit/tally.ts`. Until ten specs exist the tally says "not enough specs yet" and shows what would trip so far.

## Before phase 1b

`eval/audit/calibration/` is the gate: ten seeded defects in a small queue-consumer change, a clean change, and three reviewer arms (B0 checklist; S1 spec and criteria; S1+anchor, S1 plus the coder's report). Each arm and PR is an isolated repository holding `main` and `change` only, so the clean implementation is never in the repository of the seeded run. Both reviewers do every arm on both PRs. S1's miss rate must be at or below B0's, S1+anchor must not be worse than S1 by the margin fixed before the run, and the matrix must be complete and valid and B0 and S1 must find at least one defect, or the verdict is `incomplete`, never `pass`. How to run it: `docs/evals.md`, "Goal-spec eval and audit".
