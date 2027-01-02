#!/usr/bin/env node
// A-team CLI (`ateam`; `agent-teams` is an alias): `ateam team start [<template>]` and `ateam team end [<team>]`. Paseo 0.20.3 has no plugin CLI
// commands, so this talks to the daemon through the SDK; the plugin (installed in the daemon) does the rest: `start` from its
// hooks, `end` as an RPC it serves.
import { createPaseoClient } from '@getpaseo/client';
import { readFileSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { describeEnd, endTeamViaDaemon } from '../server/team/endClient';
import { describePane, openPaneViaDaemon } from '../server/team/paneClient';
import { DEFAULT_REVIEW_CONFIG, loadReviewConfig } from '../server/team/reviewConfig';
import { describeReviewLevel } from '../server/team/reviewLevel';
import { prMerge } from '../server/team/prMerge';
import { describeApproval, setApprovalViaDaemon } from '../server/team/approvalClient';
import { APPROVAL_MODES, readApproval } from '../server/model';
import { runAdopt, runActivate, runAttach, runMigrate, runProceed, runRehome, runUnbind, unbindAfterEnd, type CliResult } from '../server/adopt/command';
import { autoTakeover, runTakeover } from '../server/adopt/takeoverCommand';
import { SESSION_ID } from '../server/adopt/ids';
import { callTimeoutMs, closeQuietly, connectTimeoutMs, connectWithin, withDeadline } from '../server/adopt/connect';
import { checkProjectDir } from '../server/adopt/dirs';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { projectDir, safeMessage, slugify } from '../server/shared';
import { runTemplates } from '../server/teams/command';
import { startTeam, type OrchestratorProvider } from '../server/team/start';
import { AOO_ACTIONS, type AooAction, runAoo } from '../server/aoo/command';
import { alwaysOnEndRefusal, isAlwaysOn, shellArg } from '../server/team/alwaysOn';
import { TeamStore } from '../server/team/store';
import { runProjectTidy } from '../server/team/tidy';
import { createInterface } from 'node:readline/promises';
import { teamsDir } from '../server/shared';
import { readAllowedModels } from '../server/models';
import { MODELS_ACTIONS, runModels, type ModelsAction } from '../server/models/command';
import { ACTIONS, type AutostartAction, runAutostartCommand } from '../server/autostart/command';
import { agentsDirOf, defaultBinDir, installAgent, onPath, removeAgent } from '../server/agent/install';
import { describeResults, installSkills, removeSkills, SKILL_TARGETS, skillsDirOf, type SkillTarget } from '../server/skills/install';

const USAGE = `A-team: \`ateam\` (\`agent-teams\` is an alias for it).

Usage: ateam team adopt [<template>] [options]     (the session you are in becomes the orchestrator)
       ateam team attach [<team id>] [--session <ses_...>] [--recover] [--url <ws-url>] [--json]
       ateam team rehome <team id> [--session <ses_...>] [--url <ws-url>] [--json]
       ateam team start [<template>] [--spawn] [options]
       ateam team end [<team>] [--yes] [--url <ws-url>] [--json]
       ateam team pane <team> <member> [--url <ws-url>] [--json]
       ateam team approval <team> <supervised|manual> [--url <ws-url>] [--json]     (only a stricter mode: widening goes through the orchestrator)
       ateam pr-merge <owner/repo> <n> [--squash|--merge|--rebase] [--delete-branch]     (merges a PR; if gh refuses because it is in a stack, merges through merge-async instead)
       ateam review-level [--team <team>] [--config <file>] [--json] | --print-default     (the fast lane: how many reviewers a PR needs, none / one / both; reads a diff on stdin: gh pr diff <n> | ateam review-level)
       ateam project tidy [--check] [--dry-run] [--team <team>] [--keep <G7,G19>] [--keep-days <n>] [--keep-changes <n>] [--json]     (the regular cleanup of a project: finished goals' reports, specs, outcomes and memory)
       ateam aoo list|status|pause|resume|attach|enable|disable [<team>] [--budget <dollars>] [--budget-counts all|autonomous] [--json]
       ateam aoo available|new <name>|install <name>|uninstall <name> [--team <team>] [--set <key=value>] [--yes] [--dry-run] [--json]
       ateam team migrate <team id> | --all [--dry-run] [--json]
       ateam skills install|remove [--for claude,opencode,codex|all] [--dir <skills folder>] [--copy] [--force] [--replace-iterm] [--dry-run]
       ateam agent install|remove [--dir <agents folder>] [--bin <folder>] [--no-bin] [--copy] [--force] [--dry-run]
       ateam autostart install|uninstall|status [--dry-run] [--json]
       ateam templates list|show <name>|copy <name> [--to <folder>] [--force] [--templates <folder>]

adopt:  run from an opencode session ($OPENCODE_SESSION_ID): that session, not a new one, becomes the team's orchestrator. In the project folder of a team whose orchestrator session is lost it takes that team over instead of making a new one (running members kept; a live orchestrator is never taken). Two runs:
        the first creates ~/.agent-teams/projects/<id> (<id> is a UUID made from the session id) and says to move the session there
        with the opencode session.move tool (exit 3); the second, once the session is there, imports it into Paseo, records it in
        team.json and arranges for it to be reopened when idle. Repeating it is safe. Nothing is stolen from another Paseo agent.
        Run 1 also starts a detached helper (\`team proceed <id>\`, log: <team folder>/activate.log) that waits for the move, does run 2
        and sends the orchestrator its request, so the user need not write again; running \`adopt\` by hand stays the fallback.
attach: after a restart of Paseo, opencode or the session: brings the orchestrator back (restores an archived record, or reopens an
        active one when idle) and checks agent, session, folder and team.json (exit 1 if a check fails). The team: the team id given, else
        the session ($OPENCODE_SESSION_ID or --session). With both, --session must be the team's own session: another one is refused (it
        says where the live orchestrator is). Run in a session that is not the team's, it says the tools arrive in the team's session.
        An agent still active on the session whose team has ended (its unbind never ran) is archived first and named; adopt and rehome do the same.
rehome: an existing team gets this session (or --session) as its orchestrator, instead of \`adopt\` making a new team: the session has
        to be in the team's folder (it says how to move it), the new agent is set up, team.json names it, then the old orchestrator's agent
        is archived (a running one is refused). Use it when the team's own session is lost or replaced.
start:  from an opencode session this is \`adopt\`. With --spawn (also implied by --provider claude|codex, --unattended and
        --prompt-file) it is the old behaviour: a Paseo workspace and a new orchestrator agent, for unattended and
        eval runs, Claude Code and Codex orchestrators, and sessions that cannot be adopted. With a template name, the orchestrator
        proposes it to the user.
pane:  opens the member's iTerm pane (opencode attached to its session), or brings it to the front when one is open: what a click on the member in
        the sidebar runs. The plugin opens no pane on its own. A closed or retired member's last session is shown read only; nothing is restarted.
approval: sets the running team's approval mode (what the sidebar's permission modal runs): the next request a member raises is decided under it,
        and a team note records the change. Only a change to a stricter mode is made here: widening needs the user's own words (ask the orchestrator,
        which uses amend_permissions); --yes is ignored. Needs an approved charter.
migrate: copies teams from ~/.local/state/agent-teams/teams (left untouched, read only) to ~/.agent-teams/teams.
end:   (an always-on orchestrator asks first: type y at the prompt, or pass --yes; without a terminal it refuses without --yes)
       every member retires under the same checks as retire_member (its worktree clean and pushed), what could not be closed
       is listed with the reason (exit 1), and when everyone closed the team's workspace is archived. For a team whose
       orchestrator is your own session, the session is unbound and is a plain session again; the team's folder and history
       stay. Team: the name given, else --name, else the current directory's name.

skills: install (or remove) the plugin's skills (team-start, team-status, team-end) as links to this checkout.
  --for <list>          Where: claude (default; ~/.claude/skills, which opencode reads too), opencode (~/.config/opencode/skills), codex (~/.codex/skills), or all.
                        $CLAUDE_CONFIG_DIR, $XDG_CONFIG_HOME and $CODEX_HOME are honoured.
  --dir <skills folder> Install there instead (repeatable by running again)
  --copy                Copy the files instead of linking them
  --force               Replace a skill of the same name that is not this one
  --replace-iterm       Also remove the links to iterm-mcp's iterm-fanout, iterm-project-status and iterm-project-teardown (iterm-spawn stays)
  --dry-run             Show what would change, change nothing

agent: install (or remove) the \`orchestrator\` opencode agent as a link to this checkout, and the \`ateam\` command with \`agent-teams\` as an alias.
  --dir <agents folder> Default: ~/.config/opencode/agents ($XDG_CONFIG_HOME is honoured)
  --bin <folder>        Where the \`ateam\` and \`agent-teams\` commands go (default: ~/.local/bin)
  --no-bin              Leave the command out
  --copy, --force and --dry-run work as for skills

aoo:   always-on orchestrators: teams that run like daemons on this machine (G7). They watch and tell; they post nothing outside without
        the user's yes and nothing is deleted.
  list                  The always-on teams as a table with a header row: NAME, STATE (one word), BUDGET, TEAM ID (--json: the bare list, for scripts)
  status [<team>]       One team: state, budget, session, and what the inbox (~/.agent-teams/inbox.jsonl) holds since you last attached
  attach [<team>]       Prints the inbox since you last attached, then opens its session in opencode (--session <id>) in this terminal;
                        quitting the TUI leaves the orchestrator running
  pause|resume [<team>] Pauses: not brought back by the watchdog, schedules stay off. resume undoes it
  enable <team>         Marks an existing team with an approved charter always-on ($5/day unless --budget; the charter gets retire keep and external ask)
  disable <team>        Takes the mark off
  Without <team>, the only always-on team is meant.
  available             The always-on definitions: the built-in ones (aoo/ in the plugin) and yours (~/.agent-teams/aoo/<name>/), and whether each is installed
  install <name>        Installs a definition and what it needs (the plan first; it asks, or takes --yes; --dry-run only shows it). Nothing is always-on on this
                        machine until you do: no launchd job, no timers. Built in: watchdog (the launchd job), pr-gate (the PR gate), pr-review (the PR-review
                        watcher: --team <team> --set repos=owner/name,...). Re-running it finishes what waited for a team. What it added is recorded
  uninstall <name>      Undoes exactly what install added (never a team, never a file you edited since); what was already there is left
  new <name>            Makes ~/.agent-teams/aoo/<name>/ from the template: your own definition (see aoo/README.md in the plugin)

autostart: macOS only. install writes ~/Library/LaunchAgents/io.github.benjixd.agent-teams.paseo.plist and loads it (launchctl bootstrap), so
        at every login and then every 2 minutes a small job makes sure the Paseo daemon and the opencode server are up, and, only if it had to start one of them,
        reopens each live team's orchestrator (the bridge loses its bindings on a restart). It never stops or moves either one (it restarts a
        listed-but-silent opencode server only for an always-on team, which it also reopens and checks when closed or without its tools):
        when both are up it does nothing. Log: ~/.agent-teams/logs/autostart.log. uninstall unloads it and removes the plist; status shows
        whether it is installed and loaded, its last run, and the health of the daemon and the server. (\`autostart run\` is the job itself.)

models: the global allowed-models list (~/.config/agent-teams/models.json): the only models a team may use. approve_team, amend_team, launch_member, \`aoo install\`
        and \`team start --spawn\` refuse any other (a Claude Code model such as claude-haiku-5-5 counts as anthropic/claude-haiku-5-5), naming the list. Members already running on another model keep running. No list: every model is allowed.
  list                  The list, with each model's use hint (--json: the file's content)
  add <id>              Adds a model (the ids \`opencode models\` prints, such as anthropic/claude-sonnet-5-5); --hint "what it is for" (Opus for hard work, Haiku for light work);
                        --fallback <id,id> the models, themselves on the list, a member is moved to without asking you when this one is gone from its provider's catalog
  remove <id>           Takes one off. Edit the file by hand if you prefer: {"models": [{"id": "...", "hint": "...", "fallback": ["..."]}]}

project tidy: the orchestrator's regular cleanup, so what finished goals leave behind does not grow its context. It moves reports that name no active goal
        (and were not changed in the last day) to reports/archive/, drops the spec of a finished goal, the outcomes and context sections that are about finished
        goals only, the answers and lessons of one finished goal, and all but the latest 10 change-log lines, leaves one line in the change log and HISTORY.md, and
        prints the sizes before and after. Preferences, the glossary and project-wide answers stay. Nothing is deleted: the text taken out of the record is
        written to reports/archive/tidy-<time>.md (the goal files are copied to tidy-<time>-goals/). --dry-run shows it without changing anything; --check only
        says whether it is due. Without --team it is the team this session is the orchestrator of.

templates: the built-in templates and the ones in ~/.config/agent-teams/templates, which override a built-in of the same name.
  list                  Every template with its description and where it comes from
  show <name>           Print the template's file
  copy <name>           Copy its file to --to (default: the templates folder, where it overrides the built-in; edit it there)
  --force               Replace a file that exists
  --templates <folder>  The user's folder, when the plugin's templatesFolder setting is not the default

Options:
  --dir <path>          Project directory (default: ~/.agent-teams/projects/<id>). $HOME, the current directory, / and temp folders are refused
  --allow-dir           Use --dir even if it is one of those
  --name <name>         adopt: the team's display name (default: the session's title); --spawn: the team's name (default: the
                        folder's name). --project is the old spelling and still works
  --session <ses_...>   adopt, attach: the session (default: $OPENCODE_SESSION_ID)
  --recover             attach: a closed orchestrator that cannot be reloaded has its record archived and the session imported again (only when asked)
  --spawn               start: make a separate orchestrator (no window opens by itself; team pane opens it) instead of adopting this session (see above)
  --provider <p>        --spawn: opencode (default), claude or codex
  --model <m>           --spawn: default anthropic/claude-opus-5-5 for opencode, else the provider's default
  --mode <m>            --spawn: default orchestrator for opencode
  --thinking <t>        --spawn: default medium for opencode
  --all, --dry-run      migrate: every team; show what would be copied
  --url <ws-url>        Paseo daemon (default: $PASEO_URL or ws://127.0.0.1:6767/ws)
  --task <text>         What the user asked for: the orchestrator's first prompt carries it (a plain session passing on a request)
  --task-file <path>    Same, from a file
  --prompt-file <path>  Use this file as the orchestrator's first prompt instead of asking the user to approve the template (unattended runs)
  --unattended          Nobody will say yes to the team: approve_team does not check with the user (the eval; never for real work)
  --budget <dollars>    aoo enable: the daily budget (default 5)
  --budget-counts <what>  aoo enable: what the budget counts: all turns, the ones you type too (the default), or autonomous (schedule, event, restart) only
  --yes                 team end: the user's yes to ending an always-on orchestrator; aoo install|uninstall: the yes to the plan
  --team <team>         aoo install: the team a watcher is for; review-level (the fast lane): the team whose review-level.json to use (default: the team of this session or agent)
  --keep <goals>        project tidy: goal ids to keep as active besides the project's own (G7,G19): their reports, spec and memory stay
  --keep-days <n>       project tidy: a report changed in the last n days stays (default 1)
  --keep-changes <n>    project tidy: the change-log lines that stay (default 10, at most 50)
  --check               project tidy: only say whether the cleanup is due (a tidy would take something out; sizes over 15 KB or 100 report files are named with it) and what the sizes are
  --config <file>       review-level: a config file to use instead of the team's
  --print-default       review-level: print the built-in default config (a starting point for a team's review-level.json)
  --set <key=value>     aoo install: a setting of the definition (repeatable; a list is comma separated)
  --json                Print the result as JSON
  -h, --help
`;

async function main(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      dir: { type: 'string' }, project: { type: 'string' }, provider: { type: 'string' }, model: { type: 'string' },
      mode: { type: 'string' }, hint: { type: 'string' }, fallback: { type: 'string' }, thinking: { type: 'string' }, url: { type: 'string' }, 'prompt-file': { type: 'string' }, for: { type: 'string' }, copy: { type: 'boolean' }, force: { type: 'boolean' }, 'replace-iterm': { type: 'boolean' }, 'dry-run': { type: 'boolean' }, config: { type: 'string' }, 'print-default': { type: 'boolean' }, squash: { type: 'boolean' }, merge: { type: 'boolean' }, rebase: { type: 'boolean' }, 'delete-branch': { type: 'boolean' }, keep: { type: 'string' }, 'keep-days': { type: 'string' }, 'keep-changes': { type: 'string' }, check: { type: 'boolean' }, team: { type: 'string' }, set: { type: 'string', multiple: true }, to: { type: 'string' }, templates: { type: 'string' }, spawn: { type: 'boolean' }, 'allow-dir': { type: 'boolean' }, name: { type: 'string' }, session: { type: 'string' }, recover: { type: 'boolean' }, all: { type: 'boolean' }, 'no-request': { type: 'boolean' }, bin: { type: 'string' }, 'no-bin': { type: 'boolean' }, task: { type: 'string' }, 'task-file': { type: 'string' }, unattended: { type: 'boolean' }, budget: { type: 'string' }, 'budget-counts': { type: 'string' }, yes: { type: 'boolean' }, json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
    },
  });
  const [group, action, template, ...extra] = positionals;
  if (group === 'review-level' && !action && !values.help) {
    if (values['print-default']) {
      process.stdout.write(`${JSON.stringify(DEFAULT_REVIEW_CONFIG, null, 2)}\n`);
      return 0;
    }
    try {
      process.stdout.write(describeReviewLevel(readFileSync(0, 'utf8'), values.json ?? false, loadReviewConfig({ team: values.team, file: values.config })));
      return 0;
    } catch (error) {
      process.stdout.write(`both: both reviewers of the pair approve the exact head (the command failed: ${error instanceof Error ? error.message : String(error)})\n`);
      return 1;
    }
  }
  if (group === 'pr-merge' && action && template && /^\d+$/.test(template) && !extra.length && !values.help) {
    const method = (['squash', 'merge', 'rebase'] as const).find(m => values[m]);
    const { code, out, err } = prMerge(action, template, { ...(method ? { method } : {}), deleteBranch: values['delete-branch'] ?? false });
    if (out) process.stdout.write(out);
    if (err) process.stderr.write(err);
    return code;
  }
  if (group === 'project' && action === 'tidy' && !template && !values.help) {
    return print(runProjectTidy({ team: values.team, check: values.check, dryRun: values['dry-run'], keep: values.keep, keepDays: values['keep-days'], keepChanges: values['keep-changes'] }, new TeamStore(teamsDir(process.env)), process.env), values.json);
  }
  if (group === 'skills' && (action === 'install' || action === 'remove') && !template && !values.help) return skills(action, values);
  if (group === 'agent' && (action === 'install' || action === 'remove') && !template && !values.help) return agent(action, values);
  if (group === 'autostart' && (ACTIONS as readonly string[]).includes(action) && !template && !values.help) {
    const { code, out, err } = await runAutostartCommand(action as AutostartAction, { dryRun: values['dry-run'], json: values.json }, { env: process.env, bundle: fileURLToPath(import.meta.url) });
    if (out) process.stdout.write(out);
    if (err) process.stderr.write(err);
    return code;
  }
  if (group === 'aoo' && (AOO_ACTIONS as readonly string[]).includes(action) && !extra.length && !values.help) {
    const budget = values.budget === undefined ? undefined : Number(values.budget);
    if (budget !== undefined && !(budget > 0)) {
      process.stderr.write(`--budget takes a number of dollars above 0 (not "${values.budget}")\n`);
      return 2;
    }
    const counts = values['budget-counts'];
    if (counts !== undefined && counts !== 'autonomous' && counts !== 'all') {
      process.stderr.write(`--budget-counts takes autonomous or all (not "${counts}")\n`);
      return 2;
    }
    return print(await runAoo(action as AooAction, { name: template, json: values.json, ...(budget !== undefined ? { budget } : {}), ...(counts ? { budgetCounts: counts } : {}), ...(values.team ? { team: values.team } : {}), ...(values.set?.length ? { set: values.set } : {}), ...(values.yes ? { yes: true } : {}), ...(values['dry-run'] ? { dryRun: true } : {}) }, { env: process.env, bundle: fileURLToPath(import.meta.url), ...(process.stdin.isTTY && process.stdout.isTTY ? { confirm: confirmPlan } : {}) }), values.json);
  }
  if (group === 'models' && (MODELS_ACTIONS as readonly string[]).includes(action) && extra.length === 0 && !values.help) {
    const { code, out, err } = runModels(action as ModelsAction, template, { hint: values.hint, fallback: values.fallback, json: values.json });
    if (out) process.stdout.write(out);
    if (err) process.stderr.write(err);
    return code;
  }
  if (group === 'templates' && action && !extra.length && !values.help) {
    const { code, out, err } = runTemplates(action, template, { to: values.to, force: values.force, templates: values.templates });
    if (out) process.stdout.write(out);
    if (err) process.stderr.write(err);
    return code;
  }
  const TEAM_ACTIONS = ['start', 'end', 'adopt', 'attach', 'rehome', 'takeover', 'activate', 'unbind', 'migrate', 'proceed', 'pane', 'approval'];
  if (values.help || group !== 'team' || !TEAM_ACTIONS.includes(action) || extra.length > (action === 'pane' || action === 'approval' ? 1 : 0) || ((action === 'pane' || action === 'approval') && !extra.length)) {
    process.stderr.write(USAGE);
    return values.help ? 0 : 2;
  }
  const url = values.url ?? process.env.PASEO_URL ?? 'ws://127.0.0.1:6767/ws';
  const context = { env: process.env, cwd: process.cwd(), url, bundle: fileURLToPath(import.meta.url) };
  const teamName = values.name ?? values.project;
  if (action === 'end') return endTeam(template ?? teamName ?? basename(resolve(values.dir ?? process.cwd())), url, values.json ?? false, context, values.yes ?? false);
  if (action === 'approval') return setApproval(template!, extra[0], url, values.json ?? false, values.yes ?? false);
  if (action === 'pane') return showPane(template!, extra[0], url, values.json ?? false);
  if (action === 'proceed') return (await runProceed({ team: template }, context)).code;
  if (action === 'unbind') return (await runUnbind({ team: template }, context)).code;
  if (action === 'migrate') return print(runMigrate({ team: template, all: values.all, dryRun: values['dry-run'] }, context), values.json);
  if (action === 'attach') return print(await runAttach({ team: template, session: values.session, recover: values.recover }, context), values.json);
  if (action === 'takeover') return print(await runTakeover({ team: template, session: values.session, dryRun: values['dry-run'], force: values.force }, context), values.json);
  if (action === 'rehome') return print(await runRehome({ team: template, session: values.session }, context), values.json);
  if (action === 'activate') return (await runActivate({ team: template, sendRequest: !values['no-request'] }, context)).code;

  const provider = values.provider ?? 'opencode';
  if (provider !== 'opencode' && provider !== 'claude' && provider !== 'codex') {
    process.stderr.write(`--provider must be opencode, claude or codex (not "${provider}")\n`);
    return 2;
  }
  const spawnOnly = ['project', 'model', 'mode', 'thinking', 'prompt-file', 'unattended'] as const;
  const spawn = action === 'start' && (values.spawn || provider !== 'opencode' || values.unattended || Boolean(values['prompt-file']));
  if (action === 'adopt' || (action === 'start' && !spawn)) {
    const given = [...spawnOnly.filter(name => values[name] !== undefined), ...(values.provider !== undefined ? ['provider' as const] : [])];
    if (given.length || (action === 'adopt' && values.spawn)) {
      process.stderr.write(`${action === 'adopt' ? 'adopt takes no' : 'Without --spawn, no'} ${[...given.map(n => `--${n}`), ...(values.spawn ? ['--spawn'] : [])].join(', ')}: ${action === 'adopt' ? 'those belong to `team start --spawn`' : 'they only apply with --spawn'}\n`);
      return 2;
    }
    if (action === 'start' && !(values.session ?? process.env.OPENCODE_SESSION_ID)) {
      process.stderr.write('team start adopts the opencode session you run it from, and there is none ($OPENCODE_SESSION_ID is not set). Run it from an opencode session, or use --spawn to start a separate orchestrator (unattended runs, Claude Code, Codex).\n');
      return 2;
    }
    const task = values.task || values['task-file'] ? values.task ?? readFileSync(values['task-file']!, 'utf8') : undefined;
    // A session opened in the project folder of a team whose orchestrator session is lost takes that team over, not a new one.
    const sessionId = (values.session ?? process.env.OPENCODE_SESSION_ID)?.trim();
    const taken = action === 'adopt' && sessionId && SESSION_ID.test(sessionId) ? await autoTakeover({ task, dir: values.dir }, sessionId, context) : undefined;
    if (taken) return print(taken, values.json);
    return print(await runAdopt({
      template, session: values.session, name: values.name, dir: values.dir, allowDir: values['allow-dir'],
      ...(task !== undefined ? { task } : {}),
    }, context), values.json);
  }

  let directory: string;
  try {
    directory = values.dir ? checkProjectDir(values.dir, { allowDir: values['allow-dir'] }) : defaultSpawnDir(teamName);
  } catch (error) {
    process.stderr.write(`ateam: ${safeMessage(error)}\n`);
    return 2;
  }
  const client = createPaseoClient({
    url,
    reconnect: { enabled: false },
    connectTimeoutMs: connectTimeoutMs(),
    ...(process.env.PASEO_PASSWORD ? { password: process.env.PASEO_PASSWORD } : {}),
  } as Parameters<typeof createPaseoClient>[0]);
  await connectWithin(() => client.connect(), () => client.close(), url);
  try {
    const started = await withDeadline(() => startTeam(client, {
      directory,
      name: teamName ?? basename(directory),
      template,
      ...(values['prompt-file'] ? { prompt: readFileSync(values['prompt-file'], 'utf8') } : {}),
      ...(values.task || values['task-file'] ? { task: values.task ?? readFileSync(values['task-file']!, 'utf8') } : {}),
      ...(values.unattended ? { unattended: true } : {}),
      provider: provider as OrchestratorProvider,
      allowedModels: readAllowedModels(process.env),
      model: values.model,
      mode: values.mode,
      thinking: values.thinking,
    }), callTimeoutMs('start'), 'the team start', url);
    if (values.json) process.stdout.write(JSON.stringify(started) + '\n');
    else {
      process.stdout.write(`Team ${started.name}: workspace ${started.workspaceId}, orchestrator ${started.agentId} (${started.provider}).\n`);
      if (started.provider === 'opencode') process.stdout.write(`No window opens by itself: ateam team pane ${started.name} orchestrator opens its pane.\n`);
    }
    return 0;
  } finally {
    await closeQuietly(() => client.close());
  }
}

