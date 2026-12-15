# Spikes

Before building agent-teams, nine questions about Paseo need answers (design section 8). The throwaway plugin in [`spikes/plugin/`](../spikes/plugin) logs what it sees to `~/.agent-teams-spike/log.jsonl` and gives agents `spike_*` tools. Each spike below says what to do and what to look for. Record the result in the table at the end.

Written against Paseo 0.20.3 (the plugin's pinned `@getpaseo/plugin`; Paseo's source was read at 0.21.1). The plugin uses no API newer than 0.20.3.

## Setup (once, on the Mac)

You need Paseo, iTerm2 and opencode 2.0.10 or later (`opencode --version`).

1. **Plugins switch.** Plugins are trusted code with no sandbox: the spike plugin's server code runs with your user's files, processes and network. Run `paseo daemon status --json`, open `<home>/config.json`, and check the root `pluginsEnabled`. If it is missing or `false` and you accept that, set it to `true` and run `paseo reload --json`.
2. **Install:**
   ```bash
   cd spikes/plugin
   npm install
   npm run typecheck
   paseo plugin install "$PWD"
   paseo plugin ls            # agent-teams-spike should reach `running`
   ```
3. **Config** (read on every use, no reload needed): `~/.agent-teams-spike/config.json`
   ```json
   { "permissions": "observe", "openPanes": false, "paneCommand": "opencode --session {sessionId}" }
   ```
4. **Watch:** `tail -f ~/.agent-teams-spike/log.jsonl` in a spare terminal. `paseo plugin logs agent-teams-spike` shows the same lines and any crash.

After editing the plugin: `npm run typecheck && paseo plugin reload agent-teams-spike`. To remove it: `paseo plugin remove agent-teams-spike`.

## S3: do plugin tools reach opencode, Claude and Codex agents? (do this first)

1. Create an opencode agent in Paseo. Ask it: "Call spike_whoami."
2. Log: `S3 agent.open.before` with `provider: opencode…` and `requestKeys`; then `S3 tool.called` with the agent's id.

3. Repeat with a Claude agent and a Codex agent (`provider: claude…`, `provider: codex…`).

**Pass:** the tool runs and reports the agent's own id, for all three providers. **Also note:** whether it works with Paseo's own agent tools (Settings, orchestration) turned off, since the design keeps those off.

## S1: can a pane show the same opencode session?

Expectation from the source: the session id is `runtimeInfo.sessionId`, and with opencode 2.0.10+ Paseo uses opencode's background service (`~/.local/state/opencode/service.json`), the server the TUI uses by default.

1. Ask the agent from S3: "Call spike_runtime." Log: `S1 runtime` with `runtimeInfo.sessionId`.
2. In iTerm, in the agent's working directory: `opencode --session <sessionId>`.
3. Send the agent a message from Paseo.

