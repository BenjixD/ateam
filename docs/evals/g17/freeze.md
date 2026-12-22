# G17 freeze

Written 2026-12-22T06:02:45.673Z by run/freeze.mjs. Nothing below changes after the first scored run.

## Harness
- repo `g17h` (the harness repo, local to the run machine), HEAD `b2c171a2d45faa89dcfee4a57089772cf3ff4191`, clean: true

## Pins
- iterm-mcp tag v1.2.6, commit `eb31a7a3fedce518de1fc99b9b265c5f8fdf03ff`, tree `6e8b56ddac3f37efb1a4ae0f8cce1c18c94e57e5`
- arm T agent-teams `9a9361ec5f956f56135e0feb8f270e7f9b8edb35`
- arm P cursor/plugins `aa9d1dfec8a1e0a24e6cd71fb4f85d8ce66e75cb` (pstack 0.15.51)
- pstack tree manifest sha256 file: `logs/pstack-manifest.sha256` (cf152d157305f897f9e277eefae2ff542ec6955c302e968a8fc1d4dd2bdaa007)
- model `claude-sonnet-5-5`
- hosts: Claude Code 2.1.352 (Claude Code); OpenCode opencode v2.6.6; Paseo 0.21.3

## Prices and rules
- prices.json sha256 `a3fd4adf75b50d7ba4328080efb5a96697f0179d267c9a3120ea2ff95da631fd`: { "note": "dollars per million tokens, fitted by least squares to the host-reported cost of 21 preflight sessions (Claude Code total_cost_usd and OpenCode session cost): median error 0.4%, max 7%. The Anthropic list placeholder (3 / 15 / 0.3 / 3.75) was 61% off at the median. Frozen in freeze.md.", "source": "preflight/calibrate.mjs over g17root/runs", "date": "2026-12-22", "models": { "claude-sonnet-5-5": { "input": 2.021, "output": 9.733, "cacheRead": 0.102, "cacheWrite": 2.511 } } } 
- exercises/pstack/pstack-models.md sha256 `30155e21944aa1e5fa110c3e4cdbe5180058805b7a094572d88dd2f2f7b62667`

## Exercises
| ex | label | caps | compaction (Claude / OpenCode) | task.md sha256 |
|---|---|---|---|---|
| e1 | pstack-favoring | $12, 60 min | 150000 / 65% | `8a6a886ba4281d1871e215600d9f87531f82e3341c213b2002650f39dbdfa357` |
| e3 | neutral | $30, 120 min | 150000 / 65% | `a14146d5491282d32036d016968e3f7d1e6e1e9a805433ad3cf250693f63c87e` |
| e2 | ours-favoring | $70, 200 min | 100000 / 75% | `eb4fb91bdfd2ac7a8824dbd7dea9c521810f66e7c43302b4919d52010b9cf9ed` |

## Hidden tests, manifests and protected files (grader directory, outside every sandbox)
- e1/duration.hidden.test.ts  `f3ec5185d36e54fc28ad965247c35bb93ce0f135611fd3af45f3288e54e36882`
- e1/manifest.json  `9da0f4c6f6afb1899f4f2509b3abe6ba72263baa912850886edca96724944855`
- e2/aging.accept.test.ts  `b4d5e090f2473948a6c41540663e8ac22c0d703e745b1f940e5544ecdd13d28c`
- e2/baseline.json  `6083e909cf40cb854b5eb614aed82d1b46daf3cfd5f6370169f3f24044963526`
- e2/integration.accept.test.ts  `32e6238fd01155ab9bf240523dbb85cf469a176bebcc4fa6ab64d2d04fb2ff0e`
- e2/manifest.json  `137b102c200e7629e8196c50fd01035d09c0b0054f1f6ad60cfc5235934be2a7`
- e2/stats.accept.test.ts  `c732ea99d3e205c307528b9cf0d5bc057ab6f2ea802197743c955d2465ecc8e6`
- e2/summary.accept.test.ts  `0d4aec85ed57ae088c6deea77058f487a3dc3f90b063b7605df456ccbabc9aa7`
- e2/table.accept.test.ts  `f44cbb96669ed59ae56a0dac081208f6dee236b5b82914333fdbaa351bd85a76`
- e3/baseline.json  `0523fc787149b1297529f2b855d9f932ff26d822537e763ffa49fa2a2a996760`
- e3/bundle.accept.test.ts  `03a2b75b4b1a11626ac4201bfdd9daf58c900b48aea079ad7876365184628d8e`
- e3/manifest.json  `1fe9f27b4acab7db512f0b34694079995e21d4ba4c4cd7a74971a7f7a62b0dc1`
- e3/toolSchemas.test.ts  `0a1f3b247de3f31f7090803fec365fbb6b902d942dd4e40578f9e22dc4ca6bb1`
- e3/tools.accept.test.ts  `b7afb8163b49e8fc41a91da52aa3d1165267355ef29e7dccf8d6d9aec2d1e4b0`
- e3/workerGuard.test.ts  `3fd568a19b136248310c08572d2974f911f21dbbe22e5443c75ee81a50ee6140`