/** `team approval <team> <mode>`: the running team's approval mode changed through the plugin in the daemon (what choosing a mode in the sidebar runs). */
async function setApproval(team: string, mode: string, url: string, json: boolean, yes: boolean): Promise<number> {
  const chosen = readApproval(mode);
  if (!chosen) {
    process.stderr.write(`The mode is ${APPROVAL_MODES.join(', ')} (not "${mode}")\n`);
    return 2;
  }
  try {
    const change = await setApprovalViaDaemon(team, chosen, url, yes);
    process.stdout.write(json ? JSON.stringify(change) + '\n' : describeApproval(change));
    return 0;
  } catch (error) {
    process.stderr.write(`ateam: ${safeMessage(error)}\n`);
    return 1;
  }
}

/** `team pane <team> <member>`: the member's iTerm pane opened, or brought to the front when it is open (what a click in the sidebar runs). */
async function showPane(team: string, label: string, url: string, json: boolean): Promise<number> {
  try {
    const shown = await openPaneViaDaemon(team, label, url);
    process.stdout.write(json ? JSON.stringify(shown) + '\n' : describePane(label, shown));
    return 0;
  } catch (error) {
    process.stderr.write(`ateam: ${safeMessage(error)}\n`);
    return 1;
  }
}

/** Shows an install or uninstall plan on the terminal and asks the user whether to go on. */
async function confirmPlan(plan: string[]): Promise<boolean> {
  process.stdout.write(plan.join('\n') + '\n');
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return /^y(es)?$/i.test((await rl.question('Go ahead? [y/N] ')).trim());
  } finally {
    rl.close();
  }
}

