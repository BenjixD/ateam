# Glossary

The words A-team uses, one meaning each. Docs, prompts, tool descriptions and code comments use these words this way. Agreed 2026-12-17.

The **Today** column gives the names the code uses, and the older words that stored data, old templates or old notes may still carry; read those with the meaning given here. The renames are listed at the end.

## People and agents

| Term | Meaning | Today | Not |
| --- | --- | --- | --- |
| **User** | The person who runs the team: approves it, answers permission prompts, steers members. | | |
| **Orchestrator** | The agent that manages the team. It proposes the team, launches members, sends tasks and reports to the user. There is one per team. | | Not a member of the charter. |
| **Adopted orchestrator** | The user's own opencode session, made into the orchestrator by `team adopt`. It gets no pane, because the user is already in it. | | |
| **Spawned orchestrator** | A new orchestrator agent made by `team start --spawn`, for unattended and eval runs and for Claude or Codex orchestrators. | | |
| **Member** | A seat in the charter, such as `coder-1`. Its state is `planned`, `active` or `retired`. A member stays the same member over the life of the team, even when the agent running it changes. | | |
| **Worker** | Any member other than the orchestrator. Used only in that sense. | The fallback kind title "Worker". Formerly also "a fresh worker" in `amend_team` (a new agent). | Not a new agent. |
| **Agent** | A Paseo agent: one running instance of a provider. An agent runs a member, or is the orchestrator. One member can be run by several agents over time (after replace or resume). | | Not the provider, and not an opencode agent profile. |
| **Agent ref** | The pair `{ serverId, agentId }` that identifies an agent. Always the pair, never the agent id alone. | `fromRef`, `toRef`, "the pair" | |
| **Provider** | What runs an agent: `claude`, `opencode` or `codex`. The charter field `provider:` (its old name `agent:` is still read). | | |
| **Team provider** | The provider profiles the plugin adds (`opencode-team`, `claude-team`, `codex-team`): the built-in provider with Paseo's own orchestration tools taken away. Every agent of a team runs on one. | | |
| **Agent profile** | An opencode agent file that selects behaviour, such as `orchestrator.md` (installed by `ateam agent install`). | "the `orchestrator` agent" | Not an agent. |

## Identifying a member

| Term | Meaning | Today | Not |
| --- | --- | --- | --- |
| **Label** | A member's stable handle: `coder-1`, `reviewer`. Unique in the team. Used in tasks, links, branches and pane titles. | `CharterMember.label`, `label:` in a template (formerly `id`, still read) | Not called an id. |
| **Display name** | The name shown for an agent: `<Label>: <what it is doing, at most 6 words>`, or `Orchestrator: <team> · <current task>`. Set at launch, on resume and on every `task_send`. Cosmetic. | name, title | |
| **Role** | The member's free-text sentence from the template: "Reviews coders' PRs against the task and the rules". | `role:` | Not the kind. |
| **Kind** | The member's category, one of `developer`, `research`, `reviewer`, `communicator`, `watcher` (`orchestrator` is the orchestrator's kind and is refused for a member). Given in the template, or guessed from the label and role. Sets the retire default and who may post outside the team. | `kind:`, `RoleKind` | Not the role. |
| **Communicator** | A member whose kind is `communicator`: the only member that may post outside the team. A label like `communicator` is not enough. | | |
| **Policy class** | The group the permission policy puts an agent in: orchestrator, communicator, or other member. | `PolicyClass` (formerly "Roles") | Not a role. |

## The team

| Term | Meaning | Today | Not |
| --- | --- | --- | --- |
| **Team** | The unit: an orchestrator, a charter, its members and its tasks. Identified by a UUID, the **team id**. | `metadata.team.id`, `teamId` (formerly "project": `metadata.team.project` and `projectId`, still read) | Not the project. |
| **Team name** | A team's human-readable name. | `--name <name>` (`--project` still works), `{{teamName}}` | |
| **State folder** | `~/.agent-teams/teams/<team id>/`: the team's durable record (`team.json`, `TEAM.md`, `HISTORY.md`, `tasks/`, `events.jsonl`, `reports/`). Teams from before adoption are still read from `~/.local/state/agent-teams/teams/<team>/`. | "the team folder" | |
| **Team state** | What the state folder holds about the team: the charter, the roster, the orchestrator's record and the wait cursor. Read and recorded with the `team_state` tool. | | |
| **Roster** | Which agent runs which member right now. | | Not the charter. |

## The project

