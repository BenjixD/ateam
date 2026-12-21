# snapshot.json

The plugin writes `snapshot.json` into the team's folder (`~/.agent-teams/teams/<team id>/`), beside `STATE.md`, every time it regenerates `STATE.md` (a moment after something in the team changed; never polled). It is for a reader that is not an agent: the orchestrator's sidebar. The sidebar reads this one file and does not parse `STATE.md` or `team.json`.

- **Derived.** Nothing reads it back; delete it and it is written again at the next change. It is written atomically (a temporary file, then a rename), so a reader never sees half a file, and only when what it says changed: `generatedAt` alone does not make a rewrite.
- **Versioned.** `schema` is `1`. A change that removes or re-types a field, or one that makes a reader of the old schema misread it, bumps it. Adding a field does not (a strict reader's schema is the one in this repo); neither does narrowing a list to what it should hold. Schema 1 got `teamRecords`, and `needsYou.decisions` and `needsYou.followUps` narrowed to what waits on the user: a reader of the first version shows less, and what it shows is right. A reader that finds another `schema` shows "unsupported team data" and reads nothing else (`readSnapshotFile` in `server/team/snapshotFile.ts` does that).
- **Read it for the right team.** A reader follows one team: it takes the file in that team's folder and refuses one whose `team.id` is not that team's. A file without `teamRecords` was written before the split: the sidebar takes only its permissions and questions as waiting on the user, since its `needsYou.decisions` and `needsYou.followUps` are all the open ones.
- **Goals.** Every goal of the project record, active and done, in record order; a reader lists the active ones and shows the done ones apart. The questions of a done goal and its budget cap are not read. There is **no recorded verdict** on a criterion: grades are in reviewers' reports, not in anything the plugin keeps. `criteria[].status` is only the mark the orchestrator wrote at the end of the criterion's own text: show it as the spec's word, not as a grade. A file written before `title`, `status`, `criteria`, `spec` and `questions` were added lacks them: a reader treats a goal without `status` as active, without `criteria` or `questions` as having none, and without `spec` as having no spec.
- **Absent, never null.** A field that is unknown or has nothing to say is left out. Times are ISO 8601 UTC.
- **Types and checks.** The types are `server/team/snapshotFile.ts` (no imports: a package that runs elsewhere may copy or bundle it). `server/team/snapshotSchema.ts` is the same schema as a strict `zod` object. `test/team/snapshotFile.test.ts` fails when the writer's output, the types, the schema and the field table below disagree.
- **Only the team's own records.** `trackedPRs` holds only URLs found in the team's records, never a search of the repository; see below.

## Example

```json
{
  "schema": 1,
  "generatedAt": "2026-12-17T10:00:00.000Z",
  "team": { "id": "b042ae78-244e-5f2d-9508-a23e8c39a6b1", "name": "Self-improvement team", "orchestratorSessionId": "ses_123" },
  "members": [
    {
      "label": "coder-1",
      "role": "Implements one work package",
      "state": "active",
      "agent": "running",
      "task": { "id": "T-178", "state": "working", "title": "G6: snapshot.json" },
      "openTasks": 1,
      "lastActiveAt": "2026-12-17T09:58:00.000Z",
      "paneSessionId": "w0t1p0:ABCD",
      "worktree": "/wt/coder-1",
      "branch": "coder-1/snapshot",
      "pr": "https://github.com/o/r/pull/50"
    }
  ],
  "trackedPRs": [{ "url": "https://github.com/o/r/pull/50", "repo": "o/r", "number": 50, "member": "coder-1", "source": "artifact", "taskId": "T-178" }],
  "needsYou": {
    "permissions": [{ "member": "coder-2", "text": "coder-2: bash: git push --force" }],
    "decisions": [{ "id": "D3", "text": "Merge #50 before #51?", "at": "2026-12-17T09:10:00.000Z" }],
    "questions": [{ "goal": "G1", "id": "Q1", "text": "Can a failed run lose work?", "proposed": "No", "cost": "high", "needAt": "T-12", "status": "asked" }],
    "followUps": [{ "id": "F4", "text": "Tell me when the sidebar looks right", "for": "user", "at": "2026-12-17T09:40:00.000Z" }]
  },
  "teamRecords": {
    "decisions": [{ "id": "D1", "text": "Which model for the reviewer?", "at": "2026-12-17T09:00:00.000Z" }],
    "followUps": [{ "id": "F2", "text": "Rebase #46", "for": "coder-2", "at": "2026-12-17T09:30:00.000Z" }]
  },
  "goals": [
    {
      "id": "G1",
      "text": "Ship the sidebar. Budget: $40",
      "title": "Ship the sidebar.",
      "status": "active",
      "specVersion": 2,
      "specState": "approved",
      "criteria": [
        { "id": "C1", "kind": "signal", "by": "approved", "text": "the snapshot lists the goals with a status; met", "how": "the drift test", "status": "met" },
        { "id": "C2", "kind": "human", "by": "user", "text": "a Goals section lists them", "quote": "a list of goals" }
      ],
      "spec": {
        "directive": "\"a list of goals as well in the sidebar\"",
        "why": "see the team without asking -> know what it aims at",
        "outcome": "a Goals section",
        "signal": "open the sidebar",
        "not": "no goal editing; no PROJECT.md parsing",
        "assumed": "a goal stays on record when done",
        "horizon": "ongoing",
        "review": "PRs",
        "alternatives": "(a) a dropdown; (b) a tab"
      },
      "ascertained": {
        "version": 3,
        "text": "A list of goals in the sidebar, each opening to its whole spec",
        "implied": ["the dialog is read-only"],
        "revisions": [
          { "version": 1, "at": "2026-12-17T08:00:00.000Z", "kind": "climb", "note": "first draft" },
          { "version": 2, "at": "2026-12-17T09:00:00.000Z", "kind": "answer", "ref": "Q1", "note": "about ten goals, so a list" },
          { "version": 3, "at": "2026-12-17T09:30:00.000Z", "kind": "user", "quote": "each one opens to its spec", "note": "the click opens the whole spec" }
        ]
      },
      "ascertainedPending": { "text": "A read-only list of goals in the sidebar", "implied": ["no editing"], "kind": "user", "ref": "Q1", "quote": "just a view", "at": "2026-12-17T09:45:00.000Z" },
      "questions": [{ "id": "Q1", "key": "scale", "text": "How many goals?", "proposed": "about ten", "status": "answered", "answer": "about ten" }]
    },
    { "id": "G2", "text": "Clean up the panes", "title": "Clean up the panes", "status": "done", "doneAt": "2026-12-16T10:00:00.000Z", "criteria": [], "questions": [] }
  ],
  "mergeOrder": ["#50", "#51"],
  "cost": {
    "members": [{ "label": "coder-1", "turns": 12, "activeMs": 600000, "toolCalls": 80, "tokens": { "input": 5000, "output": 80000, "reasoning": 0, "cacheRead": 1100000, "cacheWrite": 40000 }, "usd": 3.2, "partial": true }],
    "orchestrator": { "label": "orchestrator", "turns": 30, "activeMs": 1200000, "toolCalls": 200, "tokens": { "input": 9000, "output": 120000, "reasoning": 0, "cacheRead": 2000000, "cacheWrite": 60000 }, "usd": 1.1, "partial": true },
    "totalUsd": 4.3,
    "budget": { "usd": 40, "goal": "G1" },
    "today": { "day": "2026-12-17", "usd": 1.25, "budgetUsd": 20, "counts": "all", "lowerBound": true }
  }
}
```

## Fields

| Path | Type | Meaning |
|---|---|---|
| `schema` | `1` | The version of this file's schema. |
| `generatedAt` | time | When the plugin gathered the state. |
| `team` | object | Which team, and which session is its orchestrator. |
| `team.id` | string | The team's id. |
| `team.name` | string | The team's name. |
| `team.orchestratorSessionId` | string, optional | The opencode session id of the orchestrator (the user's own session); absent for a team from before sessions were adopted. |
| `members` | array | Every member of the team: on the roster, retired or planned on the charter. Not the orchestrator. |
| `members[].label` | string | The member's label. |
| `members[].role` | string, optional | Its role, one line. |
| `members[].state` | `active` \| `retired` \| `planned` | `active`: on the roster. `retired` or `planned`: on the charter only. |
| `members[].agent` | status, optional | Its agent's status in Paseo (`running`, `idle`, `closed`, `error`, `initializing`, `archived`, `unknown`); only for an active member. |
| `members[].task` | object, optional | The task it is on: the one it is working, else the oldest waiting, else its last finished one. |
| `members[].task.id` | string | The task id. |
| `members[].task.state` | string | The task's state (`submitted`, `working`, `input-required`, `completed`, `failed`, ...). |
| `members[].task.title` | string, optional | The first line of the task, up to 80 characters. |
| `members[].openTasks` | integer | How many tasks it has that are not finished. |
| `members[].lastActiveAt` | time, optional | The last time it did anything: a turn, or an update of a task. This is the clock to age "idle 14m" from. |
| `members[].paneSessionId` | string, optional | The iTerm session showing it (opencode members on this machine; never for a member on another host, whose pane is a snapshot: a click on it asks the plugin for a fresh one). |
| `members[].worktree` | string, optional | Its worktree's path. |
| `members[].branch` | string, optional | Its worktree's branch. |
| `members[].pr` | string, optional | The PR the orchestrator recorded for it, else the newest PR URL in its tasks. |
| `trackedPRs` | array | The PRs the team's own records hold, each once, that are open: a merged or closed PR, and one whose state `gh` could not tell (cached, one `gh api graphql` call per repository, never per read), is left out, and so is the member's `pr` in `members[]` and in team_state. A PR the orchestrator cleared with `pr: null` stays out until a task of that member names one afterwards. Never other PRs of the repository. |
| `trackedPRs[].url` | string | The PR's URL. |
| `trackedPRs[].repo` | string | `owner/name` on the URL's host. |
| `trackedPRs[].number` | integer | The PR's number. |
| `trackedPRs[].member` | string | The member it belongs to: the one the orchestrator recorded it for, else the one whose task artifact carries it, else the one whose task text names it first. |
| `trackedPRs[].source` | `recorded` \| `artifact` \| `message` | Which of those it was found in. |
| `trackedPRs[].taskId` | string, optional | The task that carries it (not for `recorded`). |
| `needsYou` | object | Only what waits on the user's answer or action. Nothing in it is the team's own business: those records are in `teamRecords`. |
| `needsYou.permissions` | array | Permission requests a member waits on, that the orchestrator has not yet been told about: the notice is kept until the orchestrator reads it, then it is gone from here. |
| `needsYou.permissions[].member` | string, optional | The member that waits. |
| `needsYou.permissions[].text` | string | What it asked for, one line. |
| `needsYou.decisions` | array | The open decisions the orchestrator marked as waiting on the user (`decisions.add` with `needsUser: true` in `team_state`). |
| `needsYou.decisions[].id` | string | `D<n>`. |
| `needsYou.decisions[].text` | string | The decision. |
| `needsYou.decisions[].at` | string | When it was recorded. |
| `needsYou.questions` | array | Questions of the goals' queues that wait for the user: queued or asked, not answered, assumed or dropped. |
| `needsYou.questions[].goal` | string | The goal it belongs to (`G<n>`). |
| `needsYou.questions[].id` | string | `Q<n>` within the goal. |
| `needsYou.questions[].text` | string | The question. |
| `needsYou.questions[].proposed` | string | The answer the orchestrator proposes. |
| `needsYou.questions[].cost` | `high` \| `med` \| `low` | What a wrong answer costs. |
| `needsYou.questions[].needAt` | string, optional | The task or step that depends on the answer. |
| `needsYou.questions[].status` | `open` \| `asked` | `open`: queued. `asked`: put to the user, no answer yet. |
| `needsYou.followUps` | array | The open follow-ups the orchestrator marked `for: "user"` in `team_state`. |
| `needsYou.followUps[].id` | string | `F<n>`. |
| `needsYou.followUps[].text` | string | The follow-up. |
| `needsYou.followUps[].for` | string, optional | Always `user` here. |
| `needsYou.followUps[].at` | string | When it was recorded. |
| `teamRecords` | object | The team's own open records: standing rules, choices made, follow-ups for members. They do not wait on the user; the sidebar shows them apart and collapsed. |
| `teamRecords.decisions` | array | The open decisions not marked `needsUser`. |
| `teamRecords.decisions[].id` | string | `D<n>`. |
| `teamRecords.decisions[].text` | string | The decision. |
| `teamRecords.decisions[].at` | string | When it was recorded. |
| `teamRecords.followUps` | array | The open follow-ups not marked `for: "user"`: those for a member, and those for no one. |
| `teamRecords.followUps[].id` | string | `F<n>`. |
| `teamRecords.followUps[].text` | string | The follow-up. |
| `teamRecords.followUps[].for` | string, optional | The member it is for. |
| `teamRecords.followUps[].at` | string | When it was recorded. |
| `goals` | array | The project's goals. |
| `goals[].id` | string | `G<n>`. |
| `goals[].text` | string | The goal, whole. |
| `goals[].title` | string | A short title made from the text: without a leading `G<n>:`, up to its first sentence, at most 80 characters. |
| `goals[].status` | `active` \| `done` | `done` once the orchestrator marked it so (`project_update` `change` with `status: "done"`); a done goal stays on record and can be reopened. |
| `goals[].doneAt` | string, optional | When it was marked done (ISO UTC). |
| `goals[].specVersion` | number, optional | The version of its current spec; absent when it has none. |
| `goals[].specState` | `proposed` \| `approved`, optional | As the spec's header says (`Spec G1 v2 (approved)`); absent when it has no spec or the header says neither. |
| `goals[].criteria` | array | The spec's criteria in order; empty when it has no spec. Read from the spec text, so a spec written in another shape may give fewer. |
| `goals[].criteria[].id` | string | `C<n>`. |
| `goals[].criteria[].kind` | `signal` \| `grader` \| `human`, optional | How it is checked, when the spec says. |
| `goals[].criteria[].by` | `user` \| `approved` \| `draft` | Whose it is: the user's own words, approved by a yes, or a draft note. |
| `goals[].criteria[].text` | string | Its whole sentence, as the spec says it. A row shortens it; the goal's dialog shows it whole. |
| `goals[].criteria[].how` | string, optional | The test to run or what to look at (the spec's `how:`). |
| `goals[].criteria[].quote` | string, optional | The user's own words that make it a `user` criterion. |
| `goals[].criteria[].status` | `met` \| `unmet` \| `partial`, optional | The spec's own mark on the criterion, when the last `;` clause of its text starts with `met`, `unmet`, `not met` or `partial` (`...; met.`). The text is left whole, mark included. Not a grade the plugin records; absent when the spec has no mark. |
| `goals[].spec` | object, optional | The sections of the goal's spec, for the goal's dialog; absent when it has no spec. Every part is optional: a spec may leave one out. |
| `goals[].spec.directive` | string, optional | The user's words, whole (every message of it, quotes and all). Not cut: the spec itself is at most 4,000 characters, so the directive is bounded. |
| `goals[].spec.why` | string, optional | The reasoning chain as written (`a -> b -> c`). |
| `goals[].spec.outcome` | string, optional | The outcome. |
| `goals[].spec.signal` | string, optional | What a human reads at a glance. |
| `goals[].spec.not` | string, optional | What the goal does not cover, as written. |
| `goals[].spec.assumed` | string, optional | What is assumed. |
| `goals[].spec.horizon` | string, optional | `one-off` or `ongoing`, as written. |
| `goals[].spec.review` | string, optional | How the work is reviewed. |
| `goals[].spec.alternatives` | string, optional | The other ways that would also reach the outcome, as written. |
| `goals[].ascertained` | object, optional | What the team has learned the user means, beside `spec.directive` (the user's words, which a revision never changes); absent until the goal has one. |
| `goals[].ascertained.version` | number | Its version, one more on every revision. |
| `goals[].ascertained.text` | string | The current ascertained directive. |
| `goals[].ascertained.implied` | array of string, optional | The concepts the user's words imply; absent when none. |
| `goals[].ascertained.revisions` | array | The versions kept (the last 20), oldest first. |
| `goals[].ascertained.revisions[].version` | number | The version it made. |
| `goals[].ascertained.revisions[].at` | string | When (ISO UTC). |
| `goals[].ascertained.revisions[].kind` | string | The source: `climb` (the first draft), `answer`, `research`, `finding`, `criterion` or `user`. |
| `goals[].ascertained.revisions[].ref` | string, optional | The question (`Q2`), criterion (`C3`), member, task or report it came from. |
| `goals[].ascertained.revisions[].quote` | string, optional | `user`: their own words. |
| `goals[].ascertained.revisions[].note` | string | What changed, in a few words. |
| `goals[].ascertainedPending` | object, optional | A revision of the ascertained directive that waits for the user's yes (the team is not on approve-all); it is not in force. Absent when none waits. |
| `goals[].ascertainedPending.text` | string | The proposed ascertained directive. |
| `goals[].ascertainedPending.implied` | array of string, optional | The concepts it lists; absent when none. |
| `goals[].ascertainedPending.kind` | string | The source: `climb`, `answer`, `research`, `finding`, `criterion` or `user`. |
| `goals[].ascertainedPending.ref` | string, optional | The question, criterion, member, task or report it came from. |
| `goals[].ascertainedPending.quote` | string, optional | `user`: their own words. |
| `goals[].ascertainedPending.at` | string | When it was proposed (ISO UTC). |
| `goals[].questions` | array | The goal's whole question queue in order, whatever each one's status; empty when it has none. |
| `goals[].questions[].id` | string | `Q<n>` within the goal. |
| `goals[].questions[].key` | string | The question's key (`scale`, `other`, ...). |
| `goals[].questions[].text` | string | The question. |
| `goals[].questions[].proposed` | string | The answer the orchestrator assumes. |
| `goals[].questions[].status` | `open` \| `asked` \| `answered` \| `assumed` \| `dropped` | Where it is: queued, put to the user, or closed. |
| `goals[].questions[].answer` | string, optional | The answer, once `answered` (not when it was forgotten). |
| `mergeOrder` | array of string | The merge order the orchestrator recorded. |
| `cost` | object | What the team has used, and the cap. |
| `cost.members` | array | What each member has used, from the metrics, for the members that have a measured turn. |
| `cost.members[].label` | string | The member. |
| `cost.members[].turns` | number | Turns taken part in. |
| `cost.members[].activeMs` | number | Milliseconds in turns (those with a known time). |
| `cost.members[].toolCalls` | number | Tool calls (those with a known count). |
| `cost.members[].tokens` | object, optional | The tokens of the turns that have a reading, the turns not recorded included. |
| `cost.members[].tokens.input` | integer | Input tokens. |
| `cost.members[].tokens.output` | integer | Output tokens. |
| `cost.members[].tokens.reasoning` | integer | Reasoning tokens. |
| `cost.members[].tokens.cacheRead` | integer | Cache reads. |
| `cost.members[].tokens.cacheWrite` | integer | Cache writes. |
| `cost.members[].usd` | number, optional | The dollars as opencode priced the calls; absent when nothing was priced. Measured, not estimated. |
| `cost.members[].partial` | `true`, optional | Some turns could not be measured: the figures are a lower bound. |
| `cost.orchestrator` | object, optional | The same figures for the orchestrator; fields as in `cost.members[]`. |
| `cost.orchestrator.label` | string | `orchestrator`. |
| `cost.orchestrator.turns` | number | As in `cost.members[]`. |
| `cost.orchestrator.activeMs` | number | As in `cost.members[]`. |
| `cost.orchestrator.toolCalls` | number | As in `cost.members[]`. |
| `cost.orchestrator.tokens` | object, optional | As in `cost.members[]`. |
| `cost.orchestrator.tokens.input` | integer | As in `cost.members[]`. |
| `cost.orchestrator.tokens.output` | integer | As in `cost.members[]`. |
| `cost.orchestrator.tokens.reasoning` | integer | As in `cost.members[]`. |
| `cost.orchestrator.tokens.cacheRead` | integer | As in `cost.members[]`. |
| `cost.orchestrator.tokens.cacheWrite` | integer | As in `cost.members[]`. |
| `cost.orchestrator.usd` | number, optional | As in `cost.members[]`. |
| `cost.orchestrator.partial` | `true`, optional | As in `cost.members[]`. |
| `cost.totalUsd` | number, optional | The measured dollars of the members and the orchestrator, summed; absent when none was priced. |
| `cost.budget` | object, optional | The cap a goal records. |
| `cost.budget.usd` | number | The cap in dollars. |
| `cost.budget.goal` | string | The goal that records it. |
| `cost.today` | object, optional | Only an always-on team: what it spent today against its daily budget (the sidebar shows this, not the lifetime total). |
| `cost.today.day` | string | The local day, `YYYY-MM-DD`. |
| `cost.today.usd` | number | The dollars the daily budget counts for that day since the team went always-on: the figure `agent-teams aoo status` prints and the budget gate compares (`counts` says which turns). |
| `cost.today.budgetUsd` | number | The team's daily budget in dollars. |
| `cost.today.counts` | `"all"` or `"autonomous"` | Which turns the budget counts: every turn, or only the ones nobody asked for. |
| `cost.today.lowerBound` | `true`, optional | Some turns of the day have no price, so `usd` is at least that. |

## Where each part comes from

- **Members.** The roster and the charter, the task store (the current task, its open count), Paseo (the agent status), the pane the user opened by clicking the member.
- **trackedPRs.** For each member, the PR the orchestrator recorded (`team_state`, `member.pr`), the PR URLs in the artifacts of its tasks, and those in the text of its tasks. A URL several members name is listed once, under the member with the strongest claim: a reviewer whose task text names the coder's PR does not get it. Nothing else is consulted: no `gh`, no repository listing, no follow-up or decision text.
- **needsYou.** The notices waiting for the orchestrator (`[permission]` ones), the decisions and follow-ups of `state.json` that the orchestrator marked for the user, the queued and asked questions of each goal in `team.json`. Nothing is listed because it is open: a decision or follow-up waits on the user only when the orchestrator says so (`decisions.add: [{ text, needsUser: true }]`, `followUps.add: [{ text, for: "user" }]`).
- **teamRecords.** The other open decisions and follow-ups of `state.json`.
- **cost.** `metrics.jsonl`, folded as `team_state` shows it. No estimate is made: a member without a measured turn is absent.
- **cost.budget.** A goal records a cap by saying it in its text or spec, in a line such as `Budget: $40` (or `spend cap`, `cost cap`). The first goal that does is the one; no goal, no `budget`.
- **cost.today.** An always-on team only (`team.alwaysOn`): `spendOf(metrics.jsonl, { day: today, since: alwaysOn.since })` and `countedUsd`, the same calls as `aoo status` and the budget gate, so the three cannot disagree. It is rewritten with the snapshot (every turn); `totalUsd` stays the lifetime figure. The sidebar compares `cost.today.day` with its own local day and shows $0.00 for an older one (the snapshot is written when something happens, so one left on disk past midnight still holds yesterday's figure); with no `totalUsd` it shows no lifetime line.
- **Known limit.** `needsYou.permissions` lists the `[permission]` notices the orchestrator has not read yet and, read from Paseo when the snapshot is written, every member request that still waits (so it stays listed after the notice was read, and drops off once answered anywhere). The snapshot is rewritten on the plugin's own events, so a request answered in Paseo disappears on the next one.
