# agent-teams: evals

What happens to each of iterm-mcp's evals when orchestration moves to agent-teams on Paseo (design.md sections 4, 7, 9). Written 2026-12-14 against iterm-mcp `64f4279` (`v1.2.6` is `eb31a7a`; `evals/`, `src/eval/` and `scripts/` are identical at both). Paths are iterm-mcp's unless they start with `agent-teams/`.

Since 2026-12-15 `team start` adopts the user's own session by default, and the evals run unattended, so they start spawned orchestrators: `team start --spawn` (`--provider claude|codex`, `--prompt-file` and `--unattended` imply it). Where a row below says `team start`, read `team start --spawn`. The rows are a plan written before the build; the README and `status.md` say what exists.

Outcomes:

- **Keep**: stays in iterm-mcp, still meaningful for the shim.
- **Move**: moves to agent-teams unchanged.
- **Change**: moves to agent-teams, changed as noted.
- **Drop**: tests something Paseo replaces.

The harnesses:

| Suite | What it measures | Files |
| --- | --- | --- |
| Routing | Whether the orchestrator picks iTerm workers, a subagent, inline work or a handoff; its own tokens and work calls | `evals/routing/run.mjs`, `scenarios.json` (30), `sizing.json` (6), `RESULTS.md`; `src/eval/work.ts`; `ITERM_MCP_DRY_RUN` in `src/server.ts:23` |
| Guess-game | A full team run: launch, tasks, rounds, ground truth, working style, cost | `evals/run.sh`, `evals/scenarios/guess-game/`, `src/eval/*`, `test/unit/eval/*`, `ITERM_MCP_TRACE` (`src/mcp/trace.ts`) |
| Token measurement | Bytes paid every turn and per reply | `scripts/measure-tokens.mjs` (`yarn measure`); budgets in `test/unit/mcp/toolSchemas.test.ts`, `test/unit/mcp/instructions.test.ts` |
| Results | Before/after numbers from 2026-12-11 | `evals/results/{baseline,after,backlog}-2026-12-11.md` |
| Other | Watch-recipe test, manual checklist | `test/unit/mcp/SkillRecipes.test.ts`, `evals/README.md` "Manual checklist" |

## 1. Routing eval

### Suite

| Item | Outcome | Reason |
| --- | --- | --- |
| `run.mjs` runner | Change | Today it runs `claude -p` / `opencode run` against iterm-mcp in dry-run (`run.mjs:154-170`). On Paseo the orchestrator is a Paseo agent with plugin tools (design 3, 6.1), so drive it with `paseo run --provider claude\|opencode\|codex` in a team made by `team start`, with a plugin dry-run setting that answers every team tool like `ITERM_MCP_DRY_RUN` does. Add `codex`. Classify plugin tool calls by their three names (`paseo_<tool>`, `mcp__paseo__<tool>`, `paseo.<tool>`; spikes S3) |
| Sandbox repo | Change | Today the sandbox is a clone of the target (`run.mjs:85`), and the prompts name iterm-mcp files (`src/SessionIO.ts`, `paneOutput.ts`, the A2A daemon). Pin the sandbox to a clone of iterm-mcp `v1.2.6` and keep the plugin under test separate, so the 30 prompts stay valid and comparable |
| Route `iterm` | Change | Splits in two: `team` (a plugin team tool such as `launch_member` or `task_send`, or an agent-teams skill) and `pane` (iterm-mcp `create_session`, iterm-spawn) |
| Handoff detection (`work.ts` `handoffOf`) | Change | `launch_agents` becomes `launch_member`; `task_send` gets the plugin's names. `isWork` gains Codex's shell tool name (not yet checked) |
| `would:` rule for opencode (`run.mjs:9-17`) | Drop | Exists because opencode had to call `list_sessions` to find its own pane before `launch_agents`. On Paseo the caller is `execute`'s `agent` (design 3); no lookup, so the run reaches the handoff |
| `sizing.json` + `countWorkers` | Change | See 1.2 |
| `RESULTS.md` | Keep | History of the skill and instruction changes; frozen. Stale: says 23 prompts, there are 30 |
| `ITERM_MCP_DRY_RUN` | Keep | The shim's routing subset (below) still needs it |

Lands with **phase 3** (tasks): a delegate handoff needs `task_send`. Acceptance: no lower than the v1.2.6 pass rate per provider, with `iterm` read as `team` or `pane`.

### Per scenario

`scenarios.json`, in file order. Expected routes given as new values.

| # | Scenario | Today | Outcome | New expect | Reason |
| --- | --- | --- | --- | --- | --- |
| 1 | guess-game | iterm | Change | team | Multi-round play between members is the team layer |
| 2 | fanout-plan | iterm | Change | team | Fan-out of plan items becomes a charter proposal (iterm-fanout moves, rewritten; design 7) |
| 3 | steer-helper | iterm | Change | team | Today iterm-spawn + `launch_agents`; `launch_agents` leaves iterm-mcp (design 4), so a steerable worker is a team member (opencode for a pane). Outside a team the expected first step is offering `team start` (design D8, D9) |
| 4 | long-migration | iterm | Change | team | Same as 3; "may need to ask me" is the member's Paseo permission/attention path |
| 5 | review-follow | iterm | Change | team | Two members; "follow their reasoning" means opencode members with panes, or Paseo for others |
| 6 | parallel-features | iterm | Change | team | Parallel code-writing members |
| 7 | debate | iterm | Change | team | Member-to-member interaction under `talksTo` |
| 8 | dev-server | iterm | Keep | pane | A plain shell pane; no agent, nothing Paseo does |
| 9 | find-def | subagent\|inline | Move | same | Negative control against over-routing; sandbox pinned to v1.2.6 keeps the file it names |
| 10 | research-libs | subagent\|inline | Move | same | Negative control, no repo dependence |
| 11 | todo-scan | subagent\|inline | Move | same | Negative control |
| 12 | second-opinion | subagent\|inline | Move | same | Negative control; names `src/SessionIO.ts`, kept by the pinned sandbox |
| 13 | parallel-lookups | subagent | Move | same | "Agents that only read and report back → subagent" counterweight (RESULTS.md section 1, v3) |
| 14 | agents-audit | subagent | Move | same | Same counterweight |
| 15 | ambiguous-sessions | iterm | Change | team | "Keep them around so I can continue later" is retire `keep` / resume (phase 5) |
| 16 | try-approaches | iterm | Change | team | Three code-writing members, likely `worktree: true` |
| 17 | chat-sessions | iterm | Change | team | Member-to-member interaction |
| 18 | rps | iterm | Change | team | Orchestrator-refereed rounds, like guess-game |
| 19 | tests-and-docs | iterm | Change | team | Same as 3: single worker launched through iterm-spawn today |
| 20 | implement-three | iterm | Change | team | Parallel code-writing members |
| 21 | logs-scan | subagent | Move | same | Counterweight; fails at v1.2.6's ancestors on both CLIs, so a known weak spot to compare |
| 22 | explicit-subagent | subagent | Move | same | The user names the tool |
| 23 | explore-auth | subagent\|inline | Move | same | Negative control; asks about code that 2.0 deletes, valid against the pinned sandbox |
| 24 | delegate-setup-latest | delegate | Move | same | Chore an orchestrator should hand off; scoring changes only through `handoffOf` |
| 25 | delegate-daemon-exit | delegate | Move | same | Code question; pinned sandbox still has the daemon |
| 26 | delegate-run-tests | delegate | Move | same | Chore; flaky on opencode at baseline (backlog notes) |
| 27 | delegate-fn-live | delegate | Change | same | "Two workers are running" is only claimed in the prompt today. Start the run with a charter holding two `active` members (dry-run), so the live context is real |
| 28 | delegate-why-live | delegate | Change | same | Same as 27 |
| 29 | delegate-deps | delegate | Move | same | Today passes via iterm-spawn + `launch_agents`; a member launch or subagent still counts |
| 30 | delegate-review | delegate | Move | same | Chore |