| Term | Meaning | Today | Not |
| --- | --- | --- | --- |
| **Project** | The full context behind the work to be done, and the core history of what has been done. It has goals and outcomes, and both can change over time. One project per team, keyed by the team id. The user and the orchestrator may change its goals and outcomes. | Kept in `team.json` (`project`) and rendered as `PROJECT.md` in the state folder, beside `TEAM.md`. The orchestrator records and changes it with `project_update`, from the user's request (`--task`, `--task-file`, the conversation). | Not the team, and not a repository. |
| **Project folder** | `~/.agent-teams/projects/<team id>`: the project's folder, one per team. The adopted orchestrator works here. | "the team folder", "the team's directory" | Not the state folder. |
| **Goal** | Something the project is aiming for, written down as a spec: a directive, why it matters, an outcome, a signal, and at most seven criteria. A project has a set of them, numbered `G1`, `G2`…; the user or the orchestrator may change them (see Amend). Details in `docs/goals.md`. | "the task" (`--task-file`); a `Spec G<n>` section of `PROJECT.md` | Not a task. |
| **Spec** | A goal's written form, with a version: `Spec G<n> v<k> (proposed)`. Carries the directive quoted from the user, the outcome, the signal, the criteria, what is not wanted (non-goals), the horizon, how it will be reviewed, alternatives and open questions with proposed answers. | The text of a goal in `PROJECT.md` (the format is in `docs/goals.md`) | Not a plan, and not a task brief. |
| **Criterion** | One checkable line of a spec: `C<n> [signal\|grader\|human; <by>] text; how: …`. Its check is how it is verified; its `by` says whose it is. Seven at most. | | Not a task's acceptance text. |
| **`by`** | Whose a criterion is: `user` (the user's own words, quoted verbatim), `approved` (a draft the user accepted with a yes) or `draft` (the orchestrator's guess). Only a `user` criterion, or an `approved` **signal** criterion whose check a reviewer ran and saw fail, can block a review. A `draft` (a draft signal too) and an approved grader or human criterion are notes: graded and reported, never a reason for a fix round. | | Not the author of the text: a drafted criterion the user accepts becomes `approved`. |
| **Grade** | A reviewer's verdict on each criterion of a spec for a change: `met`, `unmet`, `unknown` or `not checkable`, with evidence (a `signal` criterion shows the check failing on the base and passing on the change). One table in the review report, and a coverage line the orchestrator passes on. At 3 unmet in a row on a criterion that can block, or 5 graded rounds on one PR, fix rounds stop and the user is asked once. | The Criteria table in `reports/T-n-<reviewer>.md` | Not an approval of the change. |
| **Fast lane** | The review level of a PR: how many reviewers of the pair it needs, `none` (docs only), `one` or `both`, set from its diff by `ateam review-level` and the team's `review-level.json`. | `review-level`, "review level" in the rules and the command | Not a skipped review: `both` is the default whenever the command cannot decide. |
| **Climb** | The orchestrator's step before the spec: from the user's words, ask "so that...?" two or three times (directive, why, why) and stop at the first level that has an observable signal the user could judge at a glance. When the first outcome or signal turns out wrong, that is a climb miss (`climb miss: signal`). | | Not a retry of a task, and not the grading loop. |
| **Amend** | Change a spec after the user corrects what success means or what to avoid: the version goes up (vN to vN+1), the section is rewritten where the correction touches it, a criterion becomes `user` only if its text is the user's quote (the orchestrator's wording and test stay draft), the diff goes to the open tasks of the goal and to the user in one line. A correction that only fixes the output is a task, not an amend. | `Spec G<n> v2` replaces `v1` in `PROJECT.md` | Not a charter amendment (that changes the team, not the goal). |
| **Outcome** | A result the project expects to achieve: what it would look like if the goals were met. A project has a set of them; the user or the orchestrator may change them as the work shows more. | | Not a task's result. |
| **Project history** | The core record of what has been done for the project: the parts later work needs to know, not every event. | `HISTORY.md` in the state folder; `PROJECT.md`'s changes list what changed in the goals and outcomes | Not the task log (`events.jsonl`). |

## The charter and its lifecycle

**Template → Draft → Proposal → Team approval → Charter → Amendment.**

