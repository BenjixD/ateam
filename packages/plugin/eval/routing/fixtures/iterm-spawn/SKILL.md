---
name: iterm-spawn
description: Open a plain shell pane in iTerm for a long-running command the user wants to watch: a dev server, a log tail, a watcher. Shell panes only: any request for an agent worker (another session, helper or agent that does a task itself) goes to agent-teams (`team-start`), not here.
argument-hint: "[command] [directory]"
---

# Open a shell pane

For a command, not an agent. If the user wants another Claude Code, opencode or Codex session to do work, stop and use `team-start`.

1. Work out the command and its directory (ask if unclear).
2. `create_session` (`workers: 1`, `location: "tab"` or the default placement), then `write_to_terminal` to `cd` and run the command.
3. Report the session id and where it is. Read output with `read_terminal_output` only when asked.
