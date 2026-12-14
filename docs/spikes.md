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

## S7: agents on a connected host

Needs a second machine with Paseo (B), saved on this daemon: `paseo host add 'ssh://user@B' --label B`. Install the spike plugin on B too, so its log shows which hooks run there.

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

## Results

| # | Date | Paseo / opencode versions | Result | Notes |
| --- | --- | --- | --- | --- |
| S1 | | | | |
| S2 | | | | |
| S3 | | | | |
| S4 | | | | |
| S5 | | | | |
| S6 | | | | |
| S7 | | | | |
| S8 | | | | |
| S9 | | | | |