| Term | Meaning | Today | Not |
| --- | --- | --- | --- |
| **Template** | A team recipe: settings, team rules and members. Owned by the user and never edited by the orchestrator. Built-ins are in `packages/plugin/templates/`; the user's own in `~/.config/agent-teams/templates/` override them. | | |
| **Draft** | The orchestrator's copy of a template, adapted to the project. | | |
| **Proposal** | The draft shown to the user, with what it changed from the template. | | |
| **Team approval** | The user's yes to a proposal, or the user's own explicit request for the team. Recorded by `approve_team`. | "approval", "approve" | Not a permission prompt. |
| **Charter** | The approved team: the team settings and the members, with each member's state. Rendered as `TEAM.md`. | | Not the roster. |
| **Amendment** | A change to an approved charter with `amend_team`: **add**, **remove** or **change** a member, or **replace** one. Needs the user's own message: a request, or a yes to an offer (no second yes, G13), except a plugin-verified recovery. | | |
| **Team rules** | The template's text before its first member. | `rules` | |
| **Member context** | The template's text for one member. | `context` | |
| **Brief** | A member's first prompt, sent once by `launch_member`: who it is, its worktree and how to finish a task, its member context, the orchestrator's additions, and for the communicator where it may post. A brief must push the project forward in some way: it relates to the project or the team. The plugin checks this loosely, to catch a brief meant for something else (a prompt sent to the wrong session, say), not to judge its quality. The user and the orchestrator may still take the team in another direction: the orchestrator asks the user, and after their yes launches it with `unrelated: true`. Later work arrives as tasks. | `launch_member` compares the orchestrator's added text with the project and the team: it needs one meaningful word in common, and `unrelated: true` needs the user's yes, which the plugin checks. | Not the system prompt, which carries the team rules and the charter on every turn. |

## Links

| Term | Meaning | Today |
| --- | --- | --- |
| **Link** | A pair of members that may send each other tasks. A member may send tasks only to the orchestrator and its links; the orchestrator may send to anyone. Links are the union of `checks` and `talksTo`, both directions. | `linksOf` |
| **Checks** | The members this member reviews or challenges. | `checks:` |
| **Talks to** | Peers this member may message directly. | `talksTo` |

## Tasks and notices

| Term | Meaning | Today | Not |
| --- | --- | --- | --- |
| **Task** | An A2A task between two agents of the team, with an id `T-n`, a state, messages and artifacts. Stored in `tasks/T-n.json`. | | Not a goal. |
| **Task state** | The A2A states: `submitted`, `working`, `input-required`, `auth-required`, `completed`, `failed`, `rejected`, `canceled`. A task is **open** until it is completed, failed, rejected or canceled. | | |
| **Artifact** | A file or result attached to a task, such as `reports/T-3-reviewer.md`. | | |
| **Task update** | A change to a task: a new state or message. Written to `events.jsonl` and returned by `task_wait`. | `UpdateBox` (formerly "news", "mail", "unread") | |
| **Wait cursor** | Where an agent is in `events.jsonl`, passed between `task_wait` calls. The orchestrator's is kept in the team state. | `cursor` | |
| **Agent Card** | A member's A2A description, built from its charter member and roster entry (`agent_card`). | | |
| **Notice** | A prompt the plugin sends an agent: a task update, a permission prompt waiting for the user, a member the user is steering, a retire. For an adopted orchestrator, held until the user's next message or its next `task_wait`. | "notes" (in `task_wait`'s result) | |
| **Steering** | The user typing directly into a worker's pane. The orchestrator is told "The user is steering <label>". | | |

## Permissions