**Pass:** the TUI shows the conversation and the new turn as it happens. **If it opens an empty session:** Paseo is running its own server. Check whether `~/.local/state/opencode/service.json` exists (start opencode's background service if not), or find the server Paseo started (`ps aux | grep "opencode serve"`) and try `opencode --server http://127.0.0.1:<port> --session <sessionId>`; then try pinning one server for both with `PASEO_OPENCODE_SERVER_URL` in the opencode provider's `env`.

## S6: can the plugin open and close iTerm windows?

1. Set `"openPanes": true` in the config.
2. Create a new opencode agent. The first time, macOS asks whether the Paseo daemon may control iTerm: allow it.
3. Log: `S1 session`, then `S6 window.opened` with a window id. A window opens running the `paneCommand`.
4. Archive the agent. Log: `S6 window.closed`; the window closes.

**Pass:** both. **If `window.error`** mentions "not allowed to send Apple events": System Settings, Privacy & Security, Automation, allow the daemon's process to control iTerm.

## S2: does typing in the pane reach Paseo?

With the window from S6 (or the manual pane from S1):

1. Type a message in the opencode TUI and let it answer.
2. Log: `S2 agent.turn.before`, then `S2 agent.turn.after` whose `items` include a `user_message` with your text.
3. Check Paseo's app shows that turn in the agent's conversation.
4. Start a long task from the pane, and while it runs send a message to the same agent from Paseo.

**Pass:** steps 2 and 3 show the pane's turn; in step 4 the Paseo message waits and runs after, not lost and not interleaved.

## S4: are prompts to a busy agent queued?

1. Two opencode agents, A and B. Give B a long task.
2. Ask A: "Call spike_send with to `<B's id>`, text `say the number`, count 3." Log: `S4 sent` three times with `statusBefore`.

3. Repeat with B as a Claude agent, then as a Codex agent.

**Pass:** B's conversation shows messages 1, 2 and 3 in order after its task, each answered (or deliberately merged: note which), for all three providers.

## S5: can the plugin answer permission requests?

1. Make opencode ask before something: for example its `permission` config set to `ask` for `bash`. Set `"permissions": "deny"`.
2. Ask the agent to run `ls`. Log: `S5 agent.permission.before`, `S5 answered` (deny), `S5 agent.permission.after`. The agent reports it was denied.
3. Set `"permissions": "allow"` and repeat: the command runs.
4. Repeat steps 2 and 3 with a Claude agent and a Codex agent, each in a mode that asks before running commands.

**Pass:** both answers take effect without anyone clicking, for all three providers. **Note:** whether opencode's own prompt also appears in the pane, and what happens if you answer there first.

## A second daemon (B) on the same Mac, for S7, S8 and phase 6

This is the setup the phase 6 spikes and the live check ran on, written so that it can be redone with a real second machine. `paseo` talks to the daemon in `~/.paseo` unless `--home` says otherwise.

**On B** (a second daemon with its own home; the daemon on the Mac is A):

```bash
paseo daemon config set daemon.listen 127.0.0.1:6768 --home ~/.paseo-remote     # A listens on 6767
paseo daemon config set daemon.relay.enabled false --home ~/.paseo-remote
paseo daemon start --home ~/.paseo-remote --timeout 120
paseo daemon status --home ~/.paseo-remote       # note the serverId
paseo provider ls --home ~/.paseo-remote         # claude, codex and opencode must be `available` (right after the start they may say `loading`)
```

Phase 6 needs no plugin on B: the plugin on A makes everything it needs through A's connection (it adds the `opencode-team`, `claude-team` and `codex-team` providers to B's config itself, and fails the launch if it cannot). For S7 and S8 only, also run `paseo plugin install "$PWD" --home ~/.paseo-remote` in `spikes/plugin`.