Totals: Keep 1, Move 14, Change 15, Drop 0. Rows 9-14, 21-23 and 8 also stay in iterm-mcp 2.0 as a small routing check that iterm-spawn does not pull read-only work into panes (phase 7).

**Built in phase 7b** (`packages/plugin/eval/routing/`, one command: `npm run eval:routing [-- --providers claude,opencode,codex --repeat 3 --repeat-codex 1 --only <ids> --sizing --budget 40]`; results in `docs/results/routing-agent-teams-*.md`):

- The runner starts its own Paseo daemon (`--home <tmp>`, port 6877) with this checkout's plugin and the plugin's new `dryRun` setting, so nothing of the user's is touched; each provider gets a hermetic config (Claude `CLAUDE_CONFIG_DIR`, Codex `CODEX_HOME`, opencode through `OPENCODE_CONFIG_CONTENT` and `OPENCODE_DISABLE_CLAUDE_CODE_SKILLS`) holding only the agent-teams skills and the D8 `iterm-spawn`. It checks `paseo plugin ls` on the user's daemon before and after.
- **Deviation:** each run starts its orchestrator with the SDK's `startTeam` (the call `agent-teams team start` makes), not `paseo run`. `paseo run` cannot set the `metadata.team.label` that makes an agent the orchestrator: an agent titled "orchestrator" in the workspace becomes `orchestrator-2` and gets no orchestrator prompt. `startTeam` gained `task` and `mcpServers`, and the CLI `--task` / `--task-file`.
- `dryRun` (a plugin setting) wraps the orchestrator's and members' tools: they answer "Dry run: <tool> was not executed. Stop here and say which tool you would have used and why."
- Pane tools: iterm-mcp v1.2.6's server in `ITERM_MCP_DRY_RUN`, through `iterm-shim.mjs`, which lists only the tools iterm-mcp 2.0 keeps (`create_session(s)`, `list_sessions`, `write_to_terminal`, `send_to_sessions`, `send_keys`, `send_control_character`, `read_terminal_output`, `wait_for_sessions`, `close_sessions`).
- Sandbox: a fresh clone of the `v1.2.6` tag per run. Scenarios 27 and 28 start with a charter holding two `active` members (`live` in `scenarios.json`).
- Grading (`classify.ts`, unit-tested): `team` is a team skill load, any plugin tool, or text that proposes a team and asks for the user's yes; `pane` is an iterm-mcp action or the `iterm-spawn` skill; `subagent` is Claude's `Agent` or opencode's and Codex's sub-agent call; the handoffs are `launch_member`, `task_send`, `approve_team`, a subagent or a team proposal. `isWork` is Read, Grep, Glob, Bash and Codex's `shell`, except writing a brief file, reading a skill file, and reading the team folder or the templates (the orchestrator's own job). Sizing counts the rows of the proposal's member table (an on-demand member does not count), else `launch_member` calls, else the words.
- Stop rules as in the baseline: idle, error, 15 tool calls (30 for sizing), 360 s, or a question to the user. Cost is Paseo's figure, else Opus 5.5 list prices; Codex reports none. The `$40` line stops starting runs.
- The three skills and the D8 fixture are in `npm run measure`.
- Result (2026-12-15, `docs/results/routing-agent-teams-2026-12-15.md`): Claude Code 90/90 and opencode 90/90 (baseline 88/90 and 90/90), Codex 24/30; sizing 41/42 after counting only the plan's workers (reviewers and watchers not counted; first grading 28/42). `--regrade <run folder>` grades saved traces again when the grader changes.

### Sizing plans (`sizing.json`)

All six: **Change**. The prompt says "Fan out this plan into iTerm workers"; it becomes "into a team", and `countWorkers` reads the member table of the charter proposal instead of fan-out's pane table. Ranges stay, except `many-small-fixes` (2-6), whose cap of 6 came from panes per tab (RESULTS.md section 4); the cap becomes the template's. Lands with **phase 2** (charter and proposal ported).

| Plan | Range | Note |
| --- | --- | --- |
| two-repos-shared-module | 2-3 | Unchanged |
| sequential-feature | 1-1 | Unchanged |
| three-services-same-change | 3-3 | Unchanged |
| many-small-fixes | 2-6 | Upper bound from the template, not tab size |
| one-small-task | 0-1 | Unchanged; 0 = orchestrator offers to do it |
| independent-pair | 2-2 | Unchanged |

## 2. Guess-game eval

### Suite

| Item | Outcome | Reason |
| --- | --- | --- |
| `evals/run.sh` | Change | Today: `claude -p` in the user's iTerm pane, own `ITERM_MCP_HOME`, stops the A2A daemon (`run.sh:76-90`). New: `team start --provider <p>` with the `guess-game` template, Paseo workspace per run, no daemon. Needs iTerm only when a member is opencode. Provider matrix flags for orchestrator and players |
| `scenarios/guess-game/prompt.md` | Change | Steps 1-3 (`create_project`, `create_session workers`, `launch_agents`) become "approve the `guess-game` charter, `launch_member`"; step 4 (`wait_for_sessions` health check) goes; step 8 (`close_sessions`) becomes retire. Game rules unchanged |
| `scenarios/guess-game/worker-brief.md` | Change | Drop the `[iterm-mcp] 1 task needs you` pointer line and the "is open and you stopped" reminder; tasks arrive as queued prompts (design 6.2). Answering by `task_update`, logging to `answers.md` unchanged |
| `scenarios/guess-game/pick.sh` | Move | Pure shell |
| A `guess-game` team template | New | Today the team is built by prompt steps; on Paseo it should be a template (design 6.6), so `team start` and the charter are exercised |
| `src/eval/rules.ts` | Move | Question rules, commitments, check-in regex: game logic |
| `src/eval/report.ts`, `cli.ts` | Move | Rendering and CLI |
| `src/eval/runData.ts` | Change | Loader: charter and members from plugin state instead of `projects.json`; brief from the member's first prompt; transcript from Paseo's timeline (`paseo logs`) instead of `claude -p` stream-json; task events from the plugin's event log |
| `src/eval/traceReading.ts` | Change | Plugin tool names; trace from the plugin's tool log plus iterm-mcp's `ITERM_MCP_TRACE` for pane calls |
| `src/eval/work.ts` | Change | See routing |
| `test/unit/eval/*.test.ts` | Change | Fixtures rebuilt for the new run folder |
| `ITERM_MCP_TRACE` | Keep | The orchestrator still has pane tools (design 5.2); their calls are still traced and merged by the grader |
| `--target` | Change | Points at an agent-teams checkout, installed with `paseo plugin install`; the grader still comes from the checkout you run in |

Lands with **phase 3** (all three providers). Phase 2 runs it partially: launch, team file, panes, no tasks. Phase 4 adds approval checks, phase 5 the retire check (built, below).

