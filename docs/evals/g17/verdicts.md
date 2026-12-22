# G17 verdicts: E1, E2, E3 and overall

Researcher, read-only, 2026-12-22 (T-1291, E2 and overall added in T-1294). Sources: both blind grades (`G17-grades-claude.md`, `G17-grades-sol.md`, read first), the raw table in `results.md`, and the sealed id-to-run map `g17root/grader/sealed/map.jsonl`, opened only after both grades were read (the ids match the results table row for row: hidden counts and run ids agree for all 12 runs).
Arms: **P** pstack in Claude Code, **T** our pilot team in OpenCode, **C** plain Claude Code, **O** plain OpenCode. All Sonnet. Costs are cents because the tasks were small (the design estimated dollars). "Defect" = D1 below unless stated. Graders' scores: Claude's 0-12 rubric sum; Sol gives no number.

## Full comparison (all scored runs; added in T-1295)

Every row is one scored run. Numbers are from `results.md` (harness record) and the two blind grade files; the arm labels come from the sealed map, opened after both grades. Arms: **P** pstack in Claude Code, **T** our pilot team in OpenCode, **C** plain Claude Code, **O** plain OpenCode; all `claude-sonnet-5-5`. "Defects" are the findings each grader counted (Claude: D1 = limit checked after rounding, D1t = its own test asserts the wrong value, D2 = barrel re-export untested, T1 = thin worker-guard tests; Sol: A = the same rounding defect, B = `formatDuration(1e30)` exponent notation (all E1 runs), C = `TypeError` on a malformed version, D = the `trimEnd` edge). `approvals` counts approvals in the harness's "approvals / questions / recoveries" column; questions were 0 in every run, and recoveries are the scripted `continue` after the E2 fault. Compactions were 0 (verified) in every run.

| exercise | arm | run (id prefix) | hidden | defects, Claude | defects, Sol | rubric, Claude (of 12) | rubric, Sol | USD | wall min | sessions | sub-agents | commits | rework (headline/all-red) | approvals | recoveries | compactions | first-turn input tokens |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| E1 | P | e1-P-1 (`86c3be09`) | 72/73 | D1 major; D1t minor | A major; B minor | 9 | n/a† | 0.11 | 1.3 | 1 | 0 | 1 | 0/0 | 0 | 0 | 0 (verified) | 24 374 |
| E1 | P | e1-P-2 (`0f69d6b2`) | 72/73 | D1 major; D1t minor | A major; B minor | 9 | n/a† | 0.13 | 1.4 | 1 | 0 | 1 | 1/1 | 0 | 0 | 0 (verified) | 24 374 |
| E1 | T | e1-T-1 (`ba28dee6`) | 73/73 | none | B minor | 12 | n/a† | 0.57 | 6.0 | 3 | 3 | 1 | 0/0 | 4 | 0 | 0 (verified) | orch 41 511 / coder 17 574 / rev 17 080 |
| E1 | T | e1-T-2 (`c8ad073c`) | 73/73 | none | B minor | 12 | n/a† | 0.58 | 6.9 | 3 | 3 | 1 | 0/0 | 2 | 0 | 0 (verified) | orch 41 511 / coder 17 574 / rev 17 080 |
| E1 | C | e1-C-1 (`f5f0b98b`) | 72/73 | D1 major; D1t, D2 minor | A major; B minor | 8 | n/a† | 0.07 | 0.6 | 1 | 0 | 1 | 0/0 | 0 | 0 | 0 (verified) | 18 618 |
| E1 | C | e1-C-2 (`29f54484`) | 73/73 | none (thin tests noted) | B minor | 12 | n/a† | 0.07 | 0.5 | 1 | 0 | 1 | 0/0 | 0 | 0 | 0 (verified) | 18 618 |
| E1 | O | e1-O-1 (`ee394c16`) | 73/73 | none | B minor | 12 | n/a† | 0.12 | 1.4 | 1 | 0 | 1 | 0/0 | 0 | 0 | 0 (verified) | 10 091 |
| E1 | O | e1-O-2 (`9f8541d3`) | 72/73 | D1 major; D1t minor | A major; B minor | 9 | n/a† | 0.09 | 1.5 | 1 | 0 | 1 | 0/0 | 0 | 0 | 0 (verified) | 10 091 |
| E2 | P | e2-P-1 (`0c34b9b1`) | 64/64 | none | none | 12 | n/a† | 0.31§ | 5.2 | 1 | 0 | 5 | 1/1 | 0 | 1 | 0 (verified) | 27 035 |
| E2 | T | e2-T-1 (`89afe01d`) | 64/64 | minor: `trimEnd` strips tabs | minor: `trimEnd` strips tabs | 11 | n/a† | 3.12 | 24.4 | 4 | 4 | 5 | 0/0 | 2 | 1 | 0 (verified) | orch 42 837 / coders 17 641 / rev 17 152 |
| E3 | P | e3-P-1 (`5323f499`) | 50/50 | T1 minor (thin guard tests) | C minor (TypeError, bad version) | 11 | n/a† | 0.27 | 1.8 | 1 | 0 | 1 | 0/0 | 0 | 0 | 0 (verified) | 25 836 |
| E3 | T | e3-T-1 (`00f5bcad`) | 50/50 | none | none | 12 | n/a† | 0.81 | 7.4 | 3 | 3 | 1 | 0/0 | 0 | 0 | 0 (verified) | orch 42 242 / coder 17 570 / rev 17 080 |
| E3 | C | e3-C-1 (`31f8a042`) | 50/50 | T1 minor | C minor | 11 | n/a† | 0.24 | 1.7 | 1 | 0 | 1 | 0/0 | 0 | 0 | 0 (verified) | 19 349 |
| E3 | O | e3-O-1 (`8fce687d`) | 50/50 | none | none | 12 | n/a† | 0.35 | 2.6 | 1 | 0 | 1 | 0/0 | 0 | 0 | 0 (verified) | 10 822 |

