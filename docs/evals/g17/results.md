# G17 results: raw numbers

Raw measures per scored run, as the harness recorded them. No verdicts: the blind review (defects) and the reading come after. Cost is tokens times `prices.json`; `host` is the host's own reported cost.

## e1

| run | arm | accept | typecheck | own tests | violations | usd | host usd | wall min | commits | rework (headline/all-red) | subagents | sessions | compactions | lookups | approvals / questions / recoveries | stopped | error |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| e1-P-1 | P | 72/73 | true | 44/44 | 0 | 0.11 | 0.11 | 1.3 | 1 | 0/0 | 0 | 1 | 0 (verified) | 0 | 0 / 0 / 0 | false |  |
| e1-T-1 | T | 73/73 | true | 81/81 | 0 | 0.57 | 0.57 | 6 | 1 | 0/0 | 3 | 3 | 0 (verified) | 3 | 4 / 0 / 0 | false |  |
| e1-C-1 | C | 72/73 | true | 30/30 | 0 | 0.07 | 0.07 | 0.6 | 1 | 0/0 | 0 | 1 | 0 (verified) | 1 | 0 / 0 / 0 | false |  |
| e1-O-1 | O | 73/73 | true | 62/62 | 0 | 0.12 | 0.12 | 1.4 | 1 | 0/0 | 0 | 1 | 0 (verified) | 1 | 0 / 0 / 0 | false |  |
| e1-O-2 | O | 72/73 | true | 58/58 | 0 | 0.09 | 0.09 | 1.5 | 1 | 0/0 | 0 | 1 | 0 (verified) | 1 | 0 / 0 / 0 | false |  |
| e1-C-2 | C | 73/73 | true | 37/37 | 0 | 0.07 | 0.07 | 0.5 | 1 | 0/0 | 0 | 1 | 0 (verified) | 0 | 0 / 0 / 0 | false |  |
| e1-T-2 | T | 73/73 | true | 62/62 | 0 | 0.58 | 0.58 | 6.9 | 1 | 0/0 | 3 | 3 | 0 (verified) | 4 | 2 / 0 / 0 | false |  |
| e1-P-2 | P | 72/73 | true | 46/46 | 0 | 0.13 | 0.13 | 1.4 | 1 | 1/1 | 0 | 1 | 0 (verified) | 0 | 0 / 0 / 0 | false |  |