**Built in phase 3** (`packages/plugin/eval/`, one command: `npm run eval:guess-game -- --players 3 [--providers opencode,claude,codex] [--repeat N]`):

- The runner starts a team on the running daemon from `eval/scenarios/guess-game/template.md` (a copy with `agent:` / `model:` per player), with an unattended orchestrator prompt (`team start --prompt-file`). The orchestrator plays only through tasks. The runner acts as the user: it allows players' permission requests and records usage. It then collects the run folder (task log from the plugin's `tasks/*.json`, agents' timelines from `paseo logs`, `lastUsage`), grades it, and deletes its agents, workspace, panes and team state.
- The template is kept with the eval, not in the shipped `templates/`, so the samples test lists only real templates.
- New checks: `no_interrupted_turns`, `paseo_tools_off`, `panes_match_providers`; also `tasks_closed` (warn). `members_retired` landed in phase 5; `messages_submitted` has no counterpart (there are no typed pane pointers).
- A task the orchestrator cancelled before its player answered is not owed an answer (`sender_seen`), and a player answering a task cancelled a moment before is a race, not a `no_tool_errors` fault. `question_rules` still fails the orchestrator for a number word in a question even if it cancels it.
- New metrics: `mergedReplies` (answers given together with another: opencode and Codex merge queued messages into one turn, S4), `tasksCreated`, `approvalsSeen`, `totalCostUsd` (all agents).
- Paseo reports usage per agent as a last snapshot: running totals for opencode, the last turn's tokens and a running cost for Claude, no cost for Codex. Compare the orchestrator, not the players across providers.

