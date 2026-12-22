# agent-teams: design

Copied from [`BenjixD/iterm-mcp` `docs/plans/paseo-migration.md`](https://github.com/BenjixD/iterm-mcp/blob/claude/gracious-feynman-aavuep/docs/plans/paseo-migration.md) at `2a02312` on 2026-12-14. This copy is the one to edit from now on. Paths such as `src/terminal/` refer to iterm-mcp.

Status: built (phases 0 to 7 and the adoption of 6.7; what is left is in [status.md](status.md)). This file keeps the design as written, with the decisions it led to marked as built; remote members added 2026-12-14 (section 6.5); all providers coordinate, iTerm for opencode only, 2026-12-14 (section 1); phase 0 spike results folded in 2026-12-14 (sections 3, 5.3, 6.1 to 6.3); charter spec added 2026-12-14 (section 6.6, D7). Facts about Paseo, opencode and Codex were read from their source on 2026-12-12 (Paseo `3167b62`, opencode `0530f79`, Codex `90404df`); each claim cites the file. Spike results go in [spikes.md](spikes.md).

## 1. Goal

iterm-mcp grew from an iTerm driver into an agent orchestrator: launching agents, reading their screens to tell their state, a task daemon, tokens, charters, approvals, worktrees. Paseo already does the bottom half of that with structured events instead of screen reading, on every platform. The user's direction (2026-12-12):

1. **iterm-mcp becomes the iTerm shim again.** Keep the pane tools; above all, creating and closing panes and windows.
2. **The orchestration layer moves out**, to its own repo, [`BenjixD/agent-teams`](https://github.com/BenjixD/agent-teams), and is built on Paseo.
3. **Every Paseo provider coordinates; only opencode gets iTerm (2026-12-14).** The orchestrator and members can be Claude Code, opencode or Codex agents: charter, roles, tasks, approvals and retire work the same for all three, through Paseo. The iTerm layer (a live pane per agent, typing into it) is built for opencode only for now; Claude and Codex agents are followed in Paseo (section 5.1), and a click on one in the sidebar opens a read-only pane that follows it through `paseo attach` (`paseo logs` for a closed one).
4. **The team layer sits on the orchestration layer:** starting the orchestrator, making a team from a template, roles, permissions and A2A tasks.
5. **iTerm is how the user manages it:** every opencode worker gets a pane (point 3), so the user can follow the conversations they care about, review alongside the orchestrator, and type into a worker directly.

## 2. Target shape

```
┌──────────────────────────── user ────────────────────────────┐
│ iTerm: the user's own opencode session + one pane per worker  │
└───────────────▲──────────────────────────────▲───────────────┘
                │ open/close panes, windows     │ same opencode session
        ┌───────┴────────┐               ┌──────┴───────────────────┐
        │ iterm-mcp      │◄── CLI ───────│ agent-teams (plugin)     │
        │ (shim, MCP+CLI)│               │ charter, roles, perms    │
        └────────────────┘               │ tasks/A2A, window manager│
                                         └──────┬───────────────────┘
                                                │ Paseo plugin API
                                         ┌──────┴───────────────────┐
                                         │ Paseo daemon             │
                                         │ agents, worktrees,       │
                                         │ permissions, events      │
                                         └──────┬───────────────────┘
                                                │ provider harnesses
                                         ┌──────┴───────────────────┐
                                         │ opencode serve (+ pane)  │
                                         │ Claude Agent SDK         │
                                         │ codex app-server         │
                                         └──────────────────────────┘
```

Three pieces, each knowing only the one below it:

| Piece | Knows about | Does not know about |
| --- | --- | --- |
| **iterm-mcp** | iTerm | Paseo, agents, teams |
| **agent-teams** | Paseo, iterm-mcp's CLI, opencode's attach command | iTerm's AppleScript |
| **Paseo** | providers (opencode, Claude, Codex) | teams, iTerm |

## 3. Why a Paseo plugin

The plugin API covers what the team layer needs (`skills/paseo-plugin/SKILL.md`, "Server contributions" and "Hook into agent and workspace operations"; `packages/server/src/server/plugins/agent-tools.ts`):

| Team feature | Paseo plugin mechanism |
| --- | --- |
| Charter text, brief and TEAM.md pointer in every member's prompt | `agent.open.before` → `appendSystemPrompt` |
| Task tools (`task_send`, `task_update`, `task_wait`, …) for members | `defineAgentTool`, attached in `agent.open.before` → `tools`. `execute` gets `{ agent, paseo }`, so the **caller is the Paseo agent**, set by the daemon and never taken from arguments (today: found from the calling pane or token) |
| Saving a member's label, role and team with the agent | `agent.create.before` → `metadata` |
| Approval modes, external-posting rules | `agent.permission.before`: answer a pending permission through `paseo` |
| Knowing a worker finished a turn, handing results on, retire | `agent.turn.after` |
| Opening and closing worker panes | `agent.create.after`, `agent.close.after`, `agent.archive.after` → spawn the iterm-mcp CLI (`spawnProcess` from `@getpaseo/plugin/server`) |
| Retire checks on worktrees | `worktree.create.after`, `workspace.archive.after`; Paseo's own worktrees |
| Telling the user | `server.notifications.send` |
| Template folder, defaults | `registerSettings` |

Paseo's built-in agent-to-agent tools (`create_agent`, `send_agent_prompt`, …) are **on** by default in 0.20.3 (`daemon.tools.groups.orchestration` defaults to `true`; S3), and a team member must not have them: if the only team tools an agent has are the plugin's, the charter's rules about who may launch or message whom are enforced in code, not just written in the prompt. The plugin does not switch them off daemon-wide (that would also take them from every agent that is not on a team). Paseo's tool policy is per provider id, not per agent, so the plugin adds three provider profiles to the daemon config, `opencode-team`, `claude-team` and `codex-team`, that `extend` the built-ins with `paseoTools.disabledTools` set to the orchestration group's tools, and `agent.create.before` moves every team member (the orchestrator, and any agent created in the team's workspace) onto the team provider of its own provider, keeping the model, mode and thinking. Plugin tools still arrive (S10); a plain `opencode`, `claude` or `codex` agent is unchanged. Do not use `paseoTools.enabled=false` (it removes the plugin's tools too) or `daemon.mcp.injectIntoAgents=false` (same). A custom provider profile has no team provider and keeps Paseo's tools; the log says so.

## 4. iterm-mcp after the split

A small MCP server plus a CLI over the same code. The CLI is what the plugin calls: deterministic, no model in the loop.

**Tools kept:** `create_session`, `create_sessions`, `list_sessions`, `write_to_terminal`, `send_to_sessions`, `send_keys`, `send_control_character`, `read_terminal_output`, `wait_for_sessions` (settle-time only, no agent-state detection), `close_sessions` (without worktree cleanup).

**Added:**
- `create_window` and `close_window` as their own tools. Today a window only comes from `location: "window"` or `layout: "window"` (`src/mcp/toolSchemas.ts:38,42`), and nothing closes one.
- A `group` on created panes (the team name), so a team's panes can be found, laid out and closed together.
- **CLI:** `iterm-mcp pane open --title <t> --group <g> [--layout side|bottom|window] -- <command…>` prints the pane's `sessionId`; `iterm-mcp pane close <sessionId>`; `iterm-mcp window close --group <g>`; `iterm-mcp pane list --group <g> --json`.

**Removed** (moved or replaced, section 8): `launch_agents`, `relaunch_agent`, `set_agent_model`, every project tool, every `task_*` tool, `watch_project`, `add_remote_agent`, the token tools, and the `iterm-mcp-a2a` daemon binary.

## 5. Panes for workers

### 5.1 What a worker's pane runs

Panes are built for opencode only for now. Claude and Codex members are full team members (tasks, permissions, retire) without a pane; the user follows them in Paseo's app or with `paseo attach <id>`. Their rows below record what a pane would take later.

| Provider | Pane | Source |
| --- | --- | --- |
| **opencode** | The real opencode TUI on the same session: `opencode --server http://127.0.0.1:<port> --session <id>`. Paseo runs `opencode serve --port <random>` on loopback; the TUI's `--server` connects to a server URL and `--session` opens a session. With opencode 2.0.10 or later both Paseo and the TUI use opencode's background service, so `--server` is not needed (S1). | Paseo `providers/opencode/server-manager.ts:352`; opencode `cli-rs/crates/cli/src/args.rs:264,291` |
| Claude (no pane for now) | No live TUI is possible: Paseo runs Claude through the Agent SDK. A stream pane (`paseo agent attach <id>` plus a prompt line that calls `paseo agent send`), or none. Taking over for real means archiving in Paseo, then `claude --resume`. | Paseo `providers/claude/agent.ts:4316`; `packages/cli/src/commands/agent/attach.ts` |
| Codex (no pane for now) | Possible once Paseo starts `codex app-server` with `--listen unix://…`; then `codex --remote unix://…`. Today Paseo uses the stdio default. | Paseo `codex-app-server-agent.ts:8894`; Codex `app-server-transport/src/transport/mod.rs:123`, `cli/src/main.rs:965` |

### 5.2 Who opens panes

**Changed 2026-12-18 (G6, C8): nothing opens a pane on its own.** The user asked for a window only when they click a member in the sidebar, whatever its state. `launch_member`, `resume_member`, `amend_team` replace, self-heal, the restart sweep and `attach --recover` open no pane; no exception: the orchestrator of a spawned team (`team start --spawn`) gets its pane when the user runs `agent-teams team pane <team> orchestrator` (`show` passes `spawn`, which the window manager needs for a pane titled orchestrator); an adopted one is refused. The `openPanes` setting is removed. A pane is only a view (G6 C9): the agent is headless in the daemon, the pane an `opencode --session <id>` client, so closing it ends no work and self-heal never looks at panes. A click runs `agent-teams team pane <team> <member>`, which asks the plugin (`team.pane` RPC, `server/team/panes.ts`): a recorded pane that `pane list` shows is focused, else one opens. A member whose agent is closed or retired is shown read only (`opencode session export <id> | less`), and its agent is never reloaded, unarchived or sent anything.

**Originally: the plugin does it, not an agent.** On `agent.create.after` for an opencode team member (other providers get no pane, 5.1), the plugin looks up the opencode server port and session id, runs `iterm-mcp pane open --group <project> --title <label> -- opencode --server … --session …`, and stores the returned `sessionId` in the agent's metadata. On close or archive it runs `iterm-mcp pane close`. The orchestrator never gets a pane, except the one `team start --spawn` makes (the hook passes `--spawn` for it, and `WindowManager` and `iterm-mcp pane open` both refuse a pane titled `orchestrator` without it): the orchestrator of an adopted team is the user's own session. The orchestrator still has the iterm-mcp tools for ad-hoc layout ("put coder-2 in its own window"), but nothing depends on it remembering to open a pane.

**Names.** An agent is called `<Label>: <what it is doing, at most 6 words>` (`coder-3: iterm-mcp dead-code cleanup`; the orchestrator is `Orchestrator: <team> · <its current task>`). `server/team/names.ts` makes the summary the same way every time (the task's first heading or line, markup and links taken off, cut at a word) and sets it on the Paseo agent (`paseo agent update --name`: the SDK cannot rename an agent) and on the opencode session (`opencode api patch /api/session/<id>`), whose title opencode's TUI puts in the iTerm pane's title. When: at launch (the agent's `title`), on `resume_member`, and on every `task_send` (the assignee, and the orchestrator when it is the sender). Members on another host keep the name they were launched with. It is cosmetic: a failure is logged, never thrown. The pane's `--title` stays the label, which iterm-mcp's orchestrator check reads. The names went missing in the Paseo move: iterm-mcp 1.x named agents ("Developer: <label> · <project>", `AgentLauncher`, `orchestratorName.ts`) and set the pane, the opencode session and Claude's name; the plugin (`team start` from phase 2, `launch_member` after it) created agents with the bare label as `title` and never renamed them.

This replaces the idea of a "window manager" agent with deterministic code. An agent can still be given the job later; the CLI is the same either way.

### 5.3 Following and steering

- **Following:** the pane is the worker's own TUI, so the user sees everything the worker does, as it happens.
- **Direct input:** what the user types goes into the same opencode session. Paseo's timeline shows that turn and `agent.turn.after` fires (S2), so the plugin can tell the orchestrator "the user steered coder-1" so its picture stays right. Paseo's default send from the plugin (a non-agent sender) **interrupts** the running turn, which would cancel the user's own turn in the pane; every plugin send therefore sets `activeTurnBehavior: "queue"` (6.2).
- **Reviews:** the orchestrator reviews through tasks (a worker's result arrives as a completed task with artifacts); the user reviews in the pane and can answer the worker there or tell the orchestrator.
- **The orchestrator** is a Paseo agent too. For opencode it is the user's own session, adopted into Paseo (6.1, 6.7): no pane is opened for it, because the user is already in it. A Claude or Codex orchestrator is a separate agent that `team start --spawn` makes, and the user talks to it in Paseo.

## 6. Team layer on Paseo

### 6.1 Starting and manifesting a team

1. **`team adopt [<template>]`** (CLI; 6.7): the opencode session the user is talking to becomes the orchestrator. It is never replaced and nothing is handed off. The team gets a stable UUID and a folder `~/.agent-teams/projects/<id>` (never the cwd, `$HOME` or a temp folder); the session moves there, is imported into Paseo as `opencode-team`, and is recorded in `team.json` as `orchestrator = { sessionId, agentId, serverId, adoptedAt }`. Team state is in `~/.agent-teams/teams/<id>/`.
   **`team start --spawn [<template>]`** (the earlier behaviour, no longer the default): creates a Paseo workspace, creates a *new* orchestrator agent with `metadata.team = { id, label: "orchestrator" }` (no pane opens; `team pane <team> orchestrator` opens it). It is for unattended and eval runs, for Claude Code and Codex orchestrators, and for sessions that cannot be adopted. By default that orchestrator runs as the opencode agent `orchestrator` (`~/.config/opencode/agents/orchestrator.md`: same tools as `build`, `anthropic/claude-opus-5-5#medium` to keep a long-lived orchestrator affordable), not the default `build`. Paseo selects the agent with `mode: "orchestrator"` but ignores the agent file's `model:` and uses its own default (S9), so `--spawn` always passes mode, model and thinking: `--provider opencode --mode orchestrator --model anthropic/claude-opus-5-5 --thinking medium`, or the create-call equivalent. `--provider claude|codex` starts a Claude or Codex orchestrator instead, with no pane.
2. The orchestrator proposes a team from a template, as today (`docs/plans/team-templates.md` sections 2 to 4), with `codex` added to the member `provider` field (`claude` | `opencode` | `codex`; `agent` is its old name, still read). The user approves.
3. `approve_team` (plugin tool; the user's yes must come after the adoption, 6.3) stores the charter (6.6) and `launch_member` creates a charter member as a Paseo agent: provider (opencode, Claude or Codex) and model from the charter, the brief as its first prompt, its label and role in metadata. Panes open per section 5.2. Built in phase 3; `worktree: true` (charter member or argument) gives the member its own Paseo worktree and branch (phase 5, 6.4).

### 6.2 Tasks and A2A

Keep the A2A data model: Task, states, messages, artifacts, Agent Cards. Change the transport. **Built in phase 3** (`packages/plugin/server/{protocol,tasks}`, tools in `server/team/{taskTools,launch}.ts`).

| Today | On Paseo |
| --- | --- |
| `iterm-mcp-a2a` daemon is the only writer of tasks, over loopback HTTP | The plugin's server process is the only writer; tools run in it. No file lock: every write is synchronous in that one process |
| Caller from the calling pane or a member token | `execute`'s `agent`, resolved to a label through `metadata.team` and the team's roster. A tool has no `from` argument |
| Assignee told by typing into its pane, or by opencode's API | `paseo.agents.ref(id)` → send a prompt with `{ activeTurnBehavior: "queue", sourceAgentId }` (S4: without `queue` each send interrupts the running turn). The prompt carries the whole task text and the `task_update` hint. Queued messages arrive in order, but opencode and Codex answer several in one turn, so nothing assumes one reply per message: the assignee reports through `task_update`. The eval counts such answers as `mergedReplies` |
| Waiting: `task_wait`, Stop hook, pane monitor | `task_wait` (default 50 s, max 60) with a cursor over `events.jsonl`; `agent.turn.after` instead of the Stop hook and pane monitor (below) |
| Agent Card per member, on disk | `agent_card` tool (orchestrator): built from the charter member and the roster entry, same shape. Unread task updates (`UpdateBox`) is in memory and lost on a plugin restart |
| Remote agents over A2A HTTP with expiring tokens | Paseo agents on other machines: section 6.5. Agents outside Paseo that speak A2A: **deferred** (decision D3) |

Data. A task file `tasks/<id>.json` in the team's folder (`~/.agent-teams/teams/<id>/`; before 6.7 `~/.local/state/agent-teams/teams/<team>/`, still read) is a plain A2A task. The plugin's own fields (`from`, `to` labels, `fromRef` / `toRef` = `{serverId, agentId}`, `createdAt`) are under `metadata["https://github.com/BenjixD/agent-teams/a2a/extensions/team/v1"]` instead of iterm-mcp's `itermMeta`. `events.jsonl` (`task.updated`, cursor `{v:2, s}`) and `a2a-log.md` sit beside them; the eval's grader reads these as the task log.

Tools. Every member: `task_send`, `task_get`, `task_list`, `task_update`, `task_reply`, `task_cancel`, `task_wait`. Orchestrator only: `agent_card`, `launch_member`, `approve_team`. Names per provider are `paseo_<tool>` (opencode), `mcp__paseo__<tool>` (Claude), `paseo.<tool>` (Codex).

Links. A member may `task_send` only to the orchestrator and to its links in the charter (`linksOf`: what it checks, what checks it, `talks-to` pairs); the orchestrator may send to anyone. A charter member that is not launched yet gets an error that points to `launch_member`. A team with no charter has no link rule.

Notices (replace the Stop hook and the pane monitor), all queued sends:
- When the assignee sets input-required, auth-required, completed, failed or rejected, the sender is told (and the assignee when the sender cancels). A sender inside `task_wait` gets it in the tool result; a running sender gets it at its `agent.turn.after`; an idle sender at once.
- `agent.turn.after` also points a member at unread task updates and reminds it once about open tasks that were already open before the turn.
- A turn nobody asked for on a worker (the user typed into its pane) is noted for the orchestrator as "The user is steering <label>"; a launch's first turn is not.

### 6.3 Permissions and external posting

**Built in phase 4** (`packages/plugin/server/team/{policy,setup,permissions,confirm}.ts`). The three approval modes (`autopilot`, `supervised`, `manual`) and the communicator rules are applied in `agent.permission.before`: each request is classified, then the verdict is **allow** (the plugin answers), **deny** (answers with a message) or **user** (left on screen, in Paseo and in the opencode pane). This replaces command-line flags and opencode permission rules built per launch (`src/agents/approval.ts`) and applies to every provider (S5). Answers take about 2 ms, so a request the plugin allows is on screen for that long.

*Policy classes.* The orchestrator, the communicator (a charter member whose kind resolves to communicator; a label like `communicator` is not enough) and every other member. A team with no charter uses the defaults: `supervised`, `external: ask`, servers `slack` and `atlassian`.

*Request classes and verdicts.*

| Class | Examples | Verdict |
| --- | --- | --- |
| Team tool | `paseo_task_send`, `mcp__paseo__task_send`, `paseo.task_send` | allow, all modes and roles. `approve_team` is gated inside the tool (below) |
| Interaction | plan, question, mode change | user |
| Quiet | opencode reads, glob, grep, list, todo, skill; Claude read tools | allow |
| External | any tool of a server in `externalTools` (substring match on the server name, so it fails closed) | see below |
| `gh` write | `gh pr comment`, `gh pr review`, `gh issue ...`, `gh api` with a non-GET method or fields (graphql only with `mutation`), also inside `bash -c '...'`. A coder's own `git push` and `gh pr create` are not | as External |
| `pr_verdict` and `pr_review` (member tools) | The reviewers of an always-on PR-review team (`pr-review-team` has two) post one joint verdict on a pull request of a repository their PR gate watches (`gate.json`). Each records its blocking issues with `pr_verdict` (full head sha, issues with a code and one line); the first to record is the anchor, the others confirm the anchor's issues they also found. Records live in the team folder's `pr-verdicts.json`, per PR and head: a new head starts over, and a post is remembered per head. Every reviewer of the charter must have recorded (one never launched is waited for); changing an issue the others confirmed withdraws their confirmation, and a confirmation carries the revision of the anchor's issues the reviewer checked, and counts only while it is the current one. `pr_review` then posts, with `gh api` (a request-changes review on the reviewed commit, after reading that the PR's head is still that commit) run by the plugin (no shell), only the issues every reviewer raised, as exactly the text `pr_verdict` returns (at most 3 lines and 400 characters; more issues are cut to a count). When there are none, or a reviewer has not recorded, nothing is posted, not even an approval; a team with a single reviewer posts that reviewer's issues. A team's own reviewers do not get the tools. No merge, close or edit | `pr_verdict` posts nothing and is a team tool (allowed). `pr_review`: `autopilot` allow; `supervised` and `manual` the user, shown the exact text (so the post needs the user's yes). Each call is its own question: never an "always", never a saved grant (class `review-post`). Posts as the daemon's `gh` login. The reviewer's own `gh` writes and `gh pr merge` stay denied |
| Action | shell, edit, a directory outside the workspace, another MCP tool | `autopilot`: allow. `supervised`: user for the orchestrator, allow for the others. `manual`: user |

External and `gh` write requests, whatever the mode:

| Who | Verdict |
| --- | --- |
| Any tool matching `externalRead` | allow |
| Member | deny, with a message that points to the communicator (`task_send`) |
| Orchestrator | user, even in `autopilot` |
| Communicator, `external: ask` | user |
| Communicator, `external: auto` | allow where `destinations` grants the service (slack, jira, confluence, github), else user |

`supervised` covers shell, edit and other MCP tools, not the servers in `externalTools`: a communicator's Slack or Atlassian call is the user's under `external: ask`. A tool on the list of known reads kept by hand in `policy.ts` (`KNOWN_READS`: `slack_read_channel`, `getJiraIssue`, `searchJiraIssuesUsingJql` ...; a name cannot prove a tool is safe, so a tool that is not listed, such as a new one or `executeRead`, counts as a post and asks every time) is a read: under `autopilot` and `supervised` the communicator's read is allowed at once, with no grant and no question (F566, P9: a routine read is not the user's to answer; `team_mcp_auth` then needs no grant either); under `manual` the user is asked once for the member and the service (`[permission] comm ... read-only Slack access`), not per call. Their yes, given in the orchestrator (`team_permission`), must follow a question that names the member and the service, is used up in the same update that records the grant, and answers every read of that service that waits and is saved in `team.json` (`readGrants`, for that member's agent, so a restart and a resume keep it and a replacement does not inherit it); later reads of that service are allowed. If the service is not signed in, the answer of an allow says so and the orchestrator calls `team_mcp_auth` (`server/team/mcpSignIn.ts`): it lists (`opencode mcp list`), signs in (`opencode mcp auth <server>`) and polls in the team's project directory, so a project's own server is the one found, only for a service the member's current agent was already let read (the user's yes; a replaced agent's grant does not count) and a server `opencode mcp list` names (never a name the caller typed), returns the sign-in link (or opens it with `open: true`) and waits until the list shows the server connected, or says `waiting` with the link so the orchestrator can pass it on and call again; with `member` it then queues a prompt telling that member to carry on. Nothing of the sign-in (link, tokens) is written to the team files, and a failure's note and the log leave the CLI's output out. The service is the MCP server's own name (exact, `slack`, `atlassian`); a server that only has such a word in its name is another service. A grant never covers a post, a `gh` write or another service: each of those still asks, every time. `externalRead` still allows a tool outright.

Tool naming differs per provider and the policy reads all of it: `mcp__<server>__<tool>` (Claude, also `request.mcp`), `<server>.<tool>` (Codex), `<server>_<tool>` (opencode).

*Making the provider raise the requests.* The policy can only decide what the provider asks about, so `agent.create.before` sets this per member (`approvalSetup`), and refuses to create the member if it cannot (fail closed: no member runs with a mode the plugin cannot see). Only team providers are touched; `~/.config/opencode/` and non-team agents are not.

| Provider | Setup | Refused |
| --- | --- | --- |
| opencode | `permission: "ask"`, `auto_accept: false`. A default opencode session raises nothing for shell, MCP or edit, and its permission schema cannot name MCP tools, so asking about everything and letting the plugin allow the quiet ones is the only way to see them. In a team that is not `manual`, a member's session is also created with the `paseo_*` team tools pre-approved (`toolPolicy.preapproved`, which Paseo turns into an allow rule after the `*` ask), so a request raised while the plugin is stopped (a reload) does not fall to the user. A path (`external_directory`) cannot be pre-allowed this way: Paseo's opencode options are strict and take no rule beside `permission: "ask"`. Shell, edits, reads, other MCP servers and every post still ask | |
| Claude | mode `default` (or `plan`; `acceptEdits` only when the team is not `manual`); `ask` rules for `mcp__*`, `Bash(gh *)`, `Bash(*gh pr comment*)`; MCP and Bash entries removed from `allowedTools`; sandbox auto-allow off | `bypassPermissions`, `auto`, `dontAsk` |
| Codex | mode `auto`; with `manual` (and for the orchestrator) `sandbox_mode: read-only` so every write asks | `auto-review`, `full-access`, `approval_policy: never`, `danger-full-access` |

*A member's own directories (T-875, T-878).* An opencode member's `external_directory` request is allowed only when every path it names is inside what the team recorded for that member: its own worktree (its roster entry), the team folder, the repo the charter assigns it, or its own folder under the OpenCode temp dir (`<tmp>/opencode/agent-teams/<team id>/<label>`; the temp folder itself is shared and is not granted). A path inside another member's worktree, checkout or temp folder (a charter member not on the roster yet too) or another team's folder does not count whichever root matched, the charter repo or team folder equal to it included; the one exception is the member's own recorded worktree or temp folder lying strictly inside such a directory, and only that part. This only covers `external_directory`: every other request, shell included, gets the verdict the approval policy alone gives. Anything else asks the user: in an `manual` team as before, and in an `supervised` team too, where the policy used to allow every member request; `autopilot` is the user's own yes and still allows. A member on another host always asks (the plugin cannot resolve links on that filesystem; `autopilot` aside). The check is `server/team/ownPaths.ts`: absolute paths only, no `..` segment, no glob in the middle, real paths, every check failing closed (a symlink out of a root, a link that points nowhere or loops, a path that cannot be resolved, and a member temp dir that is not exactly where its name says all ask), and a request that names no path asks. Shell, edits and MCP tools are not covered. When the plugin is loaded again it decides the requests that waited meanwhile (`PermissionPolicy.sweep`): at the first hook that gives it a client, and from a connection of its own 5 s and 30 s after the load, so a reload with nothing else going on is covered (`server/team/sweepAfterLoad.ts`).

*The orchestrator's half (6.6 item 3).* A spawned orchestrator (`team start --spawn`) is created by the plugin, so it gets the setup too. Its charter does not exist yet, so it is always created ask-capable; under `supervised` and `manual` its shell, edit and other prompts go to the user, under `autopilot` they are allowed, and external posts always go to the user.

*An adopted orchestrator (decided 2026-12-15).* It is an existing session: Paseo's import fires `agent.open.before` but not `agent.create.before`, so the setup above does not run, and Paseo refuses to change the options of a running session. The plugin does not force `permission: "ask"` on the user's own session either (every shell command and edit would prompt). Instead the session keeps the user's own opencode permission rules, plus an allowlist the plugin answers in `agent.permission.before`: the team's tools (every `task_*`, `approve_team`, `launch_member`, ...), read-only tools (read, glob, grep, list, todo, skill), iterm-mcp's read tools, and read-only shell such as `git status`, `git log`, `git diff` and `gh pr view` / `gh pr diff`. What this gives up: a rule of the charter that only works when the provider raises the request (no external posts by the orchestrator, say) is enforced for the orchestrator only as far as the user's own opencode rules ask about it. The charter's approval mode still governs every member, whose sessions the plugin creates and sets up, and `approve_team` still needs the user's yes. A spawned orchestrator keeps the strict setup.

*Telling the orchestrator.* When a member's request is left to the user the plugin sends a prompt to the orchestrator (the agent id in `team.json.orchestrator`, so it lands in the user's own session when adopted; for an adopted session it is held until the user's next message or the orchestrator's next `task_wait`, not queued into a running draft): `[permission] <member> is waiting for the user's yes or no: <what>`, once per request. The notice tells the orchestrator to say what the member asks, ask the user, end its turn and carry the answer with `team_permission` (below); it never answers for the user or another way.

*Answering from the orchestrator (G7, C11).* The user answers in the orchestrator's conversation and need not open the member's pane or Paseo. `team_permission` (orchestrator only) with no input lists the requests the team's members wait on, read from Paseo now (so one already answered in Paseo or the pane is simply gone). With `member` and `answer` it calls `respondToPermission` for that request (`requestId` when the member has several). A deny needs nothing. An allow is a three-step handshake the plugin checks itself: (1) `team_permission` with `member` and no answer records the question for that request (`Team.permissionAsks`: member, agent id, request id, an unpredictable `ref`) and returns its text; (2) the orchestrator puts it to the user word for word; (3) `team_permission` with `answer: allow` and that `ref` is accepted only when the user's very next real reply, after the latest message of the orchestrator's that is the recorded question and nothing else (a draft that quotes it, or a record from before the text was kept, is no question), and only a plain yes counts (the whole reply must be one bare affirmative from a short closed list, such as "yes", "ok", "approve" or "go ahead": any added word, such as "yes, later" or "yes but only reads", is not one) (member, service, request id, scope, ref: `Approvals.ask` stores its exact text, `confirm.ts` matches it apart from markup and spacing), is a yes. A message that only mentions the `ref`, another message of the orchestrator's between the question and the reply, and a later yes after a refusal all allow nothing. The recorded question is for this member's current agent and still unspent, and the request still waits. The question and the yes are used up in one checked update (`spentBy`, `permissionConfirmedBy`), so a second call, or two calls on one yes, allow once, and neither the orchestrator nor a member can allow on its own. The snapshot's Needs you lists these requests while Paseo still reports them pending, whether or not the notice was read. iterm-mcp's equivalent was the `worker.attention` approval event.

*Many requests at once (T-789).* `team_permission` with `member: "all"` and no answer records ONE question listing every request that waits (the reads of one service as one entry), under one ref; a request to act on an outside service (a post) is left out and named, and keeps its own question. The user's reply is the very next one after that question and is a plain yes or an autopilot from a closed list (`approve all`, `all permission requests approved`, ...); it allows exactly the requests the question listed (the same single use, and only text the user typed counts), never one that arrived later. Delivery is per request: one that fails stays owed under the same yes (the call with the same ref delivers the rest, never anything the question did not list, and needs no second yes). The owed answers survive newer questions and sit outside the 30-question cap; each request is taken off the owed list in the store before it is sent and only the call that took it sends it, so an answer reaches a member at most once however slow another call is (a failed send puts it back). A claim left by a call that is gone (the daemon restarted between taking an answer and sending it) goes back on the owed list when the same ref is called again; a request the host no longer lists as waiting is dropped, never sent again, and a call still sending in this process keeps its claim. An action on an outside service and a GitHub write run as a shell command are never in a batch: each keeps its own question and yes. A deny of `all` needs no yes. Nothing about the tool's description or input changed: the way to use it is said in the orchestrator's rules and in the tool result (a changed definition of a bound tool needs an opencode restart). Sending is idempotent by design: right before any send or resend the host is asked whether that request still waits (Paseo takes a response to a request once: its agent manager refuses a second while one is being submitted, its session refuses a request that no longer waits); one it no longer lists is delivered and never sent. A claim a call took is kept for 30 seconds after (Paseo's client does not wait for the host to take a response, so a daemon that stopped right after writing one leaves a send that may still be arriving): in that time it is not resent, after it a request the host still lists was lost and is sent again. A send that returned is not a delivery either: the claim is kept until the host stops listing the request (asked for up to 3 seconds after the send, and by any later call under the same ref); one it still lists, or cannot be asked about, is reported as unconfirmed, never assumed delivered. An unconfirmed send is not counted as answered (and does not release the member) until the host stops listing it; an unconfirmed deny keeps its answer: the guidance is to deny again (no ref), never to answer allow.

*`approve_team` needs the user.* opencode raises no permission request for plugin tools, so a permission prompt cannot gate it there. The gate is the tool itself, the same for all three providers: it reads the orchestrator's timeline and accepts only if the last message from the user (not a plugin prompt such as `[task ...]` or `[permission]`) reads as a yes and an earlier assistant message names the template. It keeps no state, so a retry after the yes passes. For an adopted session an import replays the whole earlier conversation into Paseo's timeline, so the check only looks at turns after the adoption boundary recorded in the team's state (the proposal and the yes must both be after it): an old mention of a template and an old "yes" do not approve a new team. A refusal tells the orchestrator to put the proposal to the user and end its turn. `team start --unattended` (the eval) marks only that orchestrator in its metadata and skips the check; nothing the orchestrator can call sets it.

*Known limits.* Claude's and opencode's `gh *` rules are only a deterrent (`bash -c` goes round a pattern); the plugin's regex over the whole command is the control. A Codex member inside the `auto` sandbox runs sandboxed commands without any request (including `gh pr comment --help`); a `gh` write needs the network, which the sandbox does not have, so it must ask to leave the sandbox and the plugin sees it then. opencode in `ask` shows its prompt for a moment before the plugin answers, so a pane may flash. The yes check is a text match, not a signed approval: it keeps a model from approving a team nobody asked about, not from lying about what the user typed.

### 6.4 Retire and resume

**Built in phase 5** (`server/team/retire.ts`, `retireTools.ts`, `server/worktrees/`).

**Worktrees.** `launch_member` with `worktree: true` (the charter member's wish, or the argument) creates a Paseo worktree workspace (`workspaces.create` with `source.kind: 'worktree'`, `action: 'branch-off'` from the team directory's HEAD) and starts the agent in it, for all three providers; for opencode the pane opens there too. Paseo shows these workspaces in its UI and puts them under `~/.paseo/worktrees/<hash>/<slug>`, not iterm-mcp's `<repo>-wt/<label>`. Naming is iterm-mcp's: slug `<label>` on branch `feat/<label>`, else `<team>-<label>` and `feat/<team>-<label>` when that is taken; a branch is never reused silently, and launching fails in a directory that is not a git repository with a commit. The worktree workspace carries `metadata.team = { id, worktree }`, which the plugin reads when the agent is created, so the roster entry (`worktree: { path, branch, repo, workspaceId }`) is never racy. The charter member keeps the same record as `checkout` after it retires, to resume from. *Continuing a branch:* `launch_member` with `branch` (it implies a worktree, and is refused with a host or `worktree: false`) checks out that existing branch (`action: 'checkout'`) instead of making one: a local branch as it is, else `origin/<branch>` fetched and made a local branch that tracks it. `origin`'s default branch (or `main`/`master` when `origin/HEAD` is unset) and a branch checked out in another worktree are refused. The member's first prompt says the branch is existing work: read its commits and pull request first, push to it, open no second pull request. Retiring keeps the branch, as for any member.

**Retire policy.** `retire: close | keep` (team default, per member; `keep` overrides; defaults by kind: developer and research close, reviewer, watcher and communicator keep). When a task completes, the member is checked again at the end of its turn (never mid-turn) and retires if the policy is `close` and it has no other open task. It retires only if its worktree is clean and pushed (iterm-mcp's checks, same messages: uncommitted or untracked files, unpushed commits, a branch with no upstream). When it is not, the member stays open and the orchestrator gets one notice per reason (`[team] <label> finished but stays open: <reason>. It retires once that is fixed.`); the plugin rechecks after a minute and at the member's next turn end. A member with no worktree has nothing to check and retires on the policy alone.

**Retire** = close the pane (opencode), archive the Paseo agent, mark the charter member `retired` with `resume = { serverId, agentId, branch, retiredAt, summary }` (the summary is the first line of its completion message), update `TEAM.md`, remove the worktree (Paseo's worktree archive, which keeps the branch and itself refuses a dirty directory; the plugin's own check runs first), add a line to `HISTORY.md` and tell the orchestrator what happened, with the branch and any PR link. If the pane or the agent cannot be closed the member goes back to `active` and the orchestrator is told why. The orchestrator can also retire a member itself with `retire_member`.

**Open tasks.** A member with open tasks never retires by itself. `retire_member` refuses while it has some unless `cancelOpenTasks: true`, which cancels them and tells the senders; `end_team` cancels them. A member archived by hand keeps its open tasks: the notice says so, and `resume_member` hands them back (`task_cancel` drops them instead). Reason: archiving is the user's act and should not lose work; retiring on purpose is the orchestrator's decision about its own tasks.

**Archived by hand.** `agent.archive.after` on a team member that is still on the roster marks the charter member `retired` with resume info, removes the roster entry (the pane closes through the existing hook), removes its worktree only if clean and pushed (else keeps it and says why), writes `HISTORY.md` and tells the orchestrator. An agent the plugin retired itself is not handled twice.

**Members that die silently** (`server/team/health.ts`). Paseo reports an agent as `closed` or `error`, or the agent never starts its turn (a refused model id), while the roster still lists it and its tasks stay `submitted`. `Health.inspect` decides from the agent's real status plus its last activity, not from a task being open: dead is `closed`, `error` or deleted; silent is an `idle` agent with a task `submitted` for 5 min whose last activity (the later of a turn the plugin saw and Paseo's `updatedAt`) is also 5 min old; a `running` agent or one waiting for a permission is never flagged. `TaskService.turnBefore` moves the member's `submitted` tasks to `working` itself (`markWorking`; it does not rely on `task_update`), and `agentCards` adds `worktree`, `branch`, `lastActivityAt`, `turn` and `openTasks` to a member's card; a lookup that fails otherwise is no verdict. It runs from a per-team timer armed by `task_send` (60 s, re-armed while any member holds an open task, so an idle team has no timer), from `agent.close.after` (5 s), and from `launch_member`/`resume_member` when they find a roster entry. `heal` first reloads the agent (`ref.reload()`), waits for it to be idle or running, sends its open tasks again (`welcomeBack`) and waits for it to start; if that fails, `replace` removes the entry (charter member back to `planned`), closes its pane, archives the agent, and calls `launchMember` with `reuseWorktree` and a brief to carry on from the branch, again with `defaultModel` if the first start is refused; the open tasks go to the new agent. Failing that, the tasks become `input-required`. The orchestrator hears "Replacing X with a new worker" (a note with "tell the user only that"); the reason goes to `HISTORY.md`. **Peers.** `sendOne` fires `onUnreachable` when `tell` reports "could not be reached": `Health.unreachable` leaves the orchestrator a note (`peer unreachable: X (W could not send it T-n)`, read in its next tool result, never a prompt), tells the worker (the task's result `warning`: carry on, do not work around it), and inspects the peer with a zero timeout, so an idle agent that did not take the task is healed at once while a running one is left alone. A sweep also raises a peer whose agent holds a worker's task `submitted` for 2 min (`peerSilentMs`; the orchestrator's tasks use 5). If nothing can be started the worker's task goes `input-required`, which wakes the sender. Remote members are only reloaded (the plugin cannot start a member on another host from here). `launch_member` and the replacement watch the new agent for `startCheckMs` and throw Paseo's error on `closed`/`error`/`lastError`, archiving the agent and the worktree it made.

**Hung members** (`server/team/census.ts`, G11). A `running` agent is never dead or silent, but one stuck on a child (a `vitest` or `gh` that waits for hours) looks like one that works: Paseo's `updatedAt` does not move during a long tool call (measured on a live member), so only the length of one turn is known. The sweep (the same per-team timer, members with open tasks) asks, for a local member with a worktree that is `running`, not waiting on a permission, and whose turn (the later of `updatedAt` and the last turn the plugin saw) is 30 min old: what runs under the worktree? One `ps` and one `lsof -d cwd` (about 0.9 s, no agent turn, no model), the processes whose directory is in the worktree plus their descendants, less the member's own harness, the census's own commands and anything started before the turn (an MCP server). The oldest of them that has nothing under it is named, as a candidate: a process whose directory is in the worktree is not proof that the member waits on it. One line goes to the orchestrator (a `[team] hung?` note, as for `blocked`) and one inbox notice to the user, once per turn (the turn is claimed before anything is awaited, so two sweeps that overlap tell it once), (a reported turn stays reported through a permission wait or an idle spell, and is told again only when a new turn starts), and only when the census holds a process and the same agent is still in the same running turn after it was read (a census takes about a second; a member that moved on in that time is not told). With nothing under the worktree, or `ps` unreadable, it is only logged: a long model call is not a hung process. The line says how long the turn ran, the process's executable basename from the process table (never any argument, script name included: they can hold tokens, URLs and paths), its age and CPU use, and that nothing was stopped. Nothing is killed, reloaded or replaced: the orchestrator decides (wait, tell the member, reload), and a test checks the module has no way to stop a process. Credit: the process view is our own reading of the pstack idea (pin `aa9d1df`); no pstack text is used. What it told is also kept in the team's folder (`hung.json`, `server/team/hungFile.ts`), so `team_state` shows a `hung?:` part on the member's line and `agent-teams aoo status` and `aoo list` read it: an orchestrator with nothing else going is `stuck` and its reason names the member and the process; one that is running a turn stays `working` with the member added. A record shows only while that member's agent still runs; an idle member, a new turn or a replaced agent clears it. Nothing is stopped by any of it. In an always-on team, a member with no sign of life the plugin can see for 20 minutes (the `hungAfterMinutes` setting: a call of any plugin tool, a task_update with progress included, or the start or end of a turn) with a task from the orchestrator open is the one exception to "nothing is stopped": the sweep heals it (reload, restore, replace) and sends its tasks again. The plugin does not see the member's own shell or Slack calls, so the brief of every task the orchestrator gives a member of an always-on team ends with the rule to send a progress task_update at least every 10 minutes during long work (`PROGRESS_RULE`; the pilot's sweep ran 122 min), the plugin heals only for a task that went out with the rule and that the member has acknowledged with a task_update (the silence is counted from the later of that acknowledgement and the member's last activity, so a task queued behind a turn is never healed), and the sweep reads the setting before it reads the member's last activity, so progress recorded meanwhile counts; a turn that keeps reporting is never healed (`Health.checkLongTurn`, G7 C12).

**Team state** (`server/team/teamState.ts`, `teamStateTool.ts`). `TeamNotes` is what the orchestrator records (decisions, merge order, follow-ups, per-member PR, keep-open, note), in `state.json`, written only when a change is applied. `TeamState.snapshot` joins it with the roster and charter (worktree, branch; a retired member's from its charter `checkout`), the task store (current task, open count, a PR URL from artifacts or messages), the event log and presence (last activity) and a live `refresh()` of each agent (3 s cap; `unknown` when unreachable). `render` is the text of both `team_state` and `STATE.md`; `team_state` shows the notes (decisions that do not wait on the user) as a count unless `notes: true`, `STATE.md` lists them all, and the sidebar's Team notes row is a count that opens to the latest 10 and a "+N older" row; the file is rewritten by `touch`, a 3 s debounced timer armed by a task sent or completed, a turn end, or an agent created, closed or archived, and only when the text changed, so a quiet team has no timer. `CursorStore` (`cursors.json`) keeps where each member's default `task_wait` ended; a wait on named tasks leaves it alone. `Retirer.holdReason` keeps a `close` member open for keep-open, a follow-up `for` it, or a linked member (`linksOf`) with open tasks; it re-checks silently on the retire recheck timer, and a keep-open hold re-checks at its next turn end.

**Resume** (`resume_member`). Paseo unarchives the agent when a message is sent to it, so the plugin sends the "you are back" prompt (why it is back, its open tasks) in queue mode. If the worktree directory is gone it is recreated first from the member's branch (`action: 'checkout'`; the workspace id is new, the agent keeps the old one). Then the charter member is `active` again, the roster entry is back, and for opencode the pane reopens in the worktree. A failed send puts the member back to `retired`. Same for all three providers; a retired member cannot be launched again with `launch_member`, only resumed.

**Never delete work.** Worktree removal (retire, archive by hand, team end) is refused for uncommitted or unpushed work; the directory and branch stay and the reason goes to the orchestrator. Branches are never deleted. `git worktree remove` is never forced.

**Team end** (`end_team` tool, `agent-teams team end [<team>]`, which calls the plugin's `team.end` RPC). Every member retires under the checks above (open tasks are cancelled; the team is ending). What could not be closed is reported with the reason, and the team keeps running (exit 1 from the CLI). When everyone closed, the team is marked ended, `HISTORY.md` gets a line and the team workspace is archived (from the tool, a few seconds after the answer, so the orchestrator can read it). This replaces iterm-mcp's teardown for teams.

### 6.5 Remote members

"Remote agent" means two things, and only one of them survives the move:

| | On Paseo |
| --- | --- |
| A Paseo agent on another machine (build box, cloud VM) | **Supported**, through connected hosts (below) |
| An agent outside Paseo that speaks A2A (today's `add_remote_agent`) | **Not supported**: Paseo has no A2A. Needs the A2A HTTP server; deferred (D3) |

**What Paseo gives.** Paseo daemons link as *connected hosts* (`docs/connected-hosts.md`; `public-docs/sdk/reference.md`, `client.hosts`):

- The Mac's daemon (A) saves another daemon (B) as a host, reached directly, over SSH or through Paseo's relay. Credentials stay on A.
- Paseo's agent tools (`create_agent`, `send_agent_prompt`, `get_agent_status`, `list_agents`, …) take a `serverId`, and finish notifications cross hosts. A keeps watching a remote child across reconnects; after three failed attempts it reports the child's status as unknown, never as finished.
- A plugin's server code gets B's whole API with `context.paseo.hosts.client("<serverId>")`: create agents and workspaces on B, send prompts, observe them (`public-docs/plugins/reference.md`, "Connected hosts").

**Limits.**

1. **One direction, one hop.** Saving B on A grants "no reverse access", and routing "supports one hop".
2. **B's hooks stay on B.** "Calling B does not forward B's plugin lifecycle hooks to A." Checked in S7: for an agent A's plugin creates on B, only B's plugins' hooks fire. A's plugin cannot add the charter prompt or task tools in `agent.open.before`, and does not see the agent's turns, permission requests or archive through its own hooks.
3. **So a remote worker has no task tools by default.** Three ways to give them:

| Option | How | Cost |
| --- | --- | --- |
| **a. Prompts only (built, phase 6)** | A's plugin creates the member on B through `hosts.client`, follows its timeline, sends tasks as prompts, and turns the end of each turn and its last message into the task result | Works today. The remote worker can only answer: no `task_update` mid-task, no tasks to other members |
| **b. Team plugin on B too** | B's plugin attaches the same tools and forwards each call to A, which stays the only writer of tasks | Not available through the SDK (S8, below) |
| **c. A's MCP endpoint, with a token** | When A creates the agent on B, it passes an `mcpServers` entry that points back to A, with an expiring token | Works whatever Paseo adds, but keeps a small part of today's A2A HTTP server and its token store (`auth/`), and B must be able to reach A over the network |

4. **Panes.** The remote opencode server listens on B's loopback. This machine cannot attach to a remote member, so a click on it in the sidebar opens a read-only pane with a snapshot of its last turns (fetched from B, a fresh one each click) and says so; the user follows it live in Paseo on B. A host that does not answer is a one-line reason.

**Design rules from day one**, so remote members need no redesign later:

- A member is identified by `serverId` plus `agentId`, never `agentId` alone. Both are stored in the roster and in the charter member, and in tasks' `from` and `to`.
- Tasks have one writer: the plugin on the machine where the orchestrator runs.
- The window manager (5.2) opens a pane only for a member on A's own daemon.

#### Option a, as built (phase 6)

**Putting a member on a host.** A charter member can say `host:` (a connected host's label, server id or registration id, as `paseo host ls` shows it) and `cwd:` (a directory on that host) in the template; `launch_member` takes `host` and `cwd` too, and overrides the charter. `cwd` is required: A's directory does not exist on B. Every check that can refuse the member runs before anything is created on B, and each refusal says what to do: an unknown host (the error lists the connected ones), a host that is not `online`, A's own daemon named as a host, a missing `cwd`, a worktree, a provider the plugin cannot set up on B, and a subscription that cannot be made. The member is recorded as `serverId` plus `agentId` (`host` and `cwd` are kept for messages and TEAM.md) by `launch_member` itself, because the create hook fires on B, not on A. Its agent on B carries the metadata key `agent-teams-remote`, not `team`: if B runs agent-teams too, B's plugin does not adopt it into a team of its own.

**How the charter reaches it.** B's hooks cannot add a system prompt, so the plugin sends it as the member's first prompt: the same rules text as a local member's (`memberPrompt`), with the charter inline instead of the path of TEAM.md (the member cannot read A's disk), no task tools, "answer with your final message" in place of `task_update`, the brief, and "reply with one line when you are ready". The agent is created with no prompt, the plugin's subscription is awaited (`ready`), and only then is the prompt sent, so no event is missed.

**How the orchestrator sees it finish.** The plugin does what the hooks do for a local member by following the agent's timeline from A (`hosts.client(B)` + `agents.ref(id).timeline.subscribe`; the stream carries turn start and end, assistant messages and permission requests):

- A task is completed when the member's turn ends: every open task of that member that was written *before the turn started* gets the turn's last assistant message as its result (consecutive chunks are joined; text up to a tool call is not the result), clipped to about 6000 characters. If the live messages were missed, the last message is read from the timeline. A failed turn fails the tasks, with the error; a canceled turn leaves them open. A task that arrives during a turn waits for the next one. This goes through `TaskService.update` as the member, so the log, the notice to the orchestrator and the retire policy are the same as for a local member.
- A member's question comes back as its final message; the orchestrator answers with a new task (there is no `input-required` mid-task).
- The retire policy's turn-end check and `tasks.turnBefore/After` run on the same events. The reminder about untouched open tasks is skipped for a remote member: its turn is the answer.
- Prompts to a remote member go through its host's client, queued (`activeTurnBehavior: "queue"`), without a source agent, and with the task notice's "reply with the result as your final message".

**Retire, resume, team end.** A remote member has no pane and no worktree on A. Retire archives its agent on its host (the host's own refusal is reported with the host's name, and the member stays active), stops following it, and records `ResumeInfo` with B's `serverId`. Resume unarchives it with the welcome prompt (a message does it), follows it again first, and reopens no pane. Team end is unchanged: every member retires, and only the team's workspace on A is archived. Both work across hosts.

**Worktrees on B are refused**, with a message that says to launch with `worktree: false` (the member then works in `cwd` on B). The clean-and-pushed check and the worktree removal run git on A's disk; doing them on B means running commands there, which no part of the plugin does today. Writing a Paseo worktree on B (`workspaces.create` with a worktree source) would work, but the retire checks would have to be re-done over B's API first, so a remote member could lose work on retire. Not worth it for the first version.

**Permissions.** What the plugin can and cannot enforce when the agent's hooks run on B:

| | For a remote member |
| --- | --- |
| Paseo's own agent tools off | **Enforced.** The plugin adds the team providers (`opencode-team`, ...) to B's config through `config.patch` and starts the member on one; if B refuses, nothing is started |
| Provider settings that make requests appear (setup.ts) | **Enforced.** The same per-session setup as a local member (opencode `permission: ask`, Claude `default` mode with ask rules, Codex `auto`) goes in the config the member is created with; a setting the plugin cannot apply fails the launch |
| The policy's answer (allow, deny, leave to the user) | **Applied after the fact.** `permission_requested` arrives on the stream and the plugin calls `respondToPermission` on B. B's hook `agent.permission.before` never runs, so a request is on B's screen until the plugin's answer arrives (over loopback this was too short to see; on a real network it is a round trip longer), and a user on B could answer it first |
| Requests the policy leaves to the user | The orchestrator is told (`[permission]`) that the member waits; the user answers in the orchestrator (`team_permission`, on this host's Paseo) or in Paseo on that host |
| A's plugin or daemon down | **Fails closed.** Nothing answers, so every request waits for the user on B |
| B's other plugins | A plugin on B (agent-teams included, if installed) can answer a remote member's request too: the plugin cannot prevent that |
| The charter's tools restriction (a worker may not send to others) | **By prompt only**: the remote member has no team tools at all |

What the policy does not cover: anything the provider on B runs without asking (its own sandbox), exactly as for a local member.

**After a restart of A's plugin.** On the next `agent.turn.before` the plugin follows every remote member of a live team again (`RemoteWatcher.ensure`). This is unit-tested and not exercised live. A subscription that stops on its own is dropped and picked up the same way. If it was a turn in flight, its end is read from the timeline when the subscription comes back (`subscription_restored`).

**Not built, known limits**

- **No pane for a remote member** (not even over SSH): the user follows it in Paseo on its host.
- **A workspace per remote agent is left on B.** `agents.create` makes one on B for each agent, with the member's `cwd`; the plugin does not archive it (retire keeps the agent resumable). They are harmless and the user can archive them in Paseo; the live check archives its own.
- **An agent archived by hand on B is not noticed by A** (the archive hook runs on B), so the roster still lists it as active. A message to it unarchives it, so its next task still works; `retire_member` records the retire as usual.
- **The remote member has no `task_update`, `task_send` or `agent_card`.** It cannot send a task to anyone, or report progress before its turn ends. A task is one turn.
- **Hosts reached over SSH or relay** were not tried (S7 notes, `docs/spikes.md`).

#### Option b: what it would take

S8: a plugin on B that gets A through B's own host link (`paseo.hosts.client(A)`) has `hosts`, `observeEvents`, `terminals`, `projects`, `workspaces`, `agents`, `providers` and `config`, and nothing that calls a plugin on A. The raw `DaemonClient` has `invokePluginRpc(pluginId, method, input)` but it is not part of `PaseoApi`. So option b needs one of:

1. **Upstream:** Paseo exposes plugin RPC through `PaseoApi` / `hosts.client` (and carries the calling agent's identity). Then B's plugin attaches the same task tools to its agent and each tool calls `tasks.*` on A; A stays the only writer. The work on this side is small: a thin tool adapter on B that forwards to RPC methods the plugin on A registers (the same functions the local tools call), and a team-membership key in the agent metadata so that B's plugin knows which team and label it is.
2. **A direct client from B's plugin to A**, `createPaseoClient({url})` with A's address and credentials in B's plugin settings. This works today, but A's address must be reachable from B (not true through a one-way SSH link or a relay), the credentials are stored on B, and it is the A2A HTTP server's token problem again, so it is no better than option c.

Neither is small and clean, so option b is not built. Option c (an MCP endpoint on A, with a token, passed as `mcpServers` when A creates the agent) stays the way to give a remote member task tools today; it keeps a small part of the old A2A HTTP server.

### 6.6 The charter

The charter is the team the user approved: a copy of a template's settings and members, plus each member's state. iterm-mcp implements it today (`src/teams/`, the `Charter` type in `src/projects/types.ts`, format in `docs/plans/team-templates.md` sections 2 to 6); phase 2 ports it. This section is the target: what carries over unchanged, and what changes on Paseo.

**Lifecycle (unchanged).** Template (user-owned, never edited) → draft (the orchestrator's adapted copy) → proposal shown to the user, listing what the draft changed → user approves → charter stored with `approvedAt` and every member `planned` → members move to `active` when launched and `retired` when closed, and can be added or removed mid-project with the user's yes. The charter is rendered into `TEAM.md`; the plugin also adds its text to every member's prompt (section 3).

**Team settings (unchanged).**

| Field | Meaning |
| --- | --- |
| `template` | Name of the template it came from |
| `approval` | `autopilot` \| `supervised` \| `manual` (6.3) |
| `retire` | Team default for finished members: `close` \| `keep`; `keep` overrides every member |
| `external`, `externalTools`, `externalRead`, `destinations` | Posting outside the team: whether the communicator asks first, which MCP servers count as outside, which of their tools may run without asking, and where it may post |
| `rules` | The template's text before its first member: team rules |
| `changes` | What the draft changed from the template, one line each |
| `approvedAt` | When the user approved it |
| `members` | Below |

**Member fields.**

| Field | On Paseo |
| --- | --- |
| `label` (was `id`; a saved team with `id` loads as `label`), `role`, `kind`, `model`, `worktree`, `start` (`now` \| `on-demand`), `retire` (`auto` \| `keep`; `close` is read as `auto`), `context` | Unchanged |
| `checks` (ids it reviews), `talksTo` (ids it may message) | Unchanged, including the rule: a member may send tasks only to the orchestrator and its links (both directions of `checks` and `talksTo`, `linksOf`). Now enforced by the plugin's `task_send`, which knows the caller (section 3) |
| `provider` | `claude` \| `opencode` \| `codex` (was `claude` \| `opencode`; the field was called `agent`, which is still read, and a team saved with `agent` loads as `provider`). Default: the orchestrator's provider; a non-Anthropic `model` with no `provider` means `opencode`; `provider: claude` with a non-Anthropic model is an error |
| `state` | `planned` \| `active` \| `retired`, unchanged |
| **New:** `serverId`, `agentId` | The Paseo agent running the member, set at launch; always the pair (6.5). Replaces `Member.sessionId` (an iTerm pane) as the member's identity |
| **New:** `paneSessionId` | The iTerm pane showing it; opencode members only (5.1), absent for Claude, Codex and remote members without SSH |
| `resume` | Was `{ agent, sessionId, branch, retiredAt, summary }` for `claude --resume` / `opencode --session`. Becomes `{ serverId, agentId, branch, retiredAt, summary }`: resume is Paseo's unarchive (6.4), the same for every provider. Built in phase 5 |
| **New:** `checkout` | Where its worktree was (`{ path, branch, repo, workspaceId }`), kept after retire for resume. Built in phase 5 |

**What changes on Paseo.**

1. **Identity.** Members are found by `serverId` + `agentId`, never by pane. The pane is only a view and may not exist.
2. **Approval is applied, not passed at launch (built in phase 4, 6.3).** Today the mode becomes command-line flags and opencode session rules at launch (`src/agents/approval.ts`, team-templates section 6). On Paseo the plugin applies it in `agent.permission.before`, by member role and charter, for all three providers; its own team tools are always allowed (6.3). The external-posting rules apply the same way, matching each provider's tool names (`mcp__<server>__<tool>`, `<server>_<tool>`, `<server>.<tool>`).
3. **The orchestrator's half of a mode can be enforced (built in phase 4, 6.3).** iterm-mcp never launches the orchestrator, so its side of `autopilot` was only advice to the user. `team start --spawn` creates the orchestrator through Paseo, so the plugin can apply the mode to it too; an adopted session is the user's own, and gets the allowlist of 6.3 instead. Default stays `supervised`: the orchestrator's prompts go to the user.
4. **Launch defaults.** iterm-mcp's default worker CLI (`$ITERM_MCP_AGENT_COMMAND`, else the orchestrator's own) becomes the orchestrator's Paseo provider. Model and thinking are always passed explicitly (S9).
5. **Templates.** Format unchanged (team-templates section 2) apart from `codex`. Location: D7.

**Storage.** iterm-mcp keeps the charter in `projects.json`. The plugin keeps it in its own state, written only by the plugin on the orchestrator's host (6.5), and mirrors the charter's id and member label into each agent's Paseo `metadata.team` so a member can be found from Paseo alone.

### 6.7 Adopting the user's session

**Principle.** The session the user talks to is the orchestrator. It is not replaced and not handed off; `team start` does not make a new orchestrator unless `--spawn` is given, and even then no window opens by itself. This is built on what the adoption spike found (Paseo 0.20.3: `paseo import` of a live opencode session works, the plugin bridge `paseo-managed-bridge` binds it and rebuilds its tool list on every turn) and on the adversarial review of that spike.

**Identity.** `team.json.orchestrator = { sessionId, agentId, serverId, adoptedAt }` is the only authority. A label (`orchestrator`) in metadata or an import label is a hint to find the team, never proof. Every tool exposure, tool call, task, hook, permission and route compares `{ sessionId, agentId, serverId }`; no orchestrator tool exists before that record is written. A `team.json` from before this change (no `orchestrator`) falls back to the member labelled `orchestrator`, for migration only. The team id is a UUID derived from the session id (UUIDv5), not the raw `ses_...` id, and the project name is a display field.

**Folders.** The workspace is `~/.agent-teams/projects/<id>`; state (`team.json`, `TEAM.md`, `tasks/`, `events.jsonl`, history) is `~/.agent-teams/teams/<id>/`. `~/.local/state/agent-teams` is read-only legacy; `team migrate` copies a team over. `team.json` is the source of truth and `TEAM.md` is generated from it.

**Why the session moves.** The bridge keys its bindings by the session's directory, and Paseo binds at the import's `--cwd`. With any other `--cwd` the import succeeds, nothing errors, and no tools ever arrive. So the session's directory and the import's `--cwd` must be the same folder, and the team's folder is the session's new folder. `session.move` is a model tool that takes effect at a safe boundary after the turn, so the adoption takes turns:

| Turn | What happens |
| --- | --- |
| 1 | The plain session asks for the template and the task, runs `team adopt [<template>] --task-file <f>`: it makes the folder and a pending record keyed by the session id, starts a detached helper (`team proceed <id>`, one per team: `helper.lock` in the team folder; log `activate.log`) and prints the folder (no import). The session calls `session.move` to the folder and ends its turn |
| 2 | The helper polls `opencode session export` until the session's directory is the folder and its turn is over (up to 10 minutes; on timeout it only logs), then does what `team adopt` run again would (idempotent; by hand it stays the fallback, and while the helper runs it says so and changes nothing): it ensures the team providers, creates the workspace, imports the session as `opencode-team` with `--cwd` = the folder, writes `team.json.orchestrator` and `TEAM.md`, checks the session, folder and identity and that the tools bind, then waits for idle, reloads the session and sends the request (`activate`). Nothing reloads or restarts the session from inside its own turn: a reload interrupts the running turn |
| 3 | The tools are there (a reopen of the session may be needed once). The same conversation proposes the team, the user says yes, `approve_team` |

`adopt` is transactional: it refuses `$HOME`, the cwd and temp folders (`--allow-dir` overrides), checks the provider before writing anything, never steals a bridge binding another daemon holds, and on failure removes only what that attempt made. Skipped `create.*` hooks (an import fires only `open.before`) are replaced by explicit steps in `adopt`: provider configuration, workspace, roster and `team.json`, with no pane for the orchestrator.

**Resume and end.** `team attach [<id>]` rebinds an existing team's session after a Paseo or opencode restart: it finds the agent by `team.json.orchestrator`, verifies the session, folder and identity, rebinds and checks that the tools arrive; "already imported" is not success on its own. `team end` retires the members, archives the workspace and unbinds, and the session is plain again; the folder and history stay.

**Permissions.** The user's own opencode rules plus the allowlist in 6.3.

**Notices.** `[permission]`, task events and automations go to `orchestrator.agentId`, so they land in the user's session. Paseo starts a turn at once for a message sent to an idle agent, even while the user types a draft, so for an adopted session notices are stored and delivered with the user's next message or the next `task_wait`, never as an interrupting turn. One exception, because otherwise an orchestrator that went idle never learns that its members finished: with `wakeOrchestrator: idle` (the default; `notify` shows a Paseo notification instead of a prompt, `off` neither) a finished, failed or asking task makes the plugin arm one timer for the team (20 s, so a burst is one prompt). When it fires and the session is idle (no turn, not in `task_wait`, its last turn over for 30 s, at least 60 s since the last wake) the task updates are queued as one prompt that begins `[task ...` (so the approval check never takes it for a yes) and says that nothing needs doing if the task updates do not need the orchestrator. If it is busy, the end of its turn arms the timer again; nothing polls, and nothing runs while nothing changed. What is pending is kept in `wake.json` in the team folder, so a restart of the daemon resumes it. A member that ends two turns in a row with a task open and no `task_update` (the second after the plugin's reminder) has the task set to `input-required` with its last words, which wakes the orchestrator the same way; it is never marked completed from them.

**One interactive writer.** The identity is the session, not the terminal. A second terminal that only views the session is fine; a second one that also sends messages races approvals and `approve_team`'s yes check. Use one. `adopt`, `attach` and `end` are serialized by team and idempotent.

**Limits.**
- *Dead daemon.* If the Paseo daemon is down while an adopted session is bound, the bridge's `context` hook throws on the session's turns (its compaction hook catches; the context hook does not). Recovering needs a change in Paseo's bridge (degrade to no Paseo tools plus a warning, and an unbind that works without the daemon). Not done here: `attach` and `end` degrade safely and say so, and the workaround is to start Paseo again. The CLI no longer hangs on a dead daemon: every command that connects is bounded (6.8).
- *Claude Code and Codex* keep the hand-off (`--spawn`). Their providers also have import code, but whether Paseo's tools and system prompt can be attached to a live user session was not tried. Extending the principle needs, for each: importing the live session, a tool path into it, and notices that land in it.
- *Reopen.* The adoption is tested with a second client on the session (the same server as the TUI), not an already open TUI with a typed draft. The supported contract is "tools arrive on the turn after the adoption, after a reopen if not".

### 6.8 Running it: timeouts, secrets, autostart, recovery

**Bounded calls.** The Paseo client's own `connect()` retries for ever when the daemon is down, so `adopt`, `attach`, `end` and `start --spawn` once hung. The CLI now connects without reconnecting and gives up after 8 seconds (`AGENT_TEAMS_CONNECT_TIMEOUT_MS`) with "cannot reach Paseo ... is the daemon running?"; each call afterwards has a limit of 20 seconds times 1 (a lookup), 6 (the import), 9 (starting a team) or 15 (ending one) (`AGENT_TEAMS_CALL_TIMEOUT_MS`), and a timeout names the call and says to check `paseo daemon status`. A client that stalls on close cannot delay the error. Code in `server/adopt/connect.ts`.

**Secrets.** Errors from Paseo, opencode and the network reach the CLI's output and a model's context, so `redactSecrets` (`server/shared/redact.ts`) masks, by shape, credentials in URLs, `Authorization` and `Bearer` values, `key=value` pairs for token, password, secret and key words, well-known token shapes and the configured `PASEO_PASSWORD`. A net, not a guarantee: callers still never put a secret in a message.

**Reporting.** The orchestrator reports outcomes only. The prompt says so (`REPORTING_RULES` in `server/team/prompt.ts`) and the plugin keeps what reaches it small: one-line completion notices, no retire notice unless a worktree was kept or tasks were canceled, `completed` results capped at 600 characters, and `task_wait` does not wake it when a worker moves to `working`.

**Autostart.** `agent-teams autostart install|uninstall|status` (macOS launchd, `io.github.benjixd.agent-teams.paseo`) runs a job at each login that looks at the daemon and the opencode server. It starts the daemon only when `paseo daemon status` says explicitly `stopped` (a status that times out or says anything else starts nothing), and the opencode server only when `opencode service status` promptly shows no running server (a running one is left alone even if it does not answer). If it started either, reopens each live team's orchestrator with `paseo agent reload` because the bridge loses its bindings on a restart. It never stops, restarts or moves a running one, and has no `KeepAlive` (Paseo has its own supervisor). Every step has a limit, and its log (`~/.agent-teams/logs/autostart.log`) is redacted.

**Recovery after a restart.** A restart of Paseo or opencode drops the bridge's bindings, so the orchestrator's team tools disappear. In order: bring both up, `paseo agent reload <orchestrator>` (the autostart job does this), then `team attach` (rebinds and verifies; 6.7). Tests never run `opencode service` commands: restarting that server takes every session down.

### 6.9 The project and the brief check (built 2026-12-17)

The terms are in [glossary.md](glossary.md). **The project** is the full context behind the team's work, its goals and the outcomes it expects. One per team, keyed by the team id: `Team.project = { context, goals: [{id, text, status?, doneAt?}], outcomes: [{id, text}], changes, updatedAt }` in `team.json` (`server/model/project.ts`), rendered as `PROJECT.md` beside `TEAM.md` on every save. Goal ids are `G<n>` and outcome ids `O<n>`, never reused. A goal is active until the orchestrator marks it done (`change: [{id, status: "done"}]`; `status: "active"` reopens it): a done goal stays in the record and in `PROJECT.md` (under "Done") and `HISTORY.md` gets a line, and `snapshot.json` carries every goal with its status (docs/snapshot.md). The orchestrator records it from the user's request before the first launch and changes it with `project_update` (`server/team/projectTool.ts`, orchestrator only, on the team-tool allowlist). The user and the orchestrator may both change goals and outcomes, so unlike `amend_team` no yes is checked; `changes` keeps the last 50 changes with the time and the reason. Members' prompts point at `PROJECT.md`; a remote member, which cannot read it, gets the goals and outcomes inline. Project history is `HISTORY.md`.

**The brief check** (`server/team/briefCheck.ts`, in `launch_member`'s tool, not in `launchMember`, so the plugin's own recovery launches are not checked). Only the text the orchestrator adds (`brief` or `briefFile`) is checked; the rest of the brief comes from the charter. It passes when it shares one meaningful word (4 or more letters, not a common word or a bare number, a plural `-s` dropped) with the project, the adoption request (`request.json`), the team's name, description, template, rules and repo, or any charter member's id, role, context or repo. A brief with no meaningful word passes. The aim is a brief meant for something else (a prompt sent to the wrong session), not a judgement of quality, so the match is deliberately loose. A refusal tells the orchestrator to drop the brief, or to record missing goals, or to ask the user. `unrelated: true` launches an unrelated brief only after the user's yes: `confirmedByUser` (6.3) needs an orchestrator message that names the member, then a yes as the user's latest message, after the adoption boundary and after the message that last confirmed one (`Team.briefConfirmedBy`). An unattended spawned orchestrator (the eval) skips the yes.

## 7. Module mapping

From the file list; not every file has been read, so treat the last column as a first cut.

| Folder (lines) | Outcome | Notes |
| --- | --- | --- |
| `terminal/` (2.9k) | **Stays** | Drop `AgentPanes`, `opencodeScreen`, `paneState` (agent states from the screen: Paseo knows them) and `caller` (identity from Paseo) |
| `mcp/` (2.0k) | **Stays, slimmed** | Keep the `io`, `panes`, `sessions` handlers; drop `agents`, `projects`, `orchestratorPane`, `workerGuard`, task and token tools; rewrite `instructions.ts` |
| `agents/` (2.1k) | **Replaced by Paseo** | `AgentLauncher`, `commandLine`, `opencodeApi`, `opencodeCaller`, `ModelSwitcher`, `BriefWatcher`, `agentSessions`. `brief.ts` and `approval.ts` move, rewritten |
| `a2a/` (2.8k) | **Mostly replaced** | HTTP server, JSON-RPC, SSE, daemon, client, keychain go unless A2A agents outside Paseo come back (D3), or remote members use option c (6.5). `stopHook*` → `agent.turn.after` |
| `tasks/` (2.0k) | **Moves** | `TaskService`, `TaskStore`, `TaskWaiter`, `UpdateBox`, `views`. `WorkerMonitor`, `paneTasks` → Paseo status and hooks |
| `projects/` (1.3k) | **Moves** | `Member.sessionId` becomes `serverId` + `agentId` plus an optional `paneSessionId` (6.6) |
| `teams/` (0.6k) | **Moves as is** | Pure code |
| `worktrees/` (0.6k) | **Moves, smaller (built, phase 5)** | `prepare` → Paseo worktrees (`server/worktrees/prepare.ts` names and creates them); retire checks, cleanup and `history` stay |
| `events/` (0.7k) | **Moves** | Push to the user via Paseo notifications |
| `auth/` (0.4k) | **Replaced** | Member tokens → Paseo agent identity. Expiring remote tokens stay only for option c (6.5) |
| `protocol/` (0.4k) | **Moves** | Drop `itermMeta` |
| `eval/` (0.7k) | **Moves** | |
| `skills/` | **Built (phase 7b)** | `iterm-spawn` stays in iterm-mcp, for shell panes only (D8). `iterm-fanout`, `iterm-project-status` and `iterm-project-teardown` (30.5 KB with iterm-spawn's 5.7) are replaced by three skills in `packages/plugin/skills/`: `team-start` (propose, approve, launch; the D9 adopt-and-continue text for a plain session), `team-status` (follow, message, retire) and `team-end`, 9.5 KB in all. `agent-teams skills install` links them into `~/.claude/skills` (opencode reads that folder too) and Codex's skills folder |
| `templates/` | **Move** | |

About 3.5k lines stay in iterm-mcp, about 6k move, and about 6k are replaced by Paseo.

## 8. Spikes before building

| # | Question | Pass means |
| --- | --- | --- |
| S1 | Can the plugin learn the opencode server URL and session id of a Paseo agent? Likely yes: the session id is in the agent's `runtimeInfo.sessionId` (Paseo `opencode-agent.ts:3639`), and with opencode 2.0.10 or later Paseo uses opencode's own background service from `~/.local/state/opencode/service.json` (Paseo `opencode/v2/service-selection.ts`), the server the opencode TUI connects to by default. Then the pane needs only `opencode --session <id>`; `PASEO_OPENCODE_SERVER_URL` pins a server explicitly | The pane's TUI shows the same session Paseo drives |
| S2 | Two clients on one opencode session: when the user types in the pane, does Paseo's timeline show the turn and fire `agent.turn.after`? What happens if Paseo sends a prompt while the user's turn runs? | Turn visible; second prompt queued, not lost |
| S3 | Are plugin `tools` delivered to opencode, Claude and Codex agents (`request.capabilities.tools`)? Paseo's opencode provider has `supportsNativePaseoTools` through its bridge (`opencode-agent.ts:1440`); Claude and Codex not yet checked | Tool calls arrive in `execute` with the right `agent`, for each provider |
| S4 | Does sending a prompt to a busy agent queue it, for each provider? | Queued in order |
| S5 | Can `agent.permission.before` answer opencode, Claude and Codex permission requests? | Allow and deny both work, for each provider |
| S6 | Can the plugin's server process run the iterm-mcp CLI (Paseo daemon on the Mac, as the user, with Automation permission for iTerm)? | Pane opens from a hook |
| S7 | An agent A's plugin creates on B through `hosts.client`: which plugins' `agent.open.before` run for it (B's only, as the docs imply)? Does A see its turns end? | B's hooks run; A gets the finish notification and can read the last message. **Result (2026-12-15, a second daemon on the same Mac): pass.** Only B's hooks ran; A saw the turns through `agents.ref(id).timeline.subscribe` on `hosts.client(B)`, which streams turn start and end, assistant messages and permission requests (phase 6 is built on it) |
| S8 | Can a plugin on B call a plugin RPC on A, through B's own connected host? (Decides option b in 6.5) | A typed call round-trips, with B's agent identity carried along. **Result (2026-12-15): no.** `PaseoApi` on B for A has no plugin RPC; the raw client has one but does not expose it. Option b needs an upstream change or a direct client (6.5) |
| S9 | Can Paseo create an opencode agent that runs a named opencode agent (`orchestrator`)? `paseo run` has `--model`, `--thinking` and a provider-specific `--mode`; check whether `--mode` (or the create call's equivalent) maps to opencode agents | The session runs as `orchestrator` with its model; otherwise `--model anthropic/claude-opus-5-5` with medium thinking takes effect |
| S10 | Can the plugin take Paseo's own agent tools from team members only, without the daemon-wide `tools.groups.orchestration=false`? Leads: the `tools` / `mcpServers` of `agent.open.before`, `config.toolPolicy`, the per-provider `paseoTools`, and denying the tools in `agent.permission.before` | A team member has the plugin's tools and not `create_agent`, a plain agent on the same daemon keeps them, for each provider |

## 9. Phases

0. **Spikes** S1 to S6, S9 and S10, on a throwaway plugin.
1. **iterm-mcp, additive:** `create_window`, `close_window`, pane groups, the CLI. Tag the last full release (`1.x`) before anything is removed.
2. **agent-teams, skeleton:** plugin with `teams/`, charter and TEAM.md ported; `team start`; the window-manager hooks. Proves: orchestrator plus manually created opencode workers, each with a live pane, and a Claude and a Codex worker without one.
3. **Tasks (built):** `tasks/` and `protocol/` ported; task tools via `defineAgentTool`; delivery and completion through Paseo for all three providers; `launch_member`; team tools auto-allowed in `agent.permission.before`; guess-game eval and token measure (`docs/evals.md` 2, 3, 6).
4. **Approvals and external rules (built):** `agent.permission.before` policy by mode, role and provider; per-provider setup that fails closed; the orchestrator's half; the `approve_team` gate; `[permission]` notices to the orchestrator (6.3).
5. **Retire and resume, worktrees (built):** a Paseo worktree per member (`worktree: true`); the retire policy on task completion with iterm-mcp's clean-and-pushed checks; `retire_member`, `resume_member`, `end_team` and `agent-teams team end`; archive-by-hand handling; `HISTORY.md` and worktree cleanup; `members_retired` and `npm run live:retire` (`docs/evals.md`).
6. **Remote members, option a (built):** S7 and S8 run; `host:` and `cwd:` on charter members and `launch_member`; a timeline watcher that completes tasks and applies the permission policy for members whose hooks run on another host; retire, resume and team end across hosts; worktrees on a host refused; `npm run live:remote` (`docs/spikes.md`, "A second daemon"). Option b is not available through the SDK (S8); option c when a remote worker needs to send tasks.
7. **iterm-mcp 2.0 and the skills.**
   - **7b, skills (built):** `team-start`, `team-status` and `team-end` replace the three iterm skills; `agent-teams skills install|remove`; a proposed `orchestrator.md` body (`docs/orchestrator-agent.md`) and the same routing rules in the team orchestrator's prompt (`ROUTING_RULES`); the plugin's `dryRun` setting; the routing eval ported (`npm run eval:routing`, `docs/evals.md` 1, results in `docs/results/`). The D8 `iterm-spawn` text for iterm-mcp 2.0 is in `packages/plugin/eval/routing/fixtures/iterm-spawn/SKILL.md`.
   - **7a, iterm-mcp 2.0 (built):** the moved and replaced code is deleted and the docs, skills and instructions are slimmed (iterm-mcp #90, tagged `v2.0.0`). A later change (iterm-mcp #91, with agent-teams #15) makes `pane open` refuse a pane titled `orchestrator` unless `--spawn` is passed, which only `team start --spawn` does.

## 10. Decisions for the user

| # | Decision | Recommendation |
| --- | --- | --- |
| D1 | Shape of the orchestration layer | A Paseo plugin in `BenjixD/agent-teams`, over a separate service using `@getpaseo/client`: hooks and agent tools come with identity and lifecycle built in |
| D2 | Who opens panes | The user, by clicking a member in the sidebar (5.2, changed 2026-12-18): the plugin serves it (`team.pane`); the orchestrator keeps the pane tools for ad-hoc layout |
| D3 | Remote members | Paseo agents on other machines: option a is built (6.5: members identified by `serverId` plus `agentId`, one task writer, tasks answered with the final message). Option b is blocked on Paseo (S8); option c is the way to task tools. Agents outside Paseo over A2A HTTP: defer, keeping the A2A types so it can come back |
| D4 | Does iterm-mcp know about Paseo? | No: it stays a generic iTerm shim with a CLI |
| D5 | Claude and Codex members | Decided 2026-12-14: full members (orchestrator or worker) on Paseo from the start; no pane for now. Panes later per 5.1 (Claude: stream pane; Codex: `codex --remote`) |
| D6 | Existing iterm-mcp users | Tag and freeze `1.x`; `2.0` is the shim |
| D7 | Where templates live (6.6) | Built (changed from the first plan): the four built-in templates are files in the repo (`packages/plugin/templates/`), embedded in the plugin; `~/.config/agent-teams/templates/` (`$XDG_CONFIG_HOME` honoured; the plugin's `templatesFolder` setting overrides it) holds the user's own and overrides a built-in of the same name; `agent-teams templates list|show|copy` reads and copies them, and the plugin writes `INDEX.md` there for the orchestrator. Nothing is copied from `~/.config/iterm-mcp/templates/` automatically |
| D8 | `iterm-spawn` after iterm-mcp 2.0 | Decided 2026-12-14: shell panes only (dev servers, logs). `launch_agents` leaves iterm-mcp, so any request for an agent worker goes to agent-teams; the skill's description says so |
| D9 | A plain session (no team) asked to "start some sessions" | Decided 2026-12-15 (replaces 2026-12-14): the session becomes the orchestrator. It asks for the template and the task, runs `team adopt`, moves itself to the team's folder and continues there as the orchestrator (6.7); one extra message or reopen is acceptable. `team start --spawn` (a new orchestrator, the user's session stays plain) is for unattended and eval runs, Claude Code and Codex, and sessions that cannot be adopted. A plain session does not fall back to subagents for work that needs workers |
