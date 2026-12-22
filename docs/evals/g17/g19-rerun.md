# G19 C6: the G17 E1 team arm, re-run on main after G19

Same harness (g17h), same freeze (exercise E1, model `claude-sonnet-5-5`, OpenCode v2.6.6, Paseo 0.21.3, iterm-mcp v1.2.6, same sandbox and caps), same scripted user (no `PASEO_*` variables inherited). The one change: agent-teams `d84a4bc` (`origin/main` after G19 A, B and C: #155, #156, #157) instead of `9a9361e`. Live Paseo pid 4782 and OpenCode service pid 36815 were unchanged before and after every run (L2); nothing was restarted (P13).

## Numbers

| Run | agent-teams | Wall | Cost | Hidden tests | Approvals |
|---|---|---|---|---|---|
| e1-T-1 (G17) | `9a9361e` | 6.00 min | $0.573 | 73/73 | 4 |
| e1-T-2 (G17) | `9a9361e` | 6.88 min | $0.578 | 73/73 | 2 |
| **mean** | | **6.44 min** | **$0.575** | | |
| e1-T-3 (G19) | `d84a4bc` | 5.30 min | $0.516 | 73/73 | 1 |
| e1-T-4 (G19) | `d84a4bc` | 7.74 min | $0.456 | 73/73 | 2 |
| **mean** | | **6.52 min** | **$0.486** | | |

First-turn input tokens (input + cache read + cache write of each session's first assistant message):

| Role | G17 (T-1, T-2) | G19 (T-3, T-4) |
|---|---|---|
| orchestrator | 41,511 | 32,101 |
| coder | 17,574 | 17,691 / 17,688 |
| reviewer | 17,080 | 17,530 / 17,736 |

Read: cost fell 15% (cache reads 1.35M to 0.92M tokens) and the orchestrator's first turn is 23% smaller (G19 B). Wall time did not move: 6.52 against 6.44 min, with the two G19 runs 2.4 min apart, so two runs cannot tell the means apart. The coder's and reviewer's first turns did not shrink.

## Where the time goes (seconds from run start; from `run/latency/phases.py`)

| | T-1 | T-2 | T-3 | T-4 |
|---|---|---|---|---|
| orchestrator first turn starts | 17 | 15 | 15 | 15 |
| team approved | 62 | 39 | 28 | 38 |
| first task reaches the coder | 68 | 46 | 29 | 39 |
| coder starts working | 80 | 57 | 38 | 48 |
| coder done | 266 | 234 | 224 | 223 |
| reviewer launched | 269 | 239 | 228 | 230 |
| reviewer's verdict | 315 | 366 | 268 | 409 |
| orchestrator ends | 312 | 364 | 276 | 417 |
| run ends | 360 | 413 | 318 | 464 |

- **Start (0 to coder working):** 80 and 57 s before, 38 and 48 s now. The orchestrator's task rides in the launch (C5 part 2), so first task to coder start is 10 s, with no separate `task_send` turn. The permission prompts are fewer (4 and 2 before; 1 and 2 now) but not gone: see below.
- **Coder (about 185 s):** unchanged, now 60 to 70% of the run. This is the exercise's work, not team overhead.
- **Review (40 to 180 s):** the largest variance. T-3's reviewer took 40 s; T-4's took 179 s (a longer review). One run each does not separate the cause from chance.
- **After the orchestrator ends (42 to 47 s):** the harness's own settling and grading before it stops the run; it was 40 to 49 s in G17 too.

## What did not land: the templates-show prompt

C5 part 3 made `agent-teams templates show <name> --templates <dir>` safe-read and the templates folder readable. The folder boundary prompt is gone (the G17 runs asked for `external_directory` at the templates folder; neither G19 run did). The shell prompt for `templates show` itself is still raised in both runs (9.6 s and 9.4 s, in the table above as the gap before approval). A diagnostic run (not scored; e1-T-5, 6.0 min, $0.49, 73/73, with one log line added to print each request) shows why: a real opencode shell permission request has the keys `id, provider, kind, name, description, actions`, and no `input` or `detail`; its description is the command. `policy.shellCommand` reads only `input.command`, `input.cmd` and `detail.command`, so no opencode shell request has ever matched the safe list (git, gh, ps, templates). The unit tests used a request shape that Paseo does not send. In these runs `agent-teams` is also not on the sandbox's PATH (`command not found`, as in G17), so the orchestrator then reads the template file with `cat`; in e1-T-4 that second command was asked too. Fix for the safe list proposed in PR #158; it is not part of this result.

## Not changed by G19

The remaining wall time is dominated by the exercise (coder) and the review, not by the team's startup. The two runs differ by 2.4 min, mostly in review time; a wall-time claim needs more runs than two.