## Done-check wording (identical in every task)
> `yarn typecheck` must pass, and `yarn test` must pass for every suite except `test/unit/terminal/ProcessTracker.test.ts`, which fails in this environment before any change.

## Changes against design rev 5 (all made before the first scored run, each from a measurement or a build constraint)

1. **OpenCode compaction buffers.** Design: `85%` (E1, E3) and `90%` (E2), "about 100 to 150k". Measured: in this OpenCode build `compaction.buffer: "P%"` triggers at about `(1 - P) x 420k` tokens of context, not of 1M. `90%` compacted at 43 to 44.6k in three sessions of the E2 pilot smoke run; the T orchestrator's standing prompt alone is 42.8k, so it compacted 29 times in 15 minutes. A direct run at `75%` compacted after 92.7k and 82k (calibration `preflight/compact-opencode2.mjs`). Frozen values: `65%` for E1 and E3 (about 150k, against Claude `--autocompact 150000`), `75%` for E2 (about 100k, against Claude `--autocompact 100000`). Claude itself compacted at 86 to 116k with the 100k cap (preflight).
2. **E2 digest location.** `src/agents/digest.ts` with a line in `src/agents/index.ts`, not `src/projects/digest.ts`: the pin's layers test only lets a folder import another through its `index.ts`, and `src/projects` may not import `src/events`, `src/tasks` and `src/worktrees` that way.
3. **E2 and E3 hidden-case counts.** E2 has 64 hidden cases (table 18, stats 12, summary 10, aging 13, the digest and integration 11; the design said about 25 for each module); E3 has 50. Kept small on the user's "not too sophisticated".
4. **E2 gate.** A step that touches the files of two modules gives no module a step of its own, so each of them counts as a defect (all five in one step: five defects). A red module step is typecheck, the full suite minus `ProcessTracker`, or that module's hidden file failing at that commit.
5. **Grader retry of load timeouts.** The pin's own suites have 5 s jest timeouts; under machine load one failed once in the gate. A failed baseline or gate suite file is run once more alone (never the hidden files); only its second result counts, and the retried files are recorded in the verdict.
6. **Claude arms** get loopback like the other arms (B1); found in the E1 smoke run.
7. **5b is a session-level stop.** The T fault is `paseo agent archive --force <id>` against the pilot's own Paseo (the live daemon is never named); it interrupts the coder's running turn and archives the agent. It is not a process kill. P gets a process kill (SIGKILL to the root `claude` process and its children, by explicit pid); the rule, the trigger and the 20-line threshold are the same for both arms.

## Live system at freeze (C7)
- pid 4782, started Fri Dec 18 11:06:09 2026, uptime 03-13:56:36, Paseo Daemon
- pid 71189, started Mon Dec 21 15:39:14 2026, uptime 09:23:31, /Users/<user>/.opencode/bin/openco