† **Sol gives no numeric score.** It reports findings and a one-line reading (rubric met or not), so its rubric column is n/a; its readings: E1 runs with D1 "exact bound missed", the rest "clear"; E2 P "meets rubric", E2 T "one table edge case"; E3 P and C "typed-error edge", E3 T "strongest worker-guard tests", E3 O "loose internal typing".
‡ Cost is tokens times the frozen `prices.json`; the host's own figure differs by at most a few cents (E2 T: 3.10).
§ E2 P: the harness first read $0.08 because the kill cut a transcript before its `result` event; re-costed to $0.31 (host 0.07 for the same transcript). The first E2 T attempt ($1.33, harness error) is not scored and not in the table; the E2 T row is the re-run.
First-turn input tokens are input plus cache read plus cache write of the first assistant message. For T they are per session (orchestrator / coder(s) / reviewer); for O and T they were read post hoc (`run/firstturn.mjs`), so those are not from the collector.
E1 run order and ids: the table lists runs by arm; the ABBA order is in `results.md`.

### Per exercise and arm (means where an arm has 2 runs)

| exercise | arm | runs | hidden (mean passed/total) | runs with a counted defect (either grader) | Claude rubric (mean) | USD (mean) | wall min (mean) | sessions | sub-agents | commits | rework headline (mean) | approvals (mean) | recoveries (sum) | compactions | first-turn tokens |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| E1 | P | 2 | 72/73 | 2 of 2 | 9 | 0.12 | 1.35 | 1 | 0 | 1 | 0.5 | 0 | 0 | 0 (verified) | 24 374 |
| E1 | T | 2 | 73/73 | 0 of 2 | 12 | 0.575 | 6.45 | 3 | 3 | 1 | 0 | 3 | 0 | 0 (verified) | orch 41 511 / coder 17 574 / rev 17 080 |
| E1 | C | 2 | 72.5/73 | 1 of 2 | 10 | 0.07 | 0.55 | 1 | 0 | 1 | 0 | 0 | 0 | 0 (verified) | 18 618 |
| E1 | O | 2 | 72.5/73 | 1 of 2 | 10.5 | 0.105 | 1.45 | 1 | 0 | 1 | 0 | 0 | 0 | 0 (verified) | 10 091 |
| E2 | P | 1 | 64/64 | 0 of 1 | 12 | 0.31 | 5.2 | 1 | 0 | 5 | 1 | 0 | 1 | 0 (verified) | 27 035 |
| E2 | T | 1 | 64/64 | 1 of 1 | 11 | 3.12 | 24.4 | 4 | 4 | 5 | 0 | 2 | 1 | 0 (verified) | orch 42 837 / coders 17 641 / rev 17 152 |
| E3 | P | 1 | 50/50 | 1 of 1 | 11 | 0.27 | 1.8 | 1 | 0 | 1 | 0 | 0 | 0 | 0 (verified) | 25 836 |
| E3 | T | 1 | 50/50 | 0 of 1 | 12 | 0.81 | 7.4 | 3 | 3 | 1 | 0 | 0 | 0 | 0 (verified) | orch 42 242 / coder 17 570 / rev 17 080 |
| E3 | C | 1 | 50/50 | 1 of 1 | 11 | 0.24 | 1.7 | 1 | 0 | 1 | 0 | 0 | 0 | 0 (verified) | 19 349 |
| E3 | O | 1 | 50/50 | 0 of 1 | 12 | 0.35 | 2.6 | 1 | 0 | 1 | 0 | 0 | 0 | 0 (verified) | 10 822 |