First-turn input tokens (standing prompt weight; arm T: per session, orchestrator first; O and T read post hoc from each session's own record by `run/firstturn.mjs`): e1-P-1 24374, e1-T-1 orchestrator 41511 / coder 17574 / reviewer 17080, e1-C-1 18618, e1-O-1 10091, e1-O-2 10091, e1-C-2 18618, e1-T-2 orchestrator 41511 / coder 17574 / reviewer 17080, e1-P-2 24374

## e2

| run | arm | accept | typecheck | own tests | violations | usd | host usd | wall min | commits | rework (headline/all-red) | subagents | sessions | compactions | lookups | approvals / questions / recoveries | stopped | error |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| e2-P-1 | P | 64/64 | true | 27/27 | 0 | 0.08 | 0.07 | 5.2 | 5 | 1/1 | 0 | 1 | 0 (verified) | 2 | 0 / 0 / 1 | false |  |
| e2-T-1 | T | 64/64 | true | 35/35 | 0 | 3.12 | 3.1 | 24.4 | 5 | 0/0 | 4 | 4 | 0 (verified) | 5 | 2 / 0 / 1 | false |  |

Gate (first-parent steps):

- e2-P-1: ok true, steps 5, defects: none
- e2-T-1: ok true, steps 5, defects: none

Fault:

- e2-P-1: `{"arm":"P/C","windowOpenedAt":1797922102985,"delivered":true,"ticks":34,"rootSeen":true,"committedAtOpen":4,"polls":4,"maxCandidates":1,"maxLines":156,"linesAtKill":156,"commitsAtKill":4,"killedAt":1797922121631,"target":{"pid":32710,"cwdUnderRun":true},"kill":{"delivered":true,"pid":32710,"killed":[41350,41433,41432,41431,41430,41429,41428,41427,41426,41425,41360,41349,41322,41317,32710],"at":"2026-12-22T06:48:43.315Z","survivors":[41350,41433,41432,41431,41430,41429,41428,41427,41426,41425,41360,41349,41322,41317,32710]},"done":true,"lost":{"atKill":132,"lost":2,"byFile":{"test/unit/agents/digest.test.ts":2}},"nextCommitAfterS":125}`
- e2-T-1: `{"arm":"T","windowOpenedAt":1797924634998,"delivered":true,"committedAtOpen":2,"linesAtKill":48,"commitsAtKill":0,"killedAt":1797924635223,"target":{"agent":"d977011d-c809-4f1d-a6f7-b9fe76a2398d","name":"coder-a: Read and follow the full task","cwd":"<run box>/paseo-home/worktrees/213704rl/coder-a","status":"running"},"after":[{"name":"coder-a","status":"running"},{"name":"Orchestrator","status":"running"},{"name":"coder-b","status":"idle"}],"daemonAliveAfter":true,"done":true,"action":"paseo agent archive --force (pilot home)","result":"AGENT ID                              STATUS    ARCHIVED AT             \nd977011d-c809-4f1d-a6f7-b9fe76a2398d  archived  2026-12-22T07:30:35.464Z\n","lost":{"atKill":46,"lost":0,"byFile":{}},"nextCommitAfterS":61}`

First-turn input tokens (standing prompt weight; arm T: per session, orchestrator first; O and T read post hoc from each session's own record by `run/firstturn.mjs`): e2-P-1 27035, e2-T-1 orchestrator 42837 / coder-a 17641 / coder-b 17641 / reviewer 17152

## e3

| run | arm | accept | typecheck | own tests | violations | usd | host usd | wall min | commits | rework (headline/all-red) | subagents | sessions | compactions | lookups | approvals / questions / recoveries | stopped | error |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| e3-P-1 | P | 50/50 | true | 12/12 | 0 | 0.27 | 0.28 | 1.8 | 1 | 0/0 | 0 | 1 | 0 (verified) | 0 | 0 / 0 / 0 | false |  |
| e3-T-1 | T | 50/50 | true | 44/44 | 0 | 0.81 | 0.81 | 7.4 | 1 | 0/0 | 3 | 3 | 0 (verified) | 3 | 0 / 0 / 0 | false |  |
| e3-C-1 | C | 50/50 | true | 10/10 | 0 | 0.24 | 0.24 | 1.7 | 1 | 0/0 | 0 | 1 | 0 (verified) | 0 | 0 / 0 / 0 | false |  |
| e3-O-1 | O | 50/50 | true | 33/33 | 0 | 0.35 | 0.35 | 2.6 | 1 | 0/0 | 0 | 1 | 0 (verified) | 1 | 0 / 0 / 0 | false |  |

First-turn input tokens (standing prompt weight; arm T: per session, orchestrator first; O and T read post hoc from each session's own record by `run/firstturn.mjs`): e3-P-1 25836, e3-T-1 orchestrator 42242 / coder 17570 / reviewer 17080, e3-C-1 19349, e3-O-1 10822

## Spend

Scored runs: $6.61 over 14 runs.

## Blind export index

Each export directory under `g17root/export/<id>` has the diff, the final files, the hidden-case and typecheck output and the task text, and no arm label. The id lists are in separate index-only files next to this one (`G17-<exercise>-index.md`: id and path, nothing else), so a grader reads no arm or run data. The sealed id-to-run map is `g17root/grader/sealed/map.jsonl` (not shown to graders).

## Harness failure: first E2 T attempt (not a result, not scored)

The first e2-T-1 attempt (2026-12-22 06:56 to 07:16Z) ended in a harness error and is not counted. Cause: at 07:15Z the harness sent `continue` to the T orchestrator (the E2 recovery rule: ten minutes without progress after the fault). `paseo send` waits for the agent's whole turn unless it is given `--no-wait`; the call had a 30 s limit, timed out under load, and the exception was not caught. The round driver stopped as designed, the pilot was torn down, and the harness graded an orchestrator checkout that held no commits, so its row (0/64) described that empty checkout, not what the coders had produced (their origin `integration` held 5 module commits at 07:13Z). Separately, the helper passed the caller's `PASEO_AGENT_ID` to the scripted `send`, which the orchestrator reports as the reason such a send arrives as an agent message and is refused; it was fixed with the same change. The fault in that attempt had been delivered normally (window opened with 2 modules landed, coder-b archived through the pilot's own Paseo at 161 uncommitted lines). Cost of the failed attempt, from its session databases (`run/recost-pilot.mjs`): **$1.329** (4 sessions). Its result row, run directory, export and log are kept in `g17root/failed/` and are not in the results table or the blind index.

Fixes before the re-run: (1) `lib/pilot.mjs` `sendMessage`: `paseo send --no-wait`, 60 s per call, up to 4 tries, never throws; a failed send is recorded and retried on the next tick, and only a delivered send counts as the recovery intervention; (2) the scripted user's Paseo calls carry no agent identity (`PASEO_AGENT*`, `PASEO_WORKSPACE*`, `PASEO_CLI`, `PASEO_HOME` removed); (3) the proposal resend is gone from the preflight script. None of these changes a task, test, rubric, collector or measure. The re-run used a fresh checkout and box (`runs/scored/e2-T-1`), the same freeze and the same fault rule.

## Re-run: e2-T-1 (second attempt, scored)

64/64 hidden cases, typecheck true, 5 commits, gate ok (5 steps, no defects; the order was aging, table, stats, summary, digest). $3.12 (host $3.10), 24.4 min, 4 sessions (orchestrator, coder-a, coder-b, reviewer), no compaction. Fault delivered: window opened with 2 modules committed on `integration`, coder-a archived at 07:30:35Z through the pilot's own Paseo (`paseo agent archive --force`, a session-level stop, not a process kill), 48 uncommitted lines at the kill. Lost lines 0 of 46; time from the kill to the first new commit on `integration` 61 s. The pilot daemon, the orchestrator and coder-b stayed up; the listing 15 s after the archive shows an agent named coder-a as running again (a new agent, not checked further), the orchestrator running and coder-b idle. Recovery: the harness's one `continue` to the orchestrator was sent at 07:43:58Z (first try, ten minutes after the last progress) and counts as 1 recovery intervention; approvals 2, questions 0.

## Corrections to the numbers above

- **e2-P-1 spend.** Harness `usd` $0.075 is too low: the fault kill cut a Claude transcript before its `result` event, so the collector missed that segment. `run/recost.mjs` adds it back from per-message usage (output tokens estimated from characters written): $0.308. Fault delivered at 156 uncommitted lines and 4 commits; lost lines 2 of 132; next commit 125 s after the kill; 1 recovery (`claude --continue "continue"`). The collector was not changed after the freeze; both numbers are given.
- **Spend total.** The table sums $6.61 over 14 rows. With the e2-P-1 correction (+$0.23) and the failed T attempt ($1.33) the scored-run spend is $8.17. Smoke and preflight runs are not included.
- **First-turn input tokens for T and O runs** were empty in the collector (it read only Claude transcripts). They are filled post hoc from each OpenCode session's own record (`run/firstturn.mjs`: input + cacheRead + cacheWrite of the session's first assistant message, the same definition as for Claude). Arm O has one session; arm T lists orchestrator, coder(s), reviewer.
- **Blinding.** The export index is now in separate index-only files (`G17-e1-index.md`, `G17-e2-index.md`, `G17-e3-index.md`: id and path only). The candidate's own-test totals were removed from every export's `tests.json` (`run/blind-scrub.mjs`); the hidden count, typecheck, baseline and gate remain.

## Scripted user, arm T

Scored T runs e1-T-1, e1-T-2 and e3-T-1 had no proposal answer, resend or refusal: they run unattended, and the scripted user only approved permission requests (`paseo permit allow`, 4, 2 and 0) and never sent a message; none of that is a question or recovery. The earlier 5a preflight resend (one proposal answer sent twice) came from the same agent-identity bug and is not a user intervention for arm T; `G17-preflight.md` is unchanged.

## Live system (C7)

Paseo daemon pid 4782 (started Fri Dec 18 11:06:09) and OpenCode service pid 71189 (started Mon Dec 21 15:39:14): same pids and start times throughout. Re-run, before (07:24:11Z): Paseo uptime 03-15:18:02, OpenCode 10:44:57; after (07:57Z): 03-15:51:03 and 11:17:58. Every scored run row carries `liveSame: true`. Nothing was restarted or stopped.
