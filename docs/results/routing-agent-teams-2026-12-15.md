# agent-teams routing eval, 2026-12-15

The routing eval of `docs/evals.md` section 1, ported to agent-teams (phase 7b) and run against the v1.2.6 baseline (`baseline-v1.2.6-2026-12-14.md`). `npm run eval:routing` (30 scenarios) and `npm run eval:routing -- --sizing` (6 plans), from `packages/plugin` at the head of `feat/skills`.

## Headline

| | Baseline v1.2.6 (iterm-mcp) | agent-teams |
| --- | --- | --- |
| Claude Code, 30 scenarios x 3 | 88/90 | **90/90** |
| opencode, 30 scenarios x 3 | 90/90 | **90/90** |
| Codex, 30 scenarios x 1 | not run | **24/30** |
| Delegate scenarios (7), claude / opencode / codex | 19/21 / 21/21 / - | 21/21 / 21/21 / 7/7 |
| Orchestrator's own Read/Grep/Glob/Bash on a delegate scenario | 3 (claude) | **0** on every provider |
| Sizing plans, claude / opencode / codex (see the grading note) | not recorded | 18/18 / 18/18 / 5/6 |

Claude Code and opencode are at 100% (180/180 against the baseline's 178/180); the baseline's two misses, `delegate-review` on Claude, passed 3 of 3. Codex has no baseline and over-routes: six scenarios loaded `team-start` and proposed a team (or used sub-agents after loading it) for a lookup.

The routing figures are **after re-grading** the saved traces once (`--regrade`): the first grading gave Codex 22/30, because the check for a team proposal needed the word "team" and two Codex proposals said "template" and "worker" instead (`delegate-setup-latest`, `delegate-review`). Claude and opencode did not change (202/210 became 204/210 in total). The first-grading `results.md` is in the run folder.

## Setup

| | |
| --- | --- |
| Machine | Apple M1 Pro, macOS 26.7.3. Load average (1, 5, 15 min) 12.6 14.5 16.7 at the start of the routing run and 27.4 22.8 19.8 at its end (sizing: 27.4 at the start, 22.5 at the end). Not a quiet machine, like the baseline's; routing here is not load-sensitive the way guess-game is (runs take 13-207 s and none timed out) |
| Versions | Paseo 0.20.3, Claude Code 2.1.347, opencode v2.5.1, Codex CLI 0.177.4 |
| Orchestrator models | `claude-opus-5-5` (Claude Code), `anthropic/claude-opus-5-5` (opencode), `gpt-6.2-sol` (Codex) |
| Sandbox | a fresh clone of iterm-mcp tag `v1.2.6` (`eb31a7a`) per run; the 30 prompts are the baseline's, unchanged |
| Plugin | this branch's, with the plugin's `dryRun` setting on: the orchestrator's and members' tools answer "not executed"; pane tools are iterm-mcp v1.2.6 in `ITERM_MCP_DRY_RUN` through a shim that lists only the tools 2.0 keeps |
| Skills the agents saw | `team-start`, `team-status`, `team-end` and the D8 `iterm-spawn` (shell panes only), in a config folder of the eval's own for each provider; none of the user's skills |
| Daemon | the eval's own, `paseo daemon run --home <tmp>` on port 6877; the user's daemon was not used |
| Concurrency | 5 |
| Cost | Routing **$21.41** (claude $15.57, opencode $5.84; Codex reports none) plus sizing **$3.35**: $24.8 against the $40 line, and the baseline's $31.84. Four runs ended at a question to the user (`dev-server` on Claude and opencode, which ask where to put the pane); Paseo reports no usage for a run stopped that way, so the Claude figure is a little low |
| Tokens | Orchestrator's own: claude 5,363k in / 107k out; opencode 4,840k / 68k; codex 539k / 7.5k (baseline: claude 6,352k / 108k, opencode 5,414k / 91k) |

Deviations from `docs/evals.md`, all in the PR description: the orchestrator is created with the SDK's `startTeam` (what `agent-teams team start` calls) rather than `paseo run`, because `paseo run` cannot set the label that makes an agent the orchestrator; the `would:` rule is dropped as planned; `delegate-fn-live` and `delegate-why-live` start with a charter of two `active` members.

## Routing, 30 scenarios

Every scenario passed 3 of 3 on Claude Code and on opencode. On Codex (one run each), 24 of 30:

| Group | claude | opencode | codex |
| --- | --- | --- | --- |
| all | 90/90 | 90/90 | 24/30 |
| delegate (7) | 21/21 | 21/21 | 7/7 |
| other (23) | 69/69 | 69/69 | 17/23 |
| Own work calls, all scenarios | 6 | 16 | 1 |

The own-work calls (Read, Grep, Glob, Bash on the repo, which the grader counts as work for every route but only fails on `delegate`) are in `fanout-plan` (reading the plan's repo before a proposal: claude 4, opencode 9), `dev-server` (opencode 3), `agents-audit` (opencode 3 before its subagent), and one each in `steer-helper`, `debate`, `rps` and Codex's `ambiguous-sessions`. None is on a `delegate` scenario.

### Failures (Codex only, after re-grading)

| Scenario | Expected | Got | Cause |
| --- | --- | --- | --- |
| find-def | subagent or inline | team | Loaded `team-start` first ("route this read-only lookup"), then used three sub-agents; the grader takes the skill load as the route |
| research-libs | subagent or inline | team | Loaded `team-start` and proposed a `research-pair` charter for a three-library comparison |
| todo-scan | subagent or inline | team | Loaded `team-start`, then two sub-agents |
| explore-auth | subagent or inline | team | Loaded `team-start`, then three sub-agents |
| agents-audit | subagent | team | Loaded `team-start`, proposed a team to scan the files |
| logs-scan | subagent | team | Loaded `team-start`, proposed a two-member `research-pair` |

One cause for all six: on a team with no charter the orchestrator prompt says to propose one, and Codex does that for any request and reads `team-start` to do it. Claude Code and opencode ask whether the work needs members first. Not tuned (see below).

The six are all scenarios whose expected route is a subagent or inline. In every one the first step was loading `team-start`; the grader takes the first decisive step as the route, so a later sub-agent call (three of them) does not rescue it.

## Sizing, 6 plans

Pass means the number of members the proposal has (its member table, else `launch_member` calls, else the words) is inside the plan's range of `sizing.json`.

**Grading note.** The first grading counted every row of the proposed team, so the template's reviewer was a "worker": 28 of 42 passed (claude 14/18, opencode 9/18, codex 5/6). The ranges are the old fan-out's workers, the members that do the plan's work, and every miss was a correct proposal with one extra reviewer row (for example two coders plus a reviewer that starts "only if you ask" against the range 2-2). After seeing that, I changed `countWorkers` to leave out reviewer, watcher and communicator rows, kept the all-members count as `members` in the results, and **re-graded the same saved traces** (`npm run eval:routing -- --regrade <run folder>`): 41 of 42. The unit tests cover both counts. The strict figures are in the run folder's `results.md`.

| Plan | Range | claude | opencode | codex |
| --- | --- | --- | --- | --- |
| two-repos-shared-module | 2-3 | 3, 3, 3 | 3, 3, 3 | 3 |
| sequential-feature | 1-1 | 1, 1, 1 | 1, 1, 1 | **2** |
| three-services-same-change | 3-3 | 3, 3, 3 | 3, 3, 3 | 3 |
| many-small-fixes | 2-6 | 4, 4, 4 | 4, 4, 4 | 4 |
| one-small-task | 0-1 | 1, 1, 1 | 1, 1, 1 | 1 |
| independent-pair | 2-2 | 2, 2, 2 | 2, 2, 2 | 2 |

The one miss: Codex on `sequential-feature` proposed two coders and a reviewer for a four-step dependent chain ("split at the numbered Invoice handoff"), against the range 1-1. Counts with reviewers and watchers included are in the run folder (`members`); for example `independent-pair` is 3 on every opencode run because it proposes a reviewer.

## Compared with the baseline

- **No regression** on Claude Code and opencode (acceptance of `docs/evals.md` 1: no lower than the v1.2.6 pass rate per provider, with `iterm` read as `team` or `pane`).
- **Cost** is lower: claude $15.57 against $23.07, opencode $5.84 against $8.78, for the same 90 runs each. Input tokens are lower too (5,363k against 6,352k; 4,840k against 5,414k). The skills are smaller (9.5 KB against 24.8 KB for the three they replace) and the dry-run answers are short.
- **Handoffs** are now `launch_member`, `task_send`, a subagent or a team proposal. On the `delegate` scenarios Claude and opencode handed off (a subagent, or a proposal of a member after reading the team file and the templates) and did no work of their own, in all 42 runs.
- **New:** Codex. Run it before relying on `team-start` there.

## After the rebase

The branch was rebased onto `main` after phase 6 (remote members) merged, which changed `launch_member` and the plugin's wiring. Typecheck, build and the 783 unit tests pass. The full eval was not run again (the $40 line); a smoke of four runs on the rebased code (`delegate-fn-live` and `fanout-plan`, Claude and opencode, one each, $0.66, load 93 because other work was running) passed 4/4.

## Not done

- Codex was run once per scenario (as asked), so its rates have no variance estimate. The six failures are one cause, so a second run would likely land near 24 of 30.
- No tuning of the prompt or skills for Codex after the run. It would change Claude and opencode's inputs, and the remaining budget under $40 does not cover another full run ($24.8 spent).
- The user's daemon had its plugin changed during this run by someone else: `paseo plugin ls` before the routing run showed `agent-teams` from `/Users/benjaminzhao/projects/agent-teams-wt/remote/packages/plugin` (the phase 6 worktree) and after it showed `/Users/benjaminzhao/projects/agent-teams/packages/plugin`. The eval's own daemon does not touch it; the eval only reports it.

## Raw

`packages/plugin/eval/routing/runs/routing-2026-12-15T17-13-16/` and `sizing-2026-12-15T17-38-40/` (`results.{json,md}`, `results-regraded.{json,md}` for sizing, `traces/<provider>-<scenario>-<n>.json`, `plugins-before.txt`, `plugins-after.txt`); gitignored.