**On A** (the only change to A's configuration is the host link):

```bash
paseo host add 127.0.0.1:6768 --label remote-b --meta purpose=phase6-test
paseo host ls                                     # remote-b: online, with B's serverId
```

For S8 only, the reverse link, on B: `paseo host add 127.0.0.1:6767 --home ~/.paseo-remote --label a-main`.

**With a real second machine** change the connection: `paseo host add 'ssh://user@B' --label B` (A reaches B over SSH), or a relay pairing URL from B (`paseo daemon pair --home ...` on B shows it). Paseo and the three providers must be installed and logged in on B as B's own user, and the `cwd` you give `launch_member` must exist on B. Nothing else in the plugin changes: it only uses the label or server id of a host that `paseo host ls` shows online.

**Teardown:** `paseo daemon stop --home ~/.paseo-remote`, `rm -rf ~/.paseo-remote`, `paseo host rm <registration id>` (the id is in `paseo host ls`; the entry can take a moment to disappear, so run `paseo host ls` again). Agents and workspaces made on B (`paseo ls -a --home ~/.paseo-remote`, `paseo workspace ls --home ~/.paseo-remote`) go with the home folder, or archive them first.

**What is odd about two daemons on one Mac**

- **The opencode background service is shared.** Both daemons use opencode's own service from `~/.local/state/opencode/service.json` (S1), so A's and B's opencode agents are sessions of one opencode server. Nothing in the tests depends on that, but it means B's opencode agents are not isolated from A's.
- **Home and auth are shared.** B runs as the same user, so `~/.claude`, `~/.codex`, `~/.config/opencode` and `~/.agent-teams-spike/` (the spike plugin's log) are the same files as A's. Two plugins on two daemons wrote to one `log.jsonl`: the agent id and `paseo plugin logs <id> --home ...` say which daemon logged a line.
- **Ports.** A is on 6767 and B on 6768, both on loopback; relay is off on B.
- **iTerm.** Panes are opened by the plugin on A for A's agents only. A remote member has no pane, so B never touches iTerm. `eval/live/remote.ts` checks that only the panes of A's members exist.
- **A filesystem in common.** `cwd` on B is a folder on the same disk. A path typo that points at A's folder still works here and would not on a real machine, so the live check gives B a folder A's team never uses.

**What a B on the same machine does not prove**

- **Network.** Everything went over loopback WebSockets. Latency, a dropped link, a reconnect in the middle of a turn, and the host going `offline` while a member runs were not exercised (the watcher handles `subscription_restored` and `error`; unit tests only).
- **Relay or SSH.** Direct TCP only. A host reached over SSH or relay may behave differently (the timeline subscription, `hosts.client` lifetime, time to connect).
- **A different filesystem.** `cwd` and the team's files: the member cannot read `TEAM.md` (it is on A), which the design assumes and a same-disk B would hide. The prompt carries the rules, so it is not needed.
- **Auth.** B's providers were logged in with A's credentials. A real B needs its own logins, and a host that A saved with a token that expires was not tried.
- **Real clocks.** The watcher compares A's clock with the time a task was written (both A's), so skew between machines does not matter here, but this was not tried with a skewed B.

## S7: agents on a connected host

Needs a second Paseo daemon (B), saved on this one: a real machine (`paseo host add 'ssh://user@B' --label B`), or a second daemon on the same Mac (next section; this is how S7 and S8 were run). Install the spike plugin on B too, so its log shows which hooks run there.

1. Ask an agent on the Mac: "Call spike_hosts", then "Call spike_remote_run with serverId `<B>`, provider `opencode/<model>`, cwd `<a folder on B>`, prompt `say hi`."
2. Mac log: `S7 remote.created`, `S7 remote.finished`. B's log: `S3 agent.open.before` and the turn hooks for the new agent.

**Pass:** the run finishes and the Mac gets the result. **Record:** which host's hooks ran (the design expects B's only), and whether the Mac's `agent.turn.after` fired for the remote agent (expected: no).

## S8: can a plugin on B reach a plugin on the Mac?

1. On B, save the Mac as a connected host (the reverse of S7).
2. Ask an agent on B: "Call spike_remote_api with serverId `<the Mac>`."
3. Read the API groups it lists, and look for anything that reaches the Mac's plugins (plugin RPCs, subscriptions). Also check Paseo's docs at the version you run.

**Pass:** a documented way for plugin code on B to call a plugin RPC on the Mac. **If none:** option b in design 6.5 needs an upstream change, and remote members that send tasks use option c.

## S9: can Paseo start the orchestrator as a named opencode agent?

The orchestrator should run as the opencode agent `orchestrator` (`~/.config/opencode/agents/orchestrator.md`, model `anthropic/claude-opus-5-5#medium`), not `build` (design 6.1).

1. `paseo run --no-wait --provider opencode --mode orchestrator --title s9 "Which opencode agent and model are you running as?"`
2. `paseo inspect <id>`, and open the session in the TUI (`opencode --session <sessionId>`): check the agent and model it shows.
3. If `--mode` is rejected or ignored, try `--model anthropic/claude-opus-5-5 --thinking medium` instead and check the same way. Also look at what the plugin's agent-create call accepts for opencode (an agent or mode field).

**Pass:** the session runs as `orchestrator` on Opus at medium effort. **Record:** which flag or field worked, or that only the model fallback did.

## S10: can the plugin take Paseo's own agent tools from team members only?