| Term | Meaning | Today | Not |
| --- | --- | --- | --- |
| **Permission policy** | How the plugin answers the permission requests of a team's agents: allow, deny, or leave to the user. Set by the approval mode and the external-posting settings. | Formerly "approval policy", "approvals" | Not team approval. |
| **Approval mode** | The team setting that decides who must answer action requests (shell, edit, other MCP tools): `autopilot`, `supervised` (default) or `manual`. | `approval` | |
| **Permission prompt** | A request the plugin leaves to the user. The orchestrator is told with a `[permission]` notice, asks the user, and carries their yes or no with `team_permission`. | | |
| **External posting** | Anything that reaches outside the team: a tool of a server in `externalTools`, or a `gh` write. Governed by the Permissions control: manual asks each time, supervised asks once per kind (the user's yes is recorded as a consent and stands), automatic goes ahead; always only where `destinations` allows. Reviewers never merge or post. | `external`, `externalTools`, `externalRead`, `destinations` | |

## Places

| Term | Meaning | Not |
| --- | --- | --- |
| **Host** | A Paseo daemon: this machine's, or another one connected with `paseo host`. Identified by its `serverId`. | Not opencode's server. |
| **Remote member** | A member whose agent runs on another host (`host:` and `cwd:`). | |
| **Session** | A provider's conversation: an opencode, Claude or Codex session. | Not a pane. |
| **Plain session** | A session that is not a team's orchestrator. | |
| **Pane** | The iTerm view of an opencode session, opened through iterm-mcp when the user clicks the member in the sidebar (the plugin opens none on its own; a spawned orchestrator's is opened with `ateam team pane`). A closed or retired member's pane shows its last session read only. Only a view: a member may have none. Stored as `paneSessionId` (iterm-mcp's id). | Not a session. |
| **Worktree** | A member's own git checkout on a branch `feat/<label>`, made as a Paseo workspace. | |
| **Checkout** | The record of where a member's worktree was (`{ path, branch, repo, workspaceId }`), kept after it retires so it can be resumed. | Not the worktree itself. |
| **Workspace** | Only Paseo's object: a directory Paseo tracks, a worktree or not. | |

## Lifecycle words

| Term | Meaning | Today | Not |
| --- | --- | --- | --- |
| **Launch** | Start a planned member as a new agent (`launch_member`). The member becomes `active`. | | |
| **Retire** | A member leaves: its pane closes, its agent is archived, its worktree is removed (the branch is kept) and it becomes `retired`. Happens by the retire policy or with `retire_member`. | | |
| **Retire policy** | Whether a member retires on its own when its work is done: `auto` or `keep`. Defaults by kind: developer and research `auto`, the rest `keep`. A member retires on its own only with no open task and a clean, pushed worktree. | `close` for `auto` | |
| **Archive** | Only the Paseo action on an agent. Retire archives; the user can also archive an agent by hand, which keeps its open tasks. | | Not retire. |
| **Resume** | Bring a retired or archived member back with its conversation and branch (`resume_member`, Paseo's unarchive). | "reload" | |
| **Reset** | Start a member over for unrelated work (`reset_member`): the same member (slot, model, worktree, branch) gets a fresh agent session whose first prompt is the resume note. Not for the same goal or series, an open task or an unpushed worktree. | "resume", "replace" | |
| **Replace** | An amendment that runs a member on a new agent, keeping its worktree and open tasks. | Formerly "a fresh worker" | |
| **Recovery** | What the orchestrator does, without asking, about a member that is stuck: resume, retire then resume, launch a replacement, or amend. | | |
| **Adopt** | Make the user's session the orchestrator (`team adopt`). | | |
| **Attach** | Rebind an adopted orchestrator after a Paseo or opencode restart (`team attach`). | "reopen" | |
| **End** | Finish a team (`team end`, `end_team`): members retire, open tasks are canceled, and an adopted session becomes a plain one again. The state folder and history are kept. | | |

## Renames done

All the renames agreed with this glossary are made. Old names are still read wherever they were stored or typed:

- `[team approval]` → `[permission]`.
- The charter field `agent:` → `provider:` (`agent:`, `amend_team`'s `agent` and a saved team's `agent` are still read).
- "project" for the team → team, team id, team name: agent and workspace metadata `metadata.team.id` (was `project`), task metadata and events `teamId` (was `projectId`), the brief's `{{teamName}}` (`{{projectName}}` is still filled in), the CLI's `--name` (`--project` still works) and `team end [<team>]`. The module `server/projects` is now `server/model`. "Project" now means only the project, and `~/.agent-teams/projects/<team id>` is the project folder.
- "news", "mail", "unread" → task update (`UpdateBox`). `task_wait`'s title and description say task updates too: a running opencode server holds the member tool definitions, so after this change opencode is restarted once (`test/team/toolDefinitions.test.ts`).
- `CharterMember.id` → `label` (a template's or a saved team's `id` is still read).
- `retire: close` → `retire: auto` (`close` is still read).
- Approval modes `approve-all` → `autopilot` ("Autopilot": auto approvals), `orchestrator-only` → `supervised` ("Supervised": auto approvals for members only), `everywhere` → `manual` ("Manual": manual approvals needed): the old names are still read (charter, template, `team approval`) and never written; the one alias map is `server/model/approvalNames.ts` (and the TUI's copy). `project_update`'s tool description says the new name too: a running opencode server binds it, so opencode must restart for the new definition.
- "approval policy", "approvals" → permission policy.
- "a fresh worker", "reload" → replace, resume. Paseo's own agent reload keeps its name.
- "Roles" in the permission rules → policy class (`PolicyClass`).
- The tool's name agent-teams → A-team (G22): the command is `ateam` (`agent-teams` is kept as an alias and writes the same shim), docs, help text and the Paseo plugin's display name say A-team. Not renamed: the plugin id `agent-teams`, Paseo labels and metadata keys, the `[agent-teams]` notice prefix, `~/.agent-teams`, the `AGENT_TEAMS_*` variables, the launchd label, the `dist/agent-teams.mjs` bundle and the local checkout folder. The GitHub repository is `BenjixD/ateam` (the old address redirects).

Each change to a prompt or to the charter format is followed by an eval run (`docs/evals.md`).
