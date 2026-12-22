# my-watcher: your own always-on definition

`aoo.json` says what `agent-teams aoo install my-watcher` adds to the machine, from a fixed list of steps (a definition is data: it cannot
run a command of its own). Edit it, then check it:

    agent-teams aoo available                    # your definition is listed, or the problem with it is
    agent-teams aoo install my-watcher --dry-run # the plan: what would be added, what is already there

Fields: `name` (the folder's name), `description`, `requires` (other definitions, installed first), `settings` (values the user gives with
`--set key=value`; a `list` is comma separated), `steps`, and `next` (what to tell the user when a step waits for a team).

Steps: `launchd` (the watchdog job), `gate` (`pr`: the PR gate), `always-on` (marks `--team` always-on, with a budget; `"compact": false` or `"compactAt": <tokens>` change compaction at idle), `team-file` (writes a
file in the team's folder; `"{{name}}"` is a setting; a file that is there is left alone), `template` (copies a `.md` of this folder to your
templates folder, so `team start <name>` finds it).

See the plugin's `aoo/README.md` for the whole picture.

You add nothing for the plugin's shared always-on jobs (the daily budget, the missed-run catch-up): a team the `always-on` step marks gets them
all, yours included.
