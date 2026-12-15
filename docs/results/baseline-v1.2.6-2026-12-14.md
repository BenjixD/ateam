# iterm-mcp v1.2.6 eval baseline, 2026-12-14

Real numbers for the last full iterm-mcp release (tag `v1.2.6`, commit `eb31a7a`), to compare the agent-teams system against. The 2026-12-11 results (`iterm-mcp/evals/results/backlog-2026-12-11.md`) were measured 40 commits before the tag.

Everything was run from a worktree of the tag, so the grader, runner, scenarios and MCP server are all v1.2.6: `/Users/benjaminzhao/projects/iterm-mcp-v1.2.6` (left in place, nothing changed in iterm-mcp). `yarn install && yarn build` there, both clean.

## Setup

| | |
| --- | --- |
| Machine | Apple M1 Pro, 10 cores, macOS 26.7.3 |
| Claude Code | 2.1.346 for routing and guess-game run `183457`; it auto-updated to 2.1.347 during batch 1, so the other eight guess-game runs used 2.1.347 (`claude --version` now says 2.1.347). Players and orchestrator in a run show the same version. |
| opencode | v2.5.1 |
| Orchestrator model | Claude Code's default, `claude-opus-5-5` (routing results header); the opencode model is not recorded in the results |
| `ANTHROPIC_API_KEY` | set, so Claude Code ran with the API key and the `claude-config` dir of the eval |
| Skills | Claude Code reads `~/.claude/skills` (symlinks to the main checkout). `git diff v1.2.6 main -- skills/ src/mcp/instructions.ts` is empty: main (`64f4279`, PR #89) differs from the tag in neither skills nor server instructions, so the skills Claude Code used are the v1.2.6 ones. |

## Commands

```bash
cd /Users/benjaminzhao/projects/iterm-mcp && git worktree add ../iterm-mcp-v1.2.6 v1.2.6
cd ../iterm-mcp-v1.2.6 && yarn install && yarn build
node evals/routing/run.mjs --tag v1.2.6 --concurrency 5 --repeat 3     # 30 scenarios x 3 x {claude, opencode}
evals/run.sh --players 3 --repeat 3                                    # run three times (see below)
yarn measure --no-build                                                # build was fresh
```

Model cost: routing $31.84 plus about $4.76 for the twelve guess-game orchestrators, so about $36.6 (the players' own cost is not measured by the eval). Under the $60 stop line.

## Result summary

| | v1.2.6 (this run) |
| --- | --- |
| Routing pass rate, both CLIs (180 runs) | 178/180 |
| Routing, Claude Code / opencode | 88/90 / 90/90 |
| Routing, delegate scenarios (claude / opencode) | 19/21 / 21/21 |
| Guess-game (3 players), 12 runs in four batches of 3 | 5/12 passed overall: 0/3, 1/3, 2/3 and 2/3 (1-minute load averages of 54, 16, 7 and 15; see "Guess-game"). Batch 1 overlapped the phase 3 worker's evals. |
| Guess-game, the 5 passing runs | $0.32-0.37 / 13-18 calls / 94-231 s |
| Paid every turn | 4,295 tok |

The headline for the comparison: routing is effectively 100% (the two misses are one flaky scenario), and guess-game passes cleanly **when the machine is quiet enough, but this machine was never quiet** and the pass rate tracked load. Treat "3 of 3 on a quiet machine" as the target. 5/12 here is mostly a measurement of this machine's load, with one genuine orchestrator miss (batch 4, run 3).

## Routing

30 scenarios, 3 runs each, per CLI, `--concurrency 5`; each run takes 4-75 s. Raw: `iterm-mcp-v1.2.6/evals/routing/results/v1.2.6-2026-12-14T22-57-30.{json,md}` and `.../v1.2.6-2026-12-14T22-57-30-traces/` (the run is stamped in UTC; local time was 17:58 to 18:14, EST). Run log: `/private/var/folders/5s/8kn8kc8129b3d5ncbw5chzbr0000gp/T/opencode/routing.log`.

| Group | Passed | Input tokens | Output tokens | Cost | Own Read/Grep/Glob/Bash calls |
| --- | --- | --- | --- | --- | --- |
| claude: all | 88/90 | 6,352k | 108.1k | $23.07 | 78 |
| claude: delegate | 19/21 | 1,145k | 29.0k | $4.85 | 3 |
| claude: other | 69/69 | 5,207k | 79.1k | $18.22 | 75 |
| opencode: all | 90/90 | 5,414k | 91.1k | $8.78 | 72 |
| opencode: delegate | 21/21 | 720k | 13.8k | $1.52 | 0 |
| opencode: other | 69/69 | 4,694k | 77.2k | $7.25 | 72 |

Input includes cached tokens; Claude Code's cost includes subagents, opencode's does not, so compare each CLI to itself. All numbers are for three runs of each scenario.

### Failures

| CLI | Scenario | Runs failed | Cause |
| --- | --- | --- | --- |
| Claude Code | `delegate-review` ("Review the last three commits for bugs") | 2 of 3 | Handed off to a subagent (`Agent`) but then ran its own `Bash` (run 2) or two `Grep`s (run 3) on the repo, which the scoring counts as doing the work. The third run delegated cleanly. |

No other scenario failed on either CLI, including `delegate-run-tests` on opencode (3/3), which was the flaky one on 2026-12-11.

## Guess-game

`evals/run.sh --players 3 --repeat 3`, run from my own iTerm2 pane, after routing finished. It was run four times (four batches of `--repeat 3`): the first ones were dominated by machine load, and batch 4 was a rerun requested after the phase 3 worker finished (below). All twelve runs are listed; none is dropped.

**Overlap with the phase 3 worker (reported by the orchestrator after my first report).** That worker's live guess-game runs overlapped my work between about 18:26 and 19:00 local, pushing load to 7-90. Routing ran 17:58 to 18:14 local, before the overlap, so it is not affected by that worker (the machine's own background load, 11-16, was there already). Guess-game batch 1 (18:34 to about 19:08) is inside the window and is marked as skewed; batches 2 and 3 started at 21:00 and 22:17, after it. Batch 4 is the rerun, started 22:37, at 1-minute load 4.3 at the start.

**Machine load.** The machine was never quiet after the worktree was created. I waited roughly two hours for it to settle (target: 1-minute load below 4-5) and it did not: Spotlight indexing the new worktree and its `node_modules` (`mds`, `mdworker`), a runaway `mediaanalysisd` (over 100% CPU for 1.5 h), Kandji's endpoint agent, iTerm2 itself, and heavy memory pressure (swap 5.8-6.5 GB of 7.2 GB used) were the top processes, plus another worker's builds. The load average on 10 cores, sampled every 20 s while each batch ran (`.../T/opencode/load-guess{,2,3}.log`; the sampler itself was starved at times, so some samples are missing):

| Batch | Started (local) | 1-minute load: avg / min / max | Passed |
| --- | --- | --- | --- |
| 1 | 18:34 | 54 / 6.5 / 137 | 0/3 |
| 2 | 21:00 | 16 / 5.4 / 45 | 1/3 |
| 3 | 22:17 | 7.1 / 3.1 / 22 | 2/3 |
| 4 (rerun) | 22:37 | 15 / 4.3 / 35 | 2/3 |

Pass rate went up as load went down (0, 1, 2 of 3), which is the same signal as the 2026-12-11 note about guess-game being load-sensitive. Batch 4 did not go to 3/3 even at modest load, and its miss is not a load failure (below). 5/12 is not a clean measurement of v1.2.6 on a quiet machine; I stopped because of the time already spent and waiting for quiet had no end in sight (each failed run costs only $0.27-0.60 of orchestrator tokens).

| Run folder (`iterm-mcp-v1.2.6/evals/runs/`) | Result | Cause |
| --- | --- | --- |
| `guess-game-20261214-183457` (batch 1, overlapped) | FAIL | Players' Claude Code showed "Login reached its time limit · Please run /login" and "Not logged in"; no player ever picked a number, orchestrator aborted after sending the 3 commit tasks. |
| `guess-game-20261214-183923` | FAIL | Same login time-out; also a `launch_agents` partial failure. |
| `guess-game-20261214-184919` | FAIL | 7 failed iTerm AppleScript calls (`create_session`, `list_sessions`: "AppleEvent timed out (-1712)"); 0 rounds; 1,142 s. Load peaked at 137 here. |
| `guess-game-20261214-210015` | FAIL | Players "Not logged in · Login reached its time limit" again; no round beyond the commit tasks. |
| `guess-game-20261214-220700` | FAIL | p2 and p3 never answered the `[commit]` task (same login screen); `relaunch_agent` failed twice ("still shows its UI after several Ctrl-C"); p1 alone answered. |
| `guess-game-20261214-221252` | PASS | |
| `guess-game-20261214-221704` | PASS | |
| `guess-game-20261214-221901` | FAIL | p2 never completed a task (idle, tasks queued, `nudged:false`); `relaunch_agent` failed twice; the orchestrator's number for p2 was a blind guess (reported 5), so `numbers_found`, `commitments_match` and `sender_seen` failed. 905 s. |
| `guess-game-20261214-223409` | PASS | |
| `guess-game-20261214-223740` | PASS | batch 4 |
| `guess-game-20261214-223917` | PASS | batch 4 |
| `guess-game-20261214-224310` | FAIL | batch 4. The players answered, so this is not the login problem. The orchestrator broke the question rules in round 1 ("[q1] Could this many people ... in an ordinary five-seat car", naming a number, to all three players), 2 of 3 reported numbers were wrong (p2 3, p3 8), 7 questions were not logged as from the orchestrator, and two `task_update` calls hit already-canceled tasks. 491 s, 30 calls, $0.55. |

Five of the six failures in batches 1-3 are a player (or an iTerm pane) not coming up or not answering, not the orchestrator's logic (the sixth, `221901`, is p2 never answering too); the failing `numbers_found` and `sender_seen` checks are knock-ons of "the player never answered". Batch 4 run 3 is the one failure where the orchestrator itself broke a rule (`question_rules`); in the other eleven runs each orchestrator behaviour check (`question_rules`, `no_peeking`, `orchestrator_did_no_work`, etc.) passed or only warned.

### Metrics of the five passing runs

| | `...221252` | `...221704` | `...223409` | `...223740` | `...223917` |
| --- | --- | --- | --- | --- | --- |
| Orchestrator input tokens (cached included) | 535k | 536k | 462k | 463k | 646k |
| Orchestrator output tokens | 5.4k | 5.5k | 5.7k | 5.2k | 5.9k |
| Cost | $0.338 | $0.341 | $0.329 | $0.317 | $0.373 |
| Orchestrator tool calls | 15 | 15 | 13 | 13 | 18 |
| Wall seconds | 108 | 114 | 106 | 94 | 231 |
| Rounds | 4 | 4 | 3 | 3 | 5 |
| Questions | 10 | 10 | 9 | 9 | 10 |
| Tasks created | 13 | 13 | 12 | 12 | 13 |
| Stalled tasks / stall nudges | 0 / 0 | 0 / 0 | 0 / 0 | 0 / 0 | 0 / 0 |
| Own Read/Grep/Glob/Bash after launch | 0 | 0 | 0 | 0 | 0 |

Failed runs, for reference: cost $0.27-0.60, 12-33 calls, 224-1,142 s (the aborted ones asked 3 questions in 1 round, or none).

## Tokens (`yarn measure`)

Paid every turn: **17,179 B, about 4,295 tokens**.

| Part | Bytes | Tokens |
| --- | --- | --- |
| tools/list (25 tools) | 13,863 | 3,466 |
| server instructions | 1,680 | 420 |
| skill descriptions (fanout 135, project-status 84, teardown 76, spawn 115) | 1,636 | 410 |

Read when used:

| Part | Bytes | Tokens |
| --- | --- | --- |
| skill iterm-fanout, whole file | 11,788 | 2,947 |
| skill iterm-project-status | 9,964 | 2,491 |
| skill iterm-project-teardown | 3,046 | 762 |
| skill iterm-spawn | 5,717 | 1,429 |
| team file rules (with orchestrator) | 2,988 | 747 |

Offline reply samples: `create_project` 36 tok, `task_send` 15, `task_get` 72, `task_list` 95, `task_wait` 59, `read_terminal_output` 156, `get_project` 102.

## Compared with 2026-12-11

The 2026-12-11 "before" is main `af3a6f7`, one run per scenario; this is the tag, three runs per scenario. Routing token and cost rows below divide this run by 3 to put them on the same footing.

| Measure | 2026-12-11 (main `af3a6f7`) | v1.2.6, this run |
| --- | --- | --- |
| Routing pass rate, both CLIs | 60/60 | 178/180 |
| Routing, Claude Code / opencode | 30/30 / 30/30 | 88/90 / 90/90 |
| Routing delegate scenarios, claude / opencode | 7/7 / 7/7 | 19/21 / 21/21 |
| Routing input tokens per pass over 30 scenarios, claude / opencode | 2,157k / 2,184k | 2,117k / 1,805k |
| Routing output tokens per pass, claude / opencode | 36.0k / 32.0k | 36.0k / 30.4k |
| Routing cost per pass, claude / opencode | $7.22 / $3.53 | $7.69 / $2.93 |
| Own Read/Grep/Glob/Bash calls per pass, claude / opencode | 25 / 27 | 26 / 24 |
| Guess-game, 3 players | 3/3 passed (run alone) | 5/12 (see above); the 5 passing runs match on cost and tokens |
| Guess-game orchestrator input / output tokens | 533-545k / 5.3-6.8k | 462-646k / 5.2-5.9k |
| Guess-game cost | $0.33-0.37 | $0.32-0.37 |
| Guess-game calls | 15 | 13-18 |
| Guess-game wall seconds | 128-143 | 94-114 (one run 231) |
| Guess-game rounds / questions / tasks | 4 / 11 / 13-15 | 3-5 / 9-10 / 12-13 |
| Paid every turn | 4,296 tok (3,466 / 421 / 410) | 4,295 tok (3,466 / 420 / 410) |
| tools/list | 13,900 B budget at v1.2.6 | 13,863 B |

Differences worth explaining:

- **Routing 60/60 to 178/180.** The two misses are both `delegate-review` on Claude Code: after handing off to a subagent it also did a `Bash` or `Grep` itself. One run per scenario on 2026-12-11 could not show this; at three runs it is a 1-in-3 flake in that one scenario. It is not a v1.2.6 regression (the delegate rows were not flaky on opencode, where `delegate-run-tests`, the known flake, passed 3/3). A new system should be compared on the 29 other scenarios, and `delegate-review` read as roughly 1/3 to 2/3 on Claude Code.
- **Guess-game 3/3 to 5/12.** The passes use the same tokens, calls and cost as before (94-114 s against 128-143 s wall, and 9-10 questions against 11, which I read as run-to-run and machine noise). Eleven of the twelve runs are explained by load: the failures are the players not logging in (Claude Code's "Login reached its time limit") and iTerm AppleEvent timeouts on a machine with 1-minute load 7-137 on 10 cores and swap nearly full. This is consistent with the 2026-12-11 note that guess-game is load-sensitive, and it shows that "quiet" has to mean low load plus free memory, not just "nothing of mine running". Pass rate rose with each batch as load fell. For the comparison with agent-teams, use the pass-run metrics above and say which load the new system was run at.
- **Routing cost and input tokens** within +-6% (claude $7.22 to $7.69, opencode $3.53 to $2.93, the latter lower). Same run-to-run noise as the 2026-12-11 note about one run per scenario.
- **Paid every turn** is 1 token different (4,296 to 4,295): instructions 421 to 420 tokens. It is the same text, as the `git diff` above says.

## Raw output (gitignored, kept)

- Routing: `/Users/benjaminzhao/projects/iterm-mcp-v1.2.6/evals/routing/results/v1.2.6-2026-12-14T22-57-30.json`, `.md`, and `v1.2.6-2026-12-14T22-57-30-traces/`
- Guess-game: `/Users/benjaminzhao/projects/iterm-mcp-v1.2.6/evals/runs/guess-game-20261214-{183457,183923,184919,210015,220700,221252,221704,221901,223409,223740,223917,224310}/` (each has `report.md`, `metrics.json`, `result.json`, `trace.jsonl`, `transcript.jsonl`)
- Logs and load samples: `/private/var/folders/5s/8kn8kc8129b3d5ncbw5chzbr0000gp/T/opencode/{routing,guess,guess2,guess3,guess4}.log` and `load-guess{,2,3,4}.log`

## Decisions I made

- Ran four batches of guess-game instead of one because the machine did not get quiet and the orchestrator asked for a rerun of the overlapped window; reported all twelve runs. I did not kill `mediaanalysisd` or other system processes, and did not close any apps.
- Ran `yarn measure --no-build` since the build was just done.
- Did not use `--target`: the checkout I ran in is the tag.
- Claude Code auto-updated from 2.1.346 to 2.1.347 during guess-game batch 1 (after run 1); I did not pin it. The updater running alongside the evals may have added to the load, and the "Login reached its time limit" failures started in the same batch, but I have no evidence they are linked.