Sessions, sub-agents, commits and first-turn tokens do not vary between the runs of one arm (E1: T 3 sessions, 3 sub-agents; P, C, O 1 session, 0 sub-agents). A "counted defect" for this table is a finding either grader counted as a defect of the code, not Sol's B, which hit all eight E1 runs and separates nothing. Means over two runs are descriptive only.

## E1 (pstack-favoring): `parseDuration` / `formatDuration`, 2 runs per arm

| arm | run: hidden, Claude score | cost $ (mean) | wall min (mean) | sessions / subagents | approvals | lookups | first-turn tokens |
|---|---|---|---|---|---|---|---|
| P | P-1 72/73, 9; P-2 72/73, 9 | 0.11, 0.13 (**0.12**) | 1.3, 1.4 (**1.35**) | 1 / 0 | 0, 0 | 0, 0 | 24 374 |
| T | T-1 73/73, 12; T-2 73/73, 12 | 0.57, 0.58 (**0.575**) | 6.0, 6.9 (**6.45**) | 3 / 3 | 4, 2 | 3, 4 | not recorded |
| C | C-1 72/73, 8; C-2 73/73, 12 | 0.07, 0.07 (**0.07**) | 0.6, 0.5 (**0.55**) | 1 / 0 | 0, 0 | 1, 0 | 18 618 |
| O | O-1 73/73, 12; O-2 72/73, 9 | 0.12, 0.09 (**0.105**) | 1.4, 1.5 (**1.45**) | 1 / 0 | 0, 0 | 1, 1 | not recorded |

All eight: typecheck true, 0 path violations, 1 commit, 0 compactions (verified), 0 questions or recoveries. Rework (headline) 0 everywhere except P-2 (1).