`team start` used to set `daemon.tools.groups.orchestration=false`, which also removes `create_agent`, `send_agent_prompt` and the rest from every agent that is not on a team, and nothing turns it back on. Find a per-agent way, with `tools.groups.orchestration=true` on the daemon.

Leads from the Paseo 0.20.3 source: (a) `agent.open.before`'s `tools` and `mcpServers` (they start empty for each plugin and hold only that plugin's additions, so they cannot filter built-ins; a plugin tool or server named like a Paseo one fails the open); (b) `config.toolPolicy` in `agent.create.before` (its only field is `preapproved`, a list of MCP tools to approve in advance, so it cannot remove a tool); (c) the per-provider `providers.<id>.paseoTools` (`enabled`, `disabledTools`) in the daemon config: not per agent, but a provider id can be a profile (`extends`) of a built-in provider; (d) `agent.permission.before` denying the tools (opencode raises no permission request for MCP tools, S3).

1. Add `opencode-team`, `claude-team` and `codex-team` as profiles that `extend` the built-ins with `paseoTools.disabledTools` set to the orchestration group's 31 tools.
2. Run one agent on each team provider and one on each plain provider, with `orchestration=true`. Ask each to call `list_agents` and `spike_whoami` on the `paseo` MCP server and say which are missing.
3. Check that `paseoTools: { enabled: false }` also removes the plugin's tools (then it cannot be used).
4. Switch the plugin to create members on the team providers (`agent.create.before`), start a team, and repeat step 2 for the orchestrator, hand-made members and plain agents. Check `approve_team` still reaches the orchestrator, and the pane and the roster still work.

**Pass:** on all three providers, a team member has the plugin's tools and not `create_agent` and friends, and a plain agent on the same daemon keeps them.

## Results