/** Asks the user, on the terminal, whether to end an always-on orchestrator. Without a terminal there is nobody to ask: the answer is no. */
async function confirmEnd(team: Parameters<typeof alwaysOnEndRefusal>[0]): Promise<boolean> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    process.stderr.write(alwaysOnEndRefusal(team) + '\n');
    return false;
  }
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await rl.question(`${team.name} is an always-on orchestrator (it runs for good and watches for you). End it and stop its watches? [y/N] `);
    if (/^y(es)?$/i.test(answer.trim())) return true;
    process.stderr.write(`Not ended. To stop it for now: ateam aoo pause ${shellArg(team.name)}\n`);
    return false;
  } finally {
    rl.close();
  }
}

/** Prints a step's result, as JSON when asked; returns its exit code. */
function print(result: CliResult, json?: boolean): number {
  if (json && result.json !== undefined) process.stdout.write(JSON.stringify(result.json) + '\n');
  else if (result.out) process.stdout.write(result.out);
  if (result.err) process.stderr.write(result.err);
  return result.code;
}

/** The folder of a spawned team without --dir: ~/.agent-teams/projects/<team name slug>, or a new UUID. Never the cwd. */
function defaultSpawnDir(teamName?: string): string {
  const dir = projectDir(teamName ? slugify(teamName) : randomUUID());
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** `skills install` and `skills remove`: the skills live next to the bundle (`dist/agent-teams.mjs`), in the plugin's `skills` folder. */
function skills(action: 'install' | 'remove', values: { for?: string; dir?: string; copy?: boolean; force?: boolean; 'replace-iterm'?: boolean; 'dry-run'?: boolean }): number {
  const source = fileURLToPath(new URL('../skills', import.meta.url));
  const wanted = (values.for ?? 'claude').split(',').map(t => t.trim()).filter(Boolean);
  const targets = wanted.includes('all') ? [...SKILL_TARGETS] : wanted;
  const unknown = targets.filter(t => !(SKILL_TARGETS as readonly string[]).includes(t));
  if (unknown.length) {
    process.stderr.write(`--for takes ${SKILL_TARGETS.join(', ')} or all (not "${unknown.join(', ')}")\n`);
    return 2;
  }
  const dirs = values.dir ? [resolve(values.dir)] : (targets as SkillTarget[]).map(t => skillsDirOf(t));
  const dryRun = values['dry-run'] ?? false;
  const results = action === 'install'
    ? installSkills({ source, dirs, mode: values.copy ? 'copy' : 'link', force: values.force, replaceIterm: values['replace-iterm'], dryRun })
    : removeSkills({ source, dirs, dryRun });
  process.stdout.write(describeResults(results, dryRun));
  return results.some(r => r.action === 'skipped') ? 1 : 0;
}

/** `agent install` and `agent remove`: the agent is in the plugin's `agents` folder, next to `dist/`; the command runs this bundle. */
function agent(action: 'install' | 'remove', values: { dir?: string; bin?: string; 'no-bin'?: boolean; copy?: boolean; force?: boolean; 'dry-run'?: boolean }): number {
  const source = fileURLToPath(new URL('../agents/orchestrator.md', import.meta.url));
  const bundle = fileURLToPath(import.meta.url);
  const dir = values.dir ? resolve(values.dir) : agentsDirOf();
  const binDir = values['no-bin'] ? undefined : values.bin ? resolve(values.bin) : defaultBinDir();
  const dryRun = values['dry-run'] ?? false;
  const results = action === 'install'
    ? installAgent({ source, dir, binDir, bundle, mode: values.copy ? 'copy' : 'link', force: values.force, dryRun })
    : removeAgent({ source, dir, binDir, bundle, dryRun });
  process.stdout.write(describeResults(results, dryRun));
  if (action === 'install' && binDir && !onPath(binDir)) process.stdout.write(`${binDir} is not on your PATH: add it so \`ateam\` runs from anywhere.\n`);
  return results.some(r => r.action === 'skipped') ? 1 : 0;
}

/** Asks the plugin in the daemon to end the team, and prints what it closed and what stays (exit 1 when something stays). */
async function endTeam(team: string, url: string, json: boolean, context: Parameters<typeof unbindAfterEnd>[1], yes: boolean): Promise<number> {
  const store = new TeamStore(teamsDir(context.env));
  const recorded = store.get(store.idOf(team));
  const always = recorded !== undefined && isAlwaysOn(recorded);
  if (always && !yes && !(await confirmEnd(recorded))) return 2;
  const outcome = await endTeamViaDaemon(team, url, always ? { confirmAlwaysOn: true } : {});
  const unbound = outcome.kept.length ? undefined : await unbindAfterEnd(team, context).catch(error => `The orchestrator session could not be unbound (${safeMessage(error)}): run \`ateam team unbind\` later.`);
  process.stdout.write(json ? JSON.stringify({ ...outcome, ...(unbound ? { unbind: unbound } : {}) }) + '\n' : describeEnd(team, outcome) + (unbound ? unbound + '\n' : ''));
  return outcome.kept.length ? 1 : 0;
}

main(process.argv.slice(2)).then(code => process.exit(code), error => {
  process.stderr.write(`ateam: ${safeMessage(error)}\n`);
  process.exit(1);
});