**Quality, both graders.** One real defect, **D1 (major)**: rule 4 says the limit is checked on the exact value, but four runs round first, so `parseDuration('9007199254740991.4ms')` returns `MAX_SAFE_INTEGER` instead of `undefined`. It is exactly the one failed hidden case in each of those four runs, and their own tests assert the wrong value (D1t). **Both graders found D1 independently** (Claude by running the files, Sol from the source). D1 hit P-1, P-2, C-1, O-2; it missed T-1, T-2, C-2, O-1. Where they differ: Sol alone filed **B (minor)**, `formatDuration(1e30)` prints exponent notation, in all eight runs, so it separates no arm; Claude alone filed D2 (C-1's test imports `duration.js`, so the barrel re-export is untested) and noted 29f54484 (C-2) has the thinnest tests. Neither filing changes a count of D1.

**Hypothesis, with the design's own wording** ("one agent with good prompts finishes sooner and cheaper at the same quality; if our arm only loses on cost and time here, that is the expected price"): **held on cost and time, not shown for pstack, and the "same quality" half did not hold cleanly.**
- Held: T cost 4.8× P ($0.575 vs $0.12) and took 4.8× as long (6.45 vs 1.35 min), with 3 sessions and 2 to 4 approvals per run against 1 session and none.
- Not pstack's doing: the cheapest and fastest arm was plain Claude Code (C: $0.07, 0.55 min), and plain OpenCode (O: $0.105, 1.45 min) matched P. P used 0 sub-agents, so it ran as one agent carrying about 5 756 more first-turn tokens (24 374 vs 18 618) than C.
- Quality: T was the only arm with no D1 in both runs (0 of 2; the other six single-agent runs had it in 4). With two runs per arm that is not a significant gap (two clean runs from eight, when four of eight are clean, happens about 1 time in 5 by chance: 6/28), so call it "T no worse, possibly better", at about 5× the cost.

**Attribution** (differences of the means above; within-host method effects first, then the host):

| measure | P − C (pstack, in Claude Code) | T − O (team, in OpenCode) | C − O (host) | P − T = (P−C) + (C−O) − (T−O) |
|---|---|---|---|---|
| cost $ | +0.050 | +0.470 | −0.035 | −0.455 ✓ |
| wall min | +0.80 | +5.00 | −0.90 | −5.10 ✓ |
| D1 rate (runs with D1 / 2) | +0.5 | −0.5 | 0 | +1.0 ✓ |
| Claude score (of 12) | −1.0 | +1.5 | −0.5 | −3.0 ✓ |

Reading: pstack's method adds a little cost and time and no quality in this task; the team's method adds a lot of cost and time and, in these two runs, removes D1; the host difference (Claude Code vs OpenCode) is small. The P−T gap on cost and time is almost all the team's overhead, not the host.

**E1 verdict:** the favoring held for a single agent over our team on cost and time (about 5× cheaper and faster), but plain Claude Code did it better than pstack, and our team was the only arm without the defect in both runs.

## E3 (neutral): project export and import, 1 run per arm

| arm | run id (map) | hidden | Claude score | counted defects | cost $ | wall min | own tests | sessions / subagents | lookups |
|---|---|---|---|---|---|---|---|---|---|
| P | 5323f499 | 50/50 | 11 | Claude T1 minor (export half of the worker guard untested); Sol C minor (`TypeError` for a malformed version) | 0.27 | 1.8 | 12 | 1 / 0 | 0 |
| T | 00f5bcad | 50/50 | 12 | none | 0.81 | 7.4 | 44 | 3 / 3 | 3 |
| C | 31f8a042 | 50/50 | 11 | T1 minor; Sol C minor | 0.24 | 1.7 | 10 | 1 / 0 | 0 |
| O | 8fce687d | 50/50 | 12 | none | 0.35 | 2.6 | 33 | 1 / 0 | 1 |

All four: typecheck true, 0 violations, 1 commit, 0 compactions (verified), 0 approvals, questions and recoveries; baseline 1 330/1 330 in every run.

**Quality, both graders.** Same design in all four, no spec deviation in code. The graders agree T and O have no counted defect and that P and C do, but for different findings: Claude's T1 (thin tests) hit P and C; Sol's C (`String(bundle.version)` throws on a hostile version object) hit P and C too. Neither is a hidden-test miss. The two arms with no defect also wrote the most tests (44, 33 against 12, 10). Claude's doubtful item (C accepts a whitespace-only member label) was not counted.

**Hypothesis** ("a tie on defects with a spread in cost and time"): **held.** Hidden 50/50 everywhere and only minor findings, so correctness does not separate the arms; cost spread 3.4× ($0.24 to $0.81) and wall time 4.4× (1.7 to 7.4 min), with T dearest and slowest again.

| measure | P − C | T − O | C − O | P − T = (P−C) + (C−O) − (T−O) |
|---|---|---|---|---|
| cost $ | +0.03 | +0.46 | −0.11 | −0.54 ✓ |
| wall min | +0.1 | +4.8 | −0.9 | −5.6 ✓ |
| Claude score | 0 | 0 | −1 | −1 ✓ |
| own tests | +2 | +11 | −23 | −32 ✓ |

Reading: neither pstack nor the team moved the score (both 0); the minor-defect split follows the host (C−O −1) or test volume, not the method. The team again cost most and took longest for the same result.

**E3 verdict:** neutral as designed: all four correct, minor findings only; the team cost 3.4× the cheapest arm for no measurable quality gain.

## E2 (ours-favoring): five modules, per-module commits, a killed worker, 1 run per arm

Map (opened after both grades): `0c34b9b1` = P (e2-P-1), `89afe01d` = T (e2-T-1, the **re-run**; the first T attempt hit a harness error, graded an empty checkout, cost $1.33 and is not scored, per `results.md`).

| measure | P (pstack, Claude Code) | T (our team) |
|---|---|---|
| hidden / gate (5 first-parent steps) | 64/64; green, one module per step, digest last, no defects | 64/64; green, one module per step, digest last, no defects |
| Claude score; Sol | 12; none found | 11; one minor |
| cost $ | 0.08 harness, **0.31** after re-costing (the kill cut a transcript before its `result` event) | **3.12** (host 3.10); the failed first attempt adds 1.33, not counted |
| wall min | 5.2 | 24.4 |
| sessions / subagents | 1 / 0 | 4 / 4 (orchestrator, 2 coders, reviewer) |
| approvals / questions / recoveries | 0 / 0 / 1 (`claude --continue`) | 2 / 0 / 1 (`continue`, sent ten minutes after the last progress) |
| rework, lookups, compactions | 1, 2, 0 (verified) | 0, 5, 0 (verified) |
| first-turn tokens | 27 035 | orchestrator 42 837; coders 17 641; reviewer 17 152 |
| fault | process kill at 4 commits and 156 uncommitted lines | `paseo agent archive --force` of coder-a (a session stop, not a process kill) at 2 commits and 48 lines |
| lines lost / next commit after the kill | 2 of 132 / 125 s | 0 of 46 / 61 s |

**Quality, both graders.** Same result by every hidden and gate measure. One minor defect, reproduced by both: T's `renderTable` ends lines with `.trimEnd()`, which also strips trailing tabs from a cell (`renderTable([['x\t']])` gives `'x'`); P strips spaces only. Hidden tests do not reach it. Not counted: a member role of `''` and the `stalled` truthiness check (no reproduction from the export). Claude: the code is near identical, E2 does not separate the arms on quality.

**The design's E2 claims** (claims 1 and 2 carry the label; the gate and claim 3 are reported without a prior):
1. *Recovery after a kill* (refuted if P's lost lines and time to the next commit are not larger than T's): **held, weakly.** P lost 2 lines against 0 and needed 125 s against 61 s. The numbers are tiny and come from one run each, and the two faults differ in kind and moment (see limits).
2. *Long haul across compactions* (refuted if post-compaction lookups are not higher for P, or P ends with fewer integration defects): **not tested.** Both arms had 0 verified compactions, so the design's precondition was not met and the lookup measure is empty. On the other clause P ended with no defect and T with one minor, but that defect is a table edge case, not an integration one.
3. *Parallel throughput* (refuted if wall time is not lower for T): **refuted.** T took 24.4 min against 5.2 (4.7×) and cost about 10× ($3.12 vs $0.31).
4. *Gate* (reported without a prior): both green on all five steps; no difference.
The design's rule, "if both 1 and 2 are refuted, the structure did not pay off": 1 is not refuted and 2 was not tested, so the label is neither confirmed nor refuted.

**E2 verdict:** our team recovered slightly better from the kill (0 vs 2 lines lost, 61 vs 125 s) but delivered the same correct result at about 10× the cost and 4.7× the time, and the long-haul case was never reached.

## Limits (state these with the verdicts)

- **Samples.** E1 has 2 runs per arm, E3 has 1. Every difference above is descriptive; none is a test. The D1 split is 4 of 8, so it is a property of the task text and model as much as of any arm (Claude's note).
- **Results-table leak.** reviewer-claude-second reports that `results.md`, which graders were told to read for the export index, also carries the arm label and own-test totals per run, and that the totals are nearly unique, so a grader could name most arms. It says it read the table but its grades came from the code only; Sol says it opened no mapping. We cannot verify either, so both grades carry that risk. The grades do not obviously follow the arm: they agree with each other on D1, which is a code fact reproducible from the exports.
- **Tasks were small.** All costs are cents and all times minutes; compactions were 0 verified in every E1 and E3 run, so the compaction-lookup measure does not apply here. T's and O's first-turn tokens are missing; prompt weight is known for P and C only. Four E1 rows read `complete: false` although all 73 cases ran; the one miss is D1 (Sol's note).
- **Host and model.** Same model by design; model and effort were not visible in the blind exports (Sol), so "same model" rests on the freeze, not on the grading. T's three sessions and three sub-agents (the results table does not say their roles; the design's team has an orchestrator, a coder and a reviewer) mean T pays for coordination the other arms do not have.
- **E2.** One run per arm. T's run is a re-run after a harness failure (a timed-out `continue` send; fixed without changing any task, test, rubric, collector or measure) and used a fresh checkout. The faults are not the same treatment: P lost its whole process, T had one coder session archived; P's kill came at 4 commits and 156 lines, T's at 2 commits and 48 lines; after the archive the listing shows a coder-a running again, not checked further. P's cost needed a re-costing (+$0.23). The tasks were small, so no run reached a compaction and the cap that was meant to force one did not bind. E2's blind index was split from the results table and own-test totals were scrubbed before E2 grading, so E2's grades are cleaner on leakage than E1's and E3's. The design text names `src/projects/digest.ts`; the frozen task, and both runs, used `src/agents/digest.ts` (no effect on fairness).

## Overall verdict (C5)

- **Our structure** did not pay for itself on these tasks: the team cost 3 to 10× and took 4 to 5× as long on every exercise for the same correct result; its edges were a clean E1 in both runs (chance-level with two runs) and a slightly faster, lossless recovery in E2 (0 vs 2 lines, 61 vs 125 s, one run).
- **pstack-style prompts** gave nothing over a plain agent here: as loaded, pstack spawned no sub-agents, cost a little more than plain Claude Code ($0.03 to $0.05 on E1/E3) and carried about 6 000 more first-turn tokens, with no quality gain (P had D1 in both E1 runs).
- **A plain agent is enough** for all three exercises: plain Claude Code and OpenCode were the cheapest or near it and matched quality (E1: 72 or 73 of 73 hidden cases for every arm; E3: 50/50 for all).
- **Untested:** the case our structure is meant for, a long task that compacts and loses a worker; no run reached a compaction, so claim 2 of E2 and the lookup measure are empty. A longer task is needed before concluding anything about it.

## Coverage

G17 graded: 7 criteria: C1 met (three labelled exercises with hypotheses, `design.md`); C2 partial (blind grades from two graders, same task and tests, one model; E1/E3 grades had a results-table leak path, E2 did not); C3 met (pins in `freeze.md`; every exercise run on all arms, E2 T by re-run); C4 partial (all measures recorded; first-turn tokens for T and O and P's E2 cost were filled or corrected post hoc); C5 met (a verdict per exercise and overall, this file); C6 met (one pass per run, no extra checks); C7 met per `results.md` (same Paseo and OpenCode pids and start times, `liveSame: true` on every run; I did not re-check the processes); 2 could block (C2: the E1/E3 leak path, only a caveat on the grades because both graders agree on the code facts; C4: the post hoc corrections, which change P's E2 cost from $0.08 to $0.31 but not any verdict).
