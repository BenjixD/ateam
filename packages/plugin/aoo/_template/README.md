# my-watcher: your own always-on definition

`aoo.json` says what `ateam aoo install my-watcher` adds to the machine, from a fixed list of steps (a definition is data: it cannot
run a command of its own). Edit it, then check it:

    ateam aoo available                    # your definition is listed, or the problem with it is
    ateam aoo install my-watcher --dry-run # the plan: what would be added, what is already there

Fields: `name` (the folder's name), `description`, `requires` (other definitions, installed first), `settings` (values the user gives with
`--set key=value`; a `list` is comma separated), `steps`, and `next` (what to tell the user when a step waits for a team).

Steps: `launchd` (the watchdog job), `gate` (`pr`: the PR gate), `always-on` (marks `--team` always-on, with a budget; `"compact": false` or `"compactAt": <tokens>` change compaction at idle), `team-file` (writes a
file in the team's folder; `"{{name}}"` is a setting; a file that is there is left alone), `template` (copies a `.md` of this folder to your
templates folder, so `team start <name>` finds it). `schedule` (a name, a `cron`, an optional `timezone` and a `prompt`: install creates it in Paseo aimed at the team's orchestrator, uninstall deletes it; `"cron": "{{setting}}", "optIn": true` makes it exist only when the user gives that setting; `aoo status` shows its cron, next run and cost a day).

See the plugin's `aoo/README.md` for the whole picture.

You add nothing for the plugin's shared always-on jobs (the daily budget, the missed-run catch-up): a team the `always-on` step marks gets them
all, yours included.