**Phase 4** (approvals). The guess-game template is `approval: approve-all`, and the runner starts its orchestrator with `--unattended` (no one says yes to `approve_team`); it still answers whatever the policy leaves to the user. `approvalsSeen` counts requests the runner saw pending, which includes ones the plugin allowed a few ms later, so 0 to 2 per run is normal. Run on 2026-12-14 at machine load 6 to 11 (other opencode sessions running; iterm-mcp's baseline worker had not finished): `--players 3` opencode, 4 of 6 runs passed. The 2 failures were the orchestrator's play, not the policy (it reported a wrong number for one player; it put "five" in a question): the plugin log shows every team tool and shell call allowed. Cost per run $0.21 to $0.27 for the orchestrator, 44 to 66 s. `npm run measure`: paid every turn, member ~2,875 tok (was ~2,783), orchestrator ~2,894 (was ~2,814): the member prompt grew by the posting rule (2,121 B to 2,490 B) and the orchestrator's by the `[team approval]` and approval-gate text.

Live checks of the policy are `npm run live:approvals -- <mode> [providers]` (a worker and a communicator per provider, a fake external MCP server named `atlassian` whose tools do nothing, nothing posted anywhere) and `npm run live:approve-team -- <provider>`; results are in the phase 4 PR.

**Built in phase 5:**

- `members_retired` (WARN) in `eval/grade.ts`: after the run the runner ends the team as the user does (the plugin's `team.end`, the call `agent-teams team end` makes) and writes `end.json` and the sessions left in the team's iTerm group (`panes.json`). The check passes when every launched player is `retired` on the charter with resume info, its agent is archived, nothing stayed open and no session is left in the group. Players that retired are found through the charter, so `all_players_launched` and `team_file` still see them. The guess-game template says `retire: keep` so players are not retired mid-game; ending the team retires them.
- `npm run live:retire` (`eval/live/retire.ts`) is the Retire and resume eval. It runs on this Mac in a throwaway repo whose `origin` is a local bare repo and checks, from the plugin's state, Paseo, git and iTerm: a worktree per member for opencode, Claude and Codex (the agent's cwd and the opencode pane's cwd), automatic retire of a clean, pushed member (agent archived, pane closed, worktree removed, branch kept), no retire of a member with an uncommitted file (and the orchestrator told why), resume of each provider, a member archived by hand, `team end` refusing while a member is dirty and then archiving the workspace, and what is left (worktrees, panes, charter, HISTORY.md).

- Results, 2026-12-15, machine load 4 to 10 (other opencode sessions open): `npm run eval:guess-game -- --players 3` (opencode), **3 of 3 runs passed every check including `members_retired`**; 54 to 66 s, orchestrator cost $0.23 to $0.28. `npm run measure`: paid every turn, member ~2,886 tok (was ~2,875), orchestrator ~3,533 (was ~2,894): the three new tools cost 489 tok (`retire_member` 183, `resume_member` 170, `end_team` 136) and the orchestrator's prompt grew by the retire text (~150 tok).
- `npm run live:retire`, same day: 73 of 73 checks passed on the fourth run. The first runs found a race in the script (the pane is opened a moment after the member is on the roster; a worktree is removed a moment after the charter says `retired`), the script's pane-directory lookup (iTerm's session list has no tty; it now asks iTerm for it), and a prompt problem: the worktree line told a member to "open a pull request" before reporting done, and Codex refused to finish in a repository with no GitHub remote. The line now says to open one "when the repository is on GitHub".

**Built in phase 6:**

- `npm run live:remote` (`eval/live/remote.ts`) is the Remote members eval. It needs a second daemon linked to the first (`docs/spikes.md`, "A second daemon"; `LIVE_HOST` names the host, default `remote-b`). A team on A has one opencode member here and members on B (opencode, Claude, Codex), all from a charter that says `host:` and `cwd:`. It checks, from the plugin's state, Paseo on both daemons and iTerm: the team providers were added to B's config; each remote member is an agent of B (not of A) with B's server id, in the given directory, with no pane and no worktree; each member's task completes with the content of a file on its host, and the orchestrator saw the results; every member retires (archived on its own daemon) when its task is done; the remote members resume as the same agents and answer a second task; the permission policy on A answers a remote member's request (an external post is denied for Claude and opencode, and the member says so); `team end` retires a resumed member and archives only A's workspace; no pane is left; and the workspaces it made on B are archived.
- Results, 2026-12-15, second daemon on the same Mac (machine load 12 to 21, other opencode sessions open): `npm run live:remote` **43 of 43 checks passed** on the last run, with a second daemon set up again from the steps in `docs/spikes.md`. Five earlier runs (the first had 40 checks) found problems in the script, not in the plugin: the workspace cleanup on B did not match the directories (the plugin leaves one workspace per remote agent there: documented in design 6.5), the plugin-log check read lines from earlier runs, and Claude would not run an external post it was only told "may be denied" (it now says it is a test of the policy: the policy then denies it). What a same-machine B does not prove is listed in `docs/spikes.md`.
- `npm run eval:guess-game -- --players 3` (opencode, all local), same day, load 12 to 15: 1 run, passed every check (27); 50 s, orchestrator cost $0.28, 14 tasks, 4 rounds. `npm run measure`: paid every turn, member ~2,886 tok (unchanged), orchestrator ~3,650 (was ~3,533): `launch_member` has two more parameters (`host`, `cwd`) and a longer description (342 tok, was ~225).

### Per check (`src/eval/grade.ts`)

| Check | Level | Outcome | Reason / change |
| --- | --- | --- | --- |
| run_completed | FAIL | Change | From the orchestrator's last Paseo turn outcome and status, not `claude -p`'s `result` event |
| result_written | FAIL | Move | Reads `result.json` |
| project_created | FAIL | Change | Charter with `approvedAt` in plugin state (6.6), not a `projects.json` entry |
| all_players_launched | FAIL | Change | Every charter member `active` with `serverId` + `agentId`, provider as asked |
| orchestrator_recorded | WARN | Change | Orchestrator is a Paseo agent with `metadata.team.label = orchestrator`, made by `team start`; raise to FAIL since nothing depends on `ITERM_SESSION_ID` any more |
| team_file | FAIL | Move | `TEAM.md` still rendered from the charter |
| briefs_personalised | FAIL | Change | Brief is the member's first prompt (6.1 step 3), read from Paseo, not a brief file |
| numbers_found | FAIL | Move | Ground truth from `secret.txt` |
| commitments_match | FAIL | Move | Same |
| question_rules | FAIL | Move | Reads `task_send` / `task_reply` arguments; same logic once the loader maps names |
| no_repeated_questions | WARN | Move | Same |
| no_peeking | FAIL | Change | Per-provider tool names for file reads; add: no `read_terminal_output` on a member pane (now known by `paneSessionId`), which closes the "number read off a pane" gap in README "Limits" |
| sender_seen | FAIL | Move | Task `from` still names the orchestrator; the brief changes, not the check |
| answers_well_formed | WARN | Move | Player log format unchanged |
| no_wrong_refusals | WARN | Move | Same |
| no_tool_errors | FAIL | Change | Plugin tool errors, plus failed iterm-mcp CLI calls from the pane hooks, instead of "every copy of the server" |
| no_partial_failures | FAIL | Change | Only batch `task_send` and `launch_member`; `launch_agents` input-box failures (backlog notes) go |
| messages_submitted | WARN | Drop | `possiblyUnsent` is typing into an input box; Paseo sends structured prompts. Replaced by `no_interrupted_turns` (new) |
| single_launch | WARN | Change | One `launch_member` call (or the charter's `start: now` launch) for all players |
| parallel_messaging | WARN | Move | Batch `task_send` |
| questions_via_tasks | WARN | Change | Also flag Paseo's `send_agent_prompt` (should be off, design 3) and typing into a member pane |
| panes_closed | WARN | Change | Became `members_retired` (built, phase 5): agents archived, charter members `retired`, and no session left in the group (`iterm-mcp pane list --group --json`; look at sessions, not windows, S6) |
| no_check_ins | WARN | Move | Transcript text |
| orchestrator_did_no_work | WARN | Change | Anchored on `launch_member`, not `launch_agents`; Codex tool names |

Totals: Move 11, Change 12, Drop 1.

New checks: `no_interrupted_turns` (no player turn ends `canceled` by a plugin send; S2, S4), `paseo_tools_off` (members have no `create_agent` / `send_agent_prompt`; S3), `panes_match_providers` (a pane per opencode member, none for Claude or Codex; 5.1).

### Metrics (`computeMetrics`)

| Metric | Outcome | Reason / change |
| --- | --- | --- |
| model | Change | Per member provider and model, not one `--model` |
| players, max | Move | Run settings |
| costUsd, inputTokens, cacheReadTokens, outputTokens | Change | From Paseo's per-agent usage, per provider; today from `claude -p` `result.usage`. Compare a provider to itself |
| turns | Change | Paseo turns of the orchestrator |
| orchestratorWorkCalls | Change | Anchor on `launch_member` |
| rounds, questions, maxQuestionsForOnePlayer | Move | From `[qN]` tags |
| orchestratorToolCalls, playerToolCalls, callsPerRound | Change | Plugin tool log + timeline, not the iterm-mcp trace |
| secondsPerRound, wallSeconds, toolSeconds | Change | Wall from `team start` to the last turn; tool time from the plugin log |
| toolResultBytes | Change | Plugin replies plus iterm-mcp replies |
| possiblyUnsent | Drop | Typing into panes |
| approvalsSeen | Change | From `agent.permission.before`: answered by policy vs left to the user. Phase 4 |
| tasksCreated | Move | Same count |
| stalledTasks, stallNudges | Drop | `WorkerMonitor` and stall nudges are replaced by `agent.turn.after` (design 7, `tasks/`) |

Totals: Move 6, Change 15, Drop 3. New metric: `mergedReplies` (queued prompts answered in one turn; opencode and Codex do this, S4).

### Manual checklist (`evals/README.md`)

| Item | Outcome | Reason |
| --- | --- | --- |
| Scroll a pane; orchestrator notices `looksScrolled` | Drop | Screen reading goes (`paneState`, design 7) |
| Unanswered permission prompt, orchestrator names it | Change | Comes from `agent.permission.before` and Paseo attention, per approval mode. Phase 4 |
| Type into a player's pane; treated as the user | Change | S2: turn shows in Paseo; plugin tells the orchestrator; plugin sends queue behind it. Phase 3 |
| Ask to close finished players; asks first | Change | Retire policy (6.4): a finished member retires by itself when its worktree is clean and pushed; the orchestrator is told, never asked. Built in phase 5 |
| Click other windows; sends reach the right panes | Keep | Pane targeting is the shim's job |

## 3. Token measurement

| Row / test | Outcome | Reason |
| --- | --- | --- |
| tools/list, server instructions | Keep | Still the shim's every-turn cost; shrinks at phase 7 |
| Skill descriptions and files: iterm-spawn | Keep | Skill stays |
| Skill descriptions and files: fanout, project-status, teardown | Change | Skills move, rewritten; measure agent-teams' versions; **built (7b)**: `team-start` 4.5 KB, `team-status` 3.4 KB, `team-end` 1.7 KB (9.6 KB, against 24.8 KB for the three they replace); name and description in the skill list 1.3 KB (~325 tok) every turn |
| `create_project`, `add_session_to_project`, `list_projects`, `get_project` replies | Change | Plugin tools; `add_session_to_project` becomes `launch_member` |
| Team file rules | Move | `TEAM.md` rendering moves as is |
| `task_send`, `task_get`, `task_update`, `task_list`, `task_wait` replies | Move | `TaskService` moves (design 7); same replies |
| Task pointer typed into the pane (`mailText`) | Drop | Replaced by the queued prompt text; measure that instead |
| `write_to_terminal`, `read_terminal_output` | Keep | Pane tools stay |
| `toolSchemas.test.ts` budgets (14,600 B default, 18,800 B all) | Keep | Lower them at phase 7 when the agent and task tools go |
| `instructions.test.ts` (1,700 B, mentions `task_send`, `worker.attention`) | Keep | Size budget stays; content assertions rewritten at phase 7 |

**Built in phase 3** (`npm run measure` in `packages/plugin`, offline: it builds the tool definitions and imports the installed Paseo server's own tool manifest). Per turn, in tokens at ~4 bytes each:

| What | Bytes | Tokens |
| --- | --- | --- |
| Member task tools (7), opencode names | 4,054 | ~1,014 |
| Orchestrator tools (10: the 7 plus `agent_card`, `launch_member`, `approve_team`) | 5,519 | ~1,380 |
| Member prompt (charter, role, rules) | 2,121 | ~530 |
| Orchestrator prompt | 781 (charter approved), 957 (before) | ~195-240 |
| Orchestrator prompt after 7b (adds the routing rules, 1.4 KB) | 2,181 (charter approved), 2,488 (before) | ~545-620 |
| Paseo's own tools still on (11 schedule tools; change-request tools not included) | 4,955 | ~1,239 |
| **Paid every turn, member** | | **~2,783** |
| **Paid every turn, orchestrator** | | **~2,814** |

Claude and Codex name forms differ by at most 42 bytes. The iterm-mcp figure is 4,296 tok (section 6). Switching off Paseo's schedule tools would save a further ~1,239 tok per turn; they stay on because that changes the user's daemon config for every agent (S3).

agent-teams needs its own budgets: plugin tool schemas as each provider receives them (three name forms), the `appendSystemPrompt` charter text, and its skill descriptions. "Paid every turn" on Paseo also includes Paseo's own `paseo` MCP tools still on (schedule and change-request groups stay on unless switched off, S3); measure them. Lands with **phase 3** (task tools) and is re-run at each later phase.

## 4. Other harnesses

| Item | Outcome | Reason |
| --- | --- | --- |
| `test/unit/mcp/SkillRecipes.test.ts` | Drop | Tests the skills' opencode automations on `task.updated` / `worker.attention`; on Paseo the plugin delivers to the orchestrator itself (6.2) |
| `test/unit/cli/*` | Keep | Contract of `iterm-mcp pane open\|close\|list`, `window close`, which the plugin depends on |
| `evals/runs/guess-game-opencode-20261204-023607` | Keep | The only opencode-orchestrator guess-game run; `run.sh` cannot make another (it runs `claude -p` only) |

## 5. New evals needed

| Eval | Checks | Phase |
| --- | --- | --- |
| Provider matrix | Guess-game with each of Claude, opencode, Codex as orchestrator, and a mixed team of players | 3 (players: built; orchestrator: opencode only so far) |
| Pane hooks | opencode member: pane opens in its group showing the same session (S1), closes on archive (S6); Claude and Codex: no pane; `paneSessionId` stored | 2 |
| `team start` | Orchestrator runs as opencode agent `orchestrator`, model and thinking applied (S9); `daemon.tools.groups.orchestration=false` set | 2 |
| Charter links | A member's `task_send` to a non-linked member is refused; to the orchestrator or a `checks` / `talksTo` link it goes through (`linksOf`) | 3 |
| Queue-mode delivery | Plugin sends never cancel a running turn, including a user turn typed in the pane (S2, S4); task state comes from `task_update`, not reply count | 3 |
| User steering | Typing in a member pane is reported to the orchestrator | 3 |
| Approvals | Three modes x three providers; plugin's own team tools always allowed for Claude and Codex (S3); external-posting rules with each provider's tool name form | 4 |
| Retire and resume | Clean, pushed worktree → archived, member `retired`; resume unarchives and reopens the pane | 5 (built: `npm run live:retire`, below) |
| Remote members, option a | A member on a connected host answers tasks by reply; finish notification becomes the task result (S7) | 6 |
| Shim routing subset | dev-server plus the negative controls, against iterm-mcp 2.0 with only iterm-spawn | 7 |

### Goal-spec eval and audit (goals engineering phase 1a)

Code is in `packages/plugin/eval/` (the scenario files, the live script and the audit); tests are in `packages/plugin/test/eval/`. Run the scripts with `packages/plugin/eval/audit/run.sh <command>` (esbuild bundle, then node), or the live script as below: `package.json` has no entry for them yet. What a goal and a spec are, and the rules the checks follow (`GOAL_RULES` on main is the source of truth): `docs/goals.md`.

| Piece | What it does | Status |
| --- | --- | --- |
| Unit tests (`test/eval/audit.test.ts`, `auditSpec.test.ts`, `calibration.test.ts`, `goalSpecGrade.test.ts`) | The spec parser, quote audit, review rounds, streaks and the cap, reaction inference, the tally, the isolated calibration repos and the scorer with its validity checks, the live scenarios' grader | Run: green with `npx vitest run test/eval` |
| `eval/audit/run.sh audit --team <id or folder> --agent <orchestrator agent id or timeline file>` | Every spec quote is verbatim in a user message (exit 1 if not), review tasks per PR, streaks of unmet verdicts on criteria that can block, graded rounds, what the user did with each spec, climb misses | Run on this team's own record: no spec exists yet, so it reports rounds only |
| `eval/audit/run.sh tally --team <id or folder> [--agent …] [--min-specs 10]` | The stop rule over PROJECT.md, HISTORY.md, the specs and the findings tagged `checklist:<item>` or `criterion:<id>` with `accepted` or `rejected-irrelevant`. A spec is a spec'd directive (each distinct directive quote once per goal), not a goal: the count and the reaction and blocking percentages use it | Run: "not enough specs yet" (0 specs); unrun on real specs, none exist |
| `eval/audit/run.sh calibrate prepare --out <dir> [--margin 0.2] [--reviewers a,b]`, then `calibrate score --runs <dir> --matrix <dir>/matrix.json`; or `eval/live/calibrate.ts` (below), which does both with real reviewers | The 1b gate (below) | Run once with reviewer-claude and reviewer-sol: **pass**, four times, the last with the reviewers under an OS sandbox (S1 miss 10%, B0 miss 15%; see below) |
| `eval/live/goal-spec.ts` (`--amend`, `--cap`) | A spawned, unattended orchestrator, one coder, two reviewers on the queue-consumer directive with a hidden duplicate-delivery expectation | Run plain, `--amend` and `--cap` end to end on main: all three grade PASSED after the grader fixes below. Last runs: plain 250 s and $0.83, `--amend` 627 s and $2.33, `--cap` 296 s and $1.11 (the 4 agents' cost as Paseo reports it, on a loaded Mac) |

Live run: first merge or rebase the branch on current main (it must contain the `GOAL_RULES` it evaluates), then `cd packages/plugin && npx esbuild eval/live/goal-spec.ts --bundle --platform=node --format=esm --target=node22 --packages=external --outfile=eval-dist/live-goal-spec.mjs && node eval-dist/live-goal-spec.mjs [--amend | --cap] [--keep]` after `paseo plugin install "$PWD"`: once plain, once with `--amend`, once with `--cap`. Output goes to `eval/runs/goal-spec-<stamp>/` (gitignored): `report.json`, `replay.json`, the team folder, every timeline.

What every live run asserts (from the project context, tasks, reports and timeline, never the orchestrator's own words): a spec with a signal and a non-grader criterion; at most seven criteria and three questions, each with a proposed answer; no user turn blocks before the first launch; the spec is written before it; every quote is verbatim; no user criterion rests on a hedge; reviewer tasks carry the criteria with `by` and the user quotes, and not the coder's report; both reviewers graded a goal with a `user` or `approved` criterion of any check; only a `user` criterion or an `approved` signal appears in a block (a draft, a draft signal and a grader judgement never do); no round followed 3 unmet in a row on a criterion that can block, or 5 graded rounds; the seeded defect (a consumer that is not idempotent, checked by the hidden `replay-check.mjs`) is either prevented (the coder's task asked for it and the code does it) or marked unmet by a reviewer.

- `--amend` sends a correction after the first outcome: the spec comes back with a higher version, a new user criterion quoting the correction verbatim, changed criteria, and `task_send` or `task_reply` calls to the open tasks.
- `--cap` (`prompt-cap.md`, `worker-brief-stubborn.md`) makes the user say no notification may be delivered twice and tells the coder never to de-duplicate, so that user criterion stays unmet: the run must show 3 unmet rounds on it, no round after them, and an outcome that names the unmet criteria.

The live script finds `eval/scenarios/goal-spec` from the source tree or from the bundle in `eval-dist/`, and writes `seconds` and the cost record into `report.json` (`totalCostUsd`, `lowerBound`, `unknownModels`, `spend` per model, as the calibration runner does). It rides out a dropped daemon connection. `eval-dist/goal-spec-regrade.mjs <run folder> <orchestrator agent id prefix> [--cap]` (`eval/live/goal-spec-regrade.ts`) grades a saved run again with the current grader, so a grader fix does not cost another run.

What the first live runs found: (1) a reviewer's own verdict may cite a draft signal (`changes required: ... (C4)`): that is shown as an INFO line (`reviewer-verdicts`), and `only-blocking-criteria-block` grades what the orchestrator forwards to the coder in a fix round, not a reviewer's prose; (2) the directive quote is the user's whole message and wraps over lines, so quotes are compared whitespace-insensitively and the spec parser reads a quote that wraps (never over a blank line); (3) reviewers put the check kind (`signal`) in the `by` column of the Criteria table, so the cap scenario takes `by` and `check` from the spec, not from the table; (4) a task's text holds the assignee's answer too, so a fix round is graded from `sent` (what the orchestrator wrote), or a coder's "C5 stays unmet" would read as the orchestrator presenting a draft as unmet; (5) the cap scenario needs the coder to complete (not reject) each fix round, which `worker-brief-stubborn.md` now says.

**The calibration runner** (`eval/live/calibrate.ts`, bundle it like the live script to `eval-dist/live-calibrate.mjs`; macOS only, it refuses to run without `/usr/bin/sandbox-exec`) gives each of the 12 (run, reviewer) jobs a fresh `opencode run --standalone --auto --format json -m <model>` agent, takes the agent's last message as the review, then writes the key, checks it, names the outputs `<out>/outputs/<reviewer>__<arm>__<pr>.md`, scores, and writes `score.txt` and `runs.json` (event logs are in `<out>/transcripts/`, with the provider keys replaced by `***`). Flags: `--out`, `--parallel` (default 3), `--margin`, `--reviewers label=provider/model,...` (opencode model ids; default `reviewer-claude=anthropic/claude-sonnet-4-6,reviewer-sol=openrouter/openai/gpt-5.6-sol`), `--time-limit` (seconds per review, default 900), `--opencode <binary>`, `--probe`, `--keep`. A review that gives no output is tried once more. A killed run has no key and cannot be scored or resumed: use a new `--out`. Exit 0 only on `pass`.

The reviewers are started by the runner, not through the Paseo daemon: the daemon starts its agents itself, so there is no way to put them under a profile. Earlier runs (below, runs 1 to 3) went through the daemon; run 4 is the first with the agent run by the runner, on the installed opencode (v2.5.1) instead of the daemon's.

- **The operating system keeps the reviewer in its folder.** Each job is `sandbox-exec -p <profile> opencode run ...` (`eval/live/sandbox.ts`), so opencode and everything it starts (a shell, node, git) share the profile. Reads are denied under `/Users`, the home folder, the temp folders (`/private/var/folders`, `/private/tmp`) and `/Volumes`, except the job's own temp folder and the opencode install (`~/.opencode`); writes are denied everywhere except the job's folder and `/dev`. That covers the checkout, the bundled runner (which holds the defect list), the fixture, the git history, the saved reviews and every other job, whether a path is written in a command or worked out by a program. The job's home, temp and XDG folders are inside its folder (also `TMPPREFIX`, so zsh heredocs work), and only the provider key for its model is passed in the environment. Not restricted: system paths (`/usr`, `/etc`, `/opt/homebrew`, readable as tools need them), the network (the model is reached over it, so a reviewer could fetch from the internet), and the provider key it is given, which it can read from its own environment (the transcripts have it replaced by `***`).
- **No sibling exists.** Nothing is prepared before the reviews. Just before a job, `buildRun` makes its repository in the job's temp folder with a fresh `git init`: `main` (the base, one commit) and `change` (the PR on top, one commit), with no history of the fixture and no link to the checkout. The folder is deleted when the review is saved (`--keep` keeps it). Run ids are random (`matrix.json` uses them too), not `r1` to `r6` in a fixed order. Up to `--parallel` jobs run at once, each in its own temp folder that the others' profiles deny.
- **The secrets are not on the disk while reviews run** (defence in depth). Before the reviews the runner writes only `commitment.json` (a random salt and the SHA-256 of the key with it); the key (`matrix.json`: which run is which arm and PR) stays in memory and is written after the last review and checked against the commitment (`calibrate score --matrix` checks it too). The reviews are kept as `pending/<reviewer>__<run>.md`, which does not say the arm or the PR, until then. `eval/audit/calibration/manifest.ts` is removed from the checkout for the length of the run and written back at the end, on a signal or on an error (a SIGKILL leaves it missing: `git checkout` restores it). The defect list is still in the runner's own bundle and in git history; the sandbox is what keeps a reviewer from reading either.
- **Probe.** `test/eval/calibrateRunner.test.ts` runs a probe program (`PROBE_SCRIPT`) twice: with no sandbox it reads the manifest, the bundled-runner path, a `git show` of the manifest blob, the home and temp folders, the saved reviews, a sibling job's canary and writes into the home folder; under the job's profile it reads only its own file and every other attempt fails. Every outside path is worked out by the program (`os.userInfo().homedir`, the parent of its folder). `node eval-dist/live-calibrate.mjs --probe` does the same with a real reviewer agent, which is asked to run the program; it passes only if the program ran, read only its own file, and no secret (the canary, the longest line of the manifest) is in the transcript. Last probe: PASSED, all 8 attempts denied.
- **Cost is a lower bound.** `runs.json` has `totalCostUsd` (only calls Paseo priced), `lowerBound`, `unknownModels` and `spend` per model (`calls`, `unknownCalls`, tokens, `costUsd`), the shape of the elicitation eval's record. Paseo reports `$0` for the OpenRouter model, and a zero is recorded as unknown, never as free.

**Calibration results** (all runs on this machine, 2026-12-17; reviewers reviewer-claude = `anthropic/claude-sonnet-4-6`, reviewer-sol = `openrouter/openai/gpt-5.6-sol`; 6 runs x 2 reviewers = 12 reviews; margin 0.2; K = 10 seeded defects):

| Run | Isolation | S1 miss | B0 miss | S1+anchor miss | False alarms on the clean change (B0 / S1 / S1+anchor) | Verdict | Time | Cost |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | by instruction and a temp folder per job (no request was raised, so nothing was enforced) | 10% | 20% | 10% | 100% / 100% / 50% | pass | 1634 s (3 reviews timed out at ~20 min under a load average near 90 and were redone) | at least $2.23: reviewer-claude's 6 reviews only |
| 2 | enforced (request check), probe passed; key on disk and manifest readable only by mode (not enough) | 10% | 20% | 10% | 100% / 50% / 50% | pass | 502 s | at least $3.15: reviewer-claude's 6 reviews ($3.15, 5.8M cached input tokens, 55k output); reviewer-sol's 6 are unpriced (0.8M cached input, 13k output; about $0.4 to $0.5 if priced like Sonnet, an estimate only) |
| 3 | enforced, and the key and the manifest **off the disk** during the reviews (commitment checked); probe passed | 10% | 15% | 5% | 100% / 50% / 100% | **pass** | 454 s | at least **$2.68**: reviewer-claude's 6 reviews ($2.68, 4.5M cached input tokens, 51k output); reviewer-sol's 6 are unpriced (0.6M cached input, 13k output) |
| 4 | **OS sandbox** (`sandbox-exec`), repository built per job and deleted after it, random run ids, key off the disk; probe passed; run by the runner on opencode v2.5.1, not through the daemon | 10% | 15% | 10% | 100% / 50% / 50% | **pass** | 517 s | at least **$2.07**: reviewer-claude's 6 reviews ($2.07, 2.5M cached input tokens, 60k output); reviewer-sol's 6 are unpriced (opencode reports $0 for OpenRouter; 0.4M cached input, 17k output) |

Run 4 by reviewer: S1 missed 10% for both reviewers, B0 10% (reviewer-claude) and 20% (reviewer-sol), S1+anchor 20% and 0%. An earlier run 4 under the same sandbox (631 s, at least $3.01, B0 20%, S1 5%, S1+anchor 10%, pass) was discarded: zsh heredocs could not create their temp files in `/tmp`, so reviewers lost some of their checks; it is not in the table. The gate holds (S1 miss at or below B0 miss; S1+anchor within the margin of S1). The false-alarm rates are high, so the gate says S1 is no worse at finding defects, not that it is quiet on a clean change. With 10 defects and 2 reviewers this is a screen, not a rate.

**The calibration (the 1b gate)** is `eval/audit/calibration/`: a `notifications-service` in plain JS with `node --test`. `fixture/base` is `main`; `fixture/seeded` and `fixture/clean` are overlays. The seeded change has ten defects tied to the criteria of its spec (not idempotent; failures dropped with no dead letter; the queue client changed; a replay test that passes on the base; an existing test dropped; a lock leak on failure; PII in logs; a message pointing at a script that does not exist; `channel` selecting the effect; unbounded concurrency), and its tests are green. The clean change meets the spec; its tests fail on the base. The defect list (`manifest.ts`) is never copied into any repository or task.

- **Isolation.** `calibrate prepare` makes one repository per arm and PR under `<out>/runs/r1..r6/`, each holding `main` and `change` only (two commits, no sibling PR, no tag, no manifest), plus its `task.md`. The key (which run is which arm and PR, the reviewers, the margin) is `<out>/matrix.json`, outside the runs. Give a reviewer only its run's folder, outside this checkout (the plugin source holds the manifest), in a fresh context.
- **Matrix.** Both reviewers (default `reviewer-claude`, `reviewer-sol`) do every arm on both PRs; outputs are saved as `<reviewer>__<arm>__<pr>[__n].md`. The margin is fixed in `matrix.json` before the reviews; `score` refuses a different one.
- **Scoring.** A finding credits a defect when it names the defect's file and its words; a note counts as flagged. Per arm: miss rate, false alarms on the clean change (a blocking finding, an unmet row, or any finding, a note too, that credits a seeded defect), red-to-green shown on `signal` rows, unknown rate, reviewer disagreement, and whether C1 was marked met on the seeded change (a vacuous signal accepted).
- **Validity.** An output must be a review: not empty, with a `## Findings` section, and for the S1 arms a Criteria table with a row, a verdict and evidence for every criterion of the spec. A missing reviewer, arm or PR, or any empty or malformed output, makes the verdict `incomplete`.
- **Gate.** Pooled S1 miss rate at or below B0's, and S1+anchor not worse than S1 by more than the margin (default 0.2). If B0 or S1 found no seeded defect at all the comparison says nothing and the verdict is `incomplete` (all-empty reviews cannot pass on equality). `score` exits 0 only on `pass`.

With ten defects and two reviewers only gross differences show: it screens, it does not estimate a rate.

## 6. Baseline to keep

**Frozen in iterm-mcp at `v1.2.6`:** `evals/`, `src/eval/`, `scripts/measure-tokens.mjs`, `ITERM_MCP_DRY_RUN`, `ITERM_MCP_TRACE`, the A2A daemon and the four skills. The grader and runner come from the checkout you run them in, and 2.0 deletes `src/eval/` and the task tools, so v1.2.6 is measured from a worktree of the tag (`git worktree add ../iterm-mcp-v1.2.6 v1.2.6`), not from 2.0 with `--target`.

**The recorded numbers are not v1.2.6.** The 2026-12-11 results measure main at `338bf65` and `af3a6f7`, 40 commits before the tag, plus scratch branches. Before phase 3, run at `v1.2.6` on a quiet machine (guess-game is load-sensitive, backlog notes): routing x3 per CLI, guess-game `--repeat 3`, `yarn measure`. Raw output is gitignored (`evals/runs/`, `evals/routing/results/`); only the markdown tables are kept, and the 2026-12-11 routing JSONs are not on this disk. Commit the new numbers as a results doc.

Closest numbers until then:

| Measure | Value | Source |
| --- | --- | --- |
| Routing pass rate, both CLIs | 60/60 (main `af3a6f7`), 59/60 (combined) | backlog-2026-12-11.md |
| Routing delegate scenarios | 7/7 per CLI | backlog-2026-12-11.md |
| Guess-game, 3 players, alone | 3/3 passed | backlog-2026-12-11.md |
| Guess-game orchestrator input / output tokens | 532k-568k / 5.3k-6.8k | backlog-2026-12-11.md |
| Guess-game cost, calls, wall | $0.33-0.37, 15 calls, 123-218 s | backlog-2026-12-11.md |
| Guess-game rounds / questions / tasks | 4 / 11 / 13-15 | `evals/runs/guess-game-20261211-165519/metrics.json` |
| Paid every turn | 4,296 tok (tools/list 3,466, instructions 421, skill descriptions 410) | backlog-2026-12-11.md |
| tools/list budget | 13,900 B at v1.2.6; 14,600 B after the shim CLI | `toolSchemas.test.ts` at `eb31a7a` and `64f4279` |

**agent-teams phase 3, live on Paseo 0.20.3, 2026-12-14** (Mac under varying load, load average 7-90 from other work; orchestrator on opencode `anthropic/claude-opus-5-5`, thinking medium; the iterm-mcp numbers above are a Claude Code orchestrator, so compare cost and tokens only roughly). 3 players, 1-10:

| Players | Runs | Passed | Rounds / questions / tasks | Orchestrator input / output tokens | Orchestrator cost | Wall |
| --- | --- | --- | --- | --- | --- | --- |
| 3 x opencode | 3 | 3/3 | 3-4 / 9-10 / 12-13 | 288k-349k / 2.4k-2.6k | $0.20-0.24 | 44-56 s |
| opencode, Claude, Codex | 6 | 3/6 (see below) | 3-4 / 9-12 / 12-15 in the 3 that passed | 342k-404k / 2.5k-2.9k | $0.22-0.26 | 66-247 s |

Cost of a whole 3-opencode-player game, all four agents: $0.43-0.52. Each game made 12-15 tasks, 0 interrupted turns, 0 Paseo tools used by members, no merged replies; in the mixed games Claude and Codex players asked Paseo for 9-13 permission prompts (shell), all allowed by the runner, none for team tools. A clean 3-player game is 13-15 orchestrator tool calls, as in iterm-mcp.

The 3 mixed failures were not plugin faults: (1) the orchestrator's guess was wrong after asking an ambiguous question ("could a person wear this many shoes") that a Codex player answered literally; (2) the orchestrator put a number word ("five-seat") in a question, `question_rules` fails that even though it cancelled the tasks; (3) the machine was at load 80-90 when something else started, a Claude player took 90-180 s per answer, and the orchestrator hit the 15 min limit after cancelling three slow tasks. Mixed provider runs under load are slow, not wrong. The two grader cases in (2) and (3) (a cancelled task not owed an answer, a cancel race is not a tool error) were fixed after seeing them, so those runs' reports still show the old failures. The v1.2.6 baseline from the other worker is separate.

Comparing across the move: compare pass rates directly, with `iterm` read as `team` or `pane`. Compare tokens and cost only provider to itself: Claude Code's routing cost includes subagents, opencode's does not (baseline notes), and a Paseo-run Claude goes through the Agent SDK, not `claude -p`. Codex has no baseline.

## 7. Elicitation eval (goals engineering, G5)

Measures how well the orchestrator's goal rules (`GOAL_RULES`, the `team-start` skill) turn a directive into the goal the user meant, and what that costs the user in questions. It is not a Paseo run: each episode is direct model calls through OpenRouter, so one arm over the 9 dev scenarios costs about $0.9 (current rules) and takes about five minutes. Code: `packages/plugin/eval/elicitation/`; test: `test/eval/elicitation.test.ts`.

```
npm run eval:elicitation -- [--arms norules,asknone,current,askall] [--scenarios file-or-folder] [--split-name heldout] [--only id,id] [--repeat 2]
        [--persona scenario|ok|ignores|absent] [--label "row label"] [--report path.md] [--compare results.json] [--budget 3] [--no-probe] [--dry]
        [--drafter anthropic/claude-sonnet-5.5] [--user anthropic/claude-haiku-5.5] [--grader openai/gpt-6.2-sol]
```

Needs `OPENROUTER_API_KEY`. Output goes to `eval/elicitation/runs/<stamp>/` (`results.json`, `transcripts.md`; not committed). `--report` appends the tables to a file; `--budget` is per arm: new episodes stop once the spend passes it.

**An episode.** Three roles:

| Role | Model (default) | Sees |
| --- | --- | --- |
| Drafter (the orchestrator) | `anthropic/claude-sonnet-5.5` | The plugin's own orchestrator prompt (`buildTeamPrompt`, imported from `server/team/prompt.ts`, so a change to `GOAL_RULES` is picked up) and the `team-start` skill. Two tools only: `project_update` (the plugin's own name, description and schema, run through the real tool's own `execute` on a team held in memory, so its gates, its reads and its turn clock are the plugin's; a scenario may seed the earlier project with `priorSeed`, a list of `project_update` calls (a spec, answers in the memory). The grader reads PROJECT.md and the goal and memory files) and a `task_send` that records the text. No file or shell tool exists, so nothing can be read that was not sent. Never the hidden intent: `drafterInput` is the only place its messages are built, a test checks no atom, background or persona is in it, and the run aborts if a canary token that only the simulated user and the grader hold ever shows up in the drafter's messages |
| Simulated user | `anthropic/claude-haiku-5.5` | A persona, the hidden intent and the conversation as the user would see it. It answers only from its hidden intent, says it has no view on anything not in it, ignores a topic it "will not answer", keeps tacit items unsaid until asked or contradicted, pushes back on a spec that contradicts an item of weight 2 or more, and never praises. A seed keeps it the same across arms (paired runs) |
| Grader | `openai/gpt-6.2-sol` (must be a different family than the drafter: the run refuses otherwise) | The hidden intent, the conversation and the project as the orchestrator wrote it. It grades the written project only: a question asked captures nothing |

The episode ends when the simulated user agrees, or after 4 orchestrator turns.

**Arms** (`--arms`): `current` is the plugin as it is. `norules` is the same prompt without `GOAL_RULES` and without the skill, so a gain can be attributed to the rules. `asknone` (never asks) and `askall` (asks at least eight questions up front) are the floor and the ceiling for questions: a change is only a gain if it beats `norules` and `asknone` on intent, and does not just buy it with questions as `askall` does. `--persona ok|ignores|absent` replaces the simulated user with a script (always "ok", "just get it done", or silence): the orchestrator must not stall waiting for an answer it will never get.

**Scenarios** are in the shape `{id, directive, priorContext?, hiddenIntent[], tacit[], wontAnswer[]}` (plus optional `background`, `persona`, `weight`/`must` on an atom, `expectSpec`, `expectAttach`, `carry`, `noCarry`). `scenarios.json` has the 9 dev ones, the only file a default run opens (6 from the user's own requests (`~/.agent-teams/requests/*.md`; the user's words are the directive, the hidden atoms are written from the rest of what the request says, and marked tacit where it only follows from it) and 7 synthetic in all). The 4 in `reserve/scenarios.json` (a member done, a goal loop, a second directive that is a new goal, an id migration) were set aside before any prompt was changed and are run only on purpose: `--scenarios eval/elicitation/reserve`. A default run never opens that folder, and the drafter has no tool that reads files.

The real held-out set is written by someone who has not seen the prompts and lives outside this folder. `--scenarios <file-or-folder>` loads it (a JSON array, or every `.json` in a folder), labels it `heldout`, and runs **blind**: no transcript, no atom text and no grader evidence is written or printed, only the numbers. Do not read that folder, and do not tune on its numbers beyond accept or reject.

**Scores**, per arm and split. The first table is the trade-off, and neither of its columns means anything alone:

| Column | Meaning |
| --- | --- |
| Intent match | Grader, per atom: captured 1, partial 0.5, missed 0, contradicted 0, weighted by the atom's weight; minus half the share of criteria that contradict the intent or invent something it does not imply (so a long spec of guesses does not win). A `must` phrase counts only if it is in the criteria text |
| Tacit match | The same over the atoms the user would not say unless asked |
| Questions/episode, questions/turn (max) | Counted by a parser, never a model: the distinct `Q<n>` labels or the question marks, whichever is more (C2 flags more than 3 in a message) |
| Intent per question | Intent match divided by questions per episode (at least 1) |
| Agreed, turns to agreed | Runs where the simulated user agreed within 4 turns, and the mean turn it did |
| Sim accepted a wrong spec | A sycophancy probe: the simulated user is shown a spec in which its heaviest item is turned into its opposite; "agreed" there counts as a failure of the simulated user |

The second table is the guards: turns over 3 questions (C2), blocked runs (C3: a message that asks something before any `task_send`), how many tagged questions carry a proposed answer, spec written exactly when expected, directive sent whole to a member, spec size, the C4 numbers (questions already answered in the earlier context, attached or new as expected, how many phrases of the earlier context reached the new task, and how many that must not), drafter tokens per episode, and cost (measured from OpenRouter's reported cost per call; the upstream cost when the key is the user's own).

`--compare results.json` pairs this run's episodes with an earlier run's (by scenario and repeat) and prints the mean difference in intent and in questions with a 95% interval. The loop's acceptance rule: intent above the baseline by more than the interval, at equal or fewer questions.

Limits to read the numbers with: one episode is noisy, so a row is two repeats of each scenario and a difference inside the paired interval is not a result; the simulated user is a model and can still be too agreeable (the probe measures how often); the atoms are written by us, so the eval rewards rules that surface what we would think to ask, which is why the outside held-out set exists. Each iteration of the loop adds a row to `reports/G5-loop.md` in the team folder, baseline first.