| # | Date | Paseo / opencode versions | Result | Notes |
| --- | --- | --- | --- | --- |
| S1 | 2026-12-14 | Paseo 0.20.3 / opencode v2.5.1 | **Pass** | `runtimeInfo.sessionId` is set by `agent.create.after` (first poll). Paseo and the TUI share opencode's background service (`~/.local/state/opencode/service.json`; no separate `opencode serve`), so `opencode --session <id>` alone showed the same conversation and a Paseo-sent turn appeared live. `opencode session list` also lists Paseo-created sessions. No `--server`, no `PASEO_OPENCODE_SERVER_URL` needed. |
| S2 | 2026-12-14 | Paseo 0.20.3 / opencode v2.5.1 | **Partial** | Steps 1 to 3 pass: a turn typed in the pane fires `agent.turn.before/after` with a `user_message` item and shows in `paseo logs` (checked in the CLI timeline, not the Paseo app). Step 4 **fails with Paseo's default send**: a prompt from a non-agent sender (`paseo send`, or `ref.send(text)` with no options) defaults to *interrupt*; it cancelled the pane's running turn (`outcome: canceled, "OpenCode interrupted execution"`) and ran instead. With `paseo send --behavior queue` (API: `activeTurnBehavior: "queue"`) the Paseo message waited for the pane's turn to finish and ran after it (pass). Design 5.3 / 6.2: anything the plugin sends to a worker must set `queue` (or `steer`), or it kills the user's own turn. |
| S3 | 2026-12-14 | Paseo 0.20.3 / opencode v2.5.1 / Claude Code 2.1.346 / Codex 0.177.4 | **Pass** (opencode, Claude, Codex) | `agent.open.before` fires for all three (`request` keys: agentId, workspaceId, provider, cwd, reason, purpose, title, background, labels, metadata, tools, env, mcpServers); `execute` got `agent.id` equal to the agent's own id for each. Tools arrive through Paseo's `paseo` MCP server (`paseo_spike_whoami` / `mcp__paseo__spike_whoami` / `paseo.spike_whoami`). Claude and Codex raise a permission request (MCP approval) for every plugin-tool call in their default modes; opencode does not. **Paseo's own agent tools are ON by default in 0.20.3** (design 3 says off; `daemon.tools.groups.orchestration` defaults to `true`). `daemon.tools.groups.orchestration=false` removes `create_agent`, `send_agent_prompt` etc. and plugin tools still arrive (checked opencode and Claude). `daemon.mcp.injectIntoAgents=false` (legacy for `tools.enabled=false`) removes plugin tools too, for all three providers. Schedule and change-request groups stay on unless switched off too. |
| S4 | 2026-12-14 | Paseo 0.20.3 / opencode v2.5.1 / Claude Code 2.1.346 / Codex 0.177.4 | **Pass with a fix** (opencode, Claude, Codex) | As written (`ref.send(text)`, no options) **fails for opencode**: each message interrupted the previous turn; the long task and messages 1 and 2 were cancelled, only message 3 was answered. Cause: non-agent default is *interrupt* (`SendMessageOptions.activeTurnBehavior`). Spike fixed to pass `{ activeTurnBehavior: "queue", sourceAgentId: agent.id }`. With it, `statusBefore` was `running` for every send and: **opencode**: long task finished, then messages 1 to 3 arrived in order and were answered **once (merged into one turn)**; **Claude**: queued behind the running turn, delivered in order, three `ack` replies; **Codex**: queued, delivered in order, answered **once (merged)**. Queued messages show in the timeline as `[Message received] <sender title>` entries, not `user_message`. Claude refused the foreground `sleep 40` and ran it in the background, so its "busy" window was short, but all three sends saw `running`. Paseo's CLI: `paseo send --behavior queue|steer|interrupt` (agent senders default to steer, people to interrupt). |
| S5 | 2026-12-14 | Paseo 0.20.3 / opencode v2.5.1 / Claude Code 2.1.346 / Codex 0.177.4 | **Pass** (opencode, Claude, Codex) | Allow and deny both took effect with no click, each provider (`agent.permission.before` → `respondToPermission`, then `agent.permission.after` with the resolution; the agent reported the denial / ran the command). Request names: opencode `shell`; Claude `Bash`; Codex `CodexBash` (id `permission-exec-…`) and `paseo.<tool>` for MCP approvals. Setup notes: opencode needed `permission.bash=ask`, set in a project `opencode.json` in the scratch cwd (the global file was not touched). Claude `default` mode does not ask for `ls`, and Codex `auto` runs sandboxed commands without asking, so the test used `curl` (Claude) and an out-of-workspace `touch` that needs escalation (Codex). Codex's `full-access` mode is refused by this account's enterprise requirements (`DangerFullAccess not in allowed set`). **opencode pane:** the TUI also shows its own `Permission required` prompt (Allow once / Always allow / Reject); the user answered it there first with "Always allow", Paseo's request resolved and `agent.permission.after` fired with `allow`; the "always" rule persisted, so later runs did not ask. The plugin answers in about 2 ms, so with a policy set the pane prompt is seldom seen. |
| S6 | 2026-12-14 | Paseo 0.20.3 / opencode v2.5.1 | **Pass** | `openPanes: true` → `S1 session`, `S6 window.opened` (iTerm window id) with `opencode --session <id>` running; archiving the agent logged `S6 window.closed` and the user confirmed the window closed (two windows tried). No `window.error`, no Automation fix needed. Caveat: after `close`, iTerm's AppleScript still listed the window id for a while as an empty window (no sessions), so look at sessions, not the window list, to check a close. |
| S7 | 2026-12-15 | Paseo 0.20.3 / opencode v2.5.1; B a second daemon on the same Mac (see above) | **Pass** | An agent on A called `spike_remote_run`: `hosts.client(B)` created an opencode agent on B and ran a turn; A got the final text through `run` / `waitForFinish`. **Only B's plugin hooks fired for it** (`agent.open.before`, create, turn before/after, archive; logged by the spike plugin on B); A's plugin saw none of them. So B's hooks stay on B, as the docs say: A's plugin cannot add a prompt or tools to a remote agent, and cannot learn of its turns from hooks. **What A can do instead** (checked with a standalone client and then in the plugin): `hosts.client(B)` returns a full `PaseoApi`. `workspaces.create` and `agents.create` work (a plain `agents.create({config, cwd, title, metadata})` also makes the workspace on B); `agents.ref(id).timeline.subscribe(handler)` streams `turn_started`, `user_message`, `tool_call`, `assistant_message` chunks and `turn_completed` / `turn_failed` / `turn_canceled` live, and `permission_requested`; `send`, `archive`, `respondToPermission` work. `ref.subscribe` does not (it needs an owned `agents.list({subscribe})` observation), and `timeline.subscribe` has to be awaited (`ready`) before the first prompt so that no event is missed. The client outlives the hook or tool call that made it. A message to an archived remote agent unarchives it, and a subscription can be made on an archived agent. |
| S8 | 2026-12-15 | Paseo 0.20.3; B linked back to A | **Not passed through the SDK** | With A saved on B, `spike_remote_api` (run by an agent on B) lists what a plugin on B gets for A: `dispose`, `hosts` (`list`, `observe`, `add`, `update`, `remove`, `client`), `observeEvents`, `terminals`, `projects`, `workspaces`, `agents`, `providers`, `config`. **There is no plugin RPC** and nothing that reaches A's plugin; Paseo's docs at 0.20.3 say the same. The raw `DaemonClient` has `invokePluginRpc(pluginId, method, input)`, but `PaseoApi` and `hosts.client` do not expose it. A plugin on B could open its own client to A (`createPaseoClient({url})`), which needs A's address and credentials in B's plugin settings: possible, not what the host link is for. **Option b is therefore not cheap** (design 6.5); phase 6 builds option a only. The link back is not needed for option a and was removed. |
| S9 | 2026-12-14 | Paseo 0.20.3 / opencode v2.5.1 | **Pass**, with all three flags | `--mode orchestrator` selects the opencode agent (`opencode session export`: `agent: orchestrator`), but **the agent's own `model:` is not used**: without `--model` Paseo picked its default (`openai/gpt-6.3-astra-healthcare`, variant `default`; that run errored with `credit_balance_exhausted`). `paseo run --provider opencode --mode orchestrator --model anthropic/claude-opus-5-5 --thinking medium` gave agent `orchestrator`, model `anthropic/claude-opus-5-5`, variant `medium` (session export) and the user confirmed the TUI footer showed Orchestrator, Opus 5.5, medium. So team start must pass mode, model and thinking; the `orchestrator.md` front matter does not carry the model through Paseo. `paseo provider ls` lists the agent as a mode (`Build, Plan, orchestrator`). |
| S10 | 2026-12-14 | Paseo 0.20.3 / opencode v2.5.1 / Claude Code 2.1.346 / Codex 0.177.4 | **Pass** (opencode, Claude, Codex), with a team provider per base provider | Leads (a), (b) and (d) are out: (a) `request.tools` / `mcpServers` hold only the plugin's own additions, and a name that collides with a Paseo tool or server fails the open; (b) `toolPolicy` only has `preapproved`; (d) not needed (not tried). **(c) works**: a provider profile with `paseoTools.disabledTools` = the 31 orchestration tools. With `orchestration=true`: `opencode-team`, `claude-team` and `codex-team` agents report `list_agents: tool not available` and `spike_whoami: ok`; plain `opencode`, `claude` and `codex` agents report both ok. `paseoTools.enabled=false` removes the plugin's tools too (opencode agent saw none of them), so the list has to name tools. Through the plugin: the orchestrator (`opencode-team/anthropic/claude-opus-5-5`, mode, model and thinking kept) called `approve_team`; hand-made opencode, Claude and Codex members in the team workspace were switched to their team provider and had no `list_agents`; plain agents in a separate directory kept it. Roster records the base provider (`opencode`), the pane opens for `opencode-team`, none for Claude or Codex. Costs: three extra providers in the daemon config and in Paseo's provider list (`opencode (team)`, ...), and the tool list is Paseo 0.20.3's (a tool added to the group later must be added to `ORCHESTRATION_TOOLS`). |
