#!/usr/bin/env node
// agent-teams CLI: `agent-teams team start [<template>]` and `agent-teams team end [<project>]`. Paseo 0.20.3 has no plugin CLI
// commands, so this talks to the daemon through the SDK; the plugin (installed in the daemon) does the rest: `start` from its
// hooks, `end` as an RPC it serves.
import { createPaseoClient } from '@getpaseo/client';
import { readFileSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { describeEnd, endTeamViaDaemon } from '../server/team/endClient';
import { runTemplates } from '../server/teams/command';
import { startTeam, type OrchestratorProvider } from '../server/team/start';
import { agentsDirOf, defaultBinDir, installAgent, onPath, removeAgent } from '../server/agent/install';
import { describeResults, installSkills, removeSkills, SKILL_TARGETS, skillsDirOf, type SkillTarget } from '../server/skills/install';

const USAGE = `Usage: agent-teams team start [<template>] [options]
       agent-teams team end [<project>] [--url <ws-url>] [--json]
       agent-teams skills install|remove [--for claude,opencode,codex|all] [--dir <skills folder>] [--copy] [--force] [--replace-iterm] [--dry-run]
       agent-teams agent install|remove [--dir <agents folder>] [--bin <folder>] [--no-bin] [--copy] [--force] [--dry-run]
       agent-teams templates list|show <name>|copy <name> [--to <folder>] [--force] [--templates <folder>]

start: a Paseo workspace and its orchestrator. With a template name, the orchestrator proposes it to the user.
end:   every member retires under the same checks as retire_member (its worktree clean and pushed), what could not be closed
       is listed with the reason (exit 1), and when everyone closed the team's workspace is archived. For a team whose
       orchestrator is your own session, the session is unbound and is a plain session again; the team's folder and history
       stay. Project: --project, else the current directory's name.

skills: install (or remove) the plugin's skills (team-start, team-status, team-end) as links to this checkout.
  --for <list>          Where: claude (default; ~/.claude/skills, which opencode reads too), opencode (~/.config/opencode/skills), codex (~/.codex/skills), or all.
                        $CLAUDE_CONFIG_DIR, $XDG_CONFIG_HOME and $CODEX_HOME are honoured.
  --dir <skills folder> Install there instead (repeatable by running again)
  --copy                Copy the files instead of linking them
  --force               Replace a skill of the same name that is not this one
  --replace-iterm       Also remove the links to iterm-mcp's iterm-fanout, iterm-project-status and iterm-project-teardown (iterm-spawn stays)
  --dry-run             Show what would change, change nothing

agent: install (or remove) the \`orchestrator\` opencode agent as a link to this checkout, and an \`agent-teams\` command.
  --dir <agents folder> Default: ~/.config/opencode/agents ($XDG_CONFIG_HOME is honoured)
  --bin <folder>        Where the \`agent-teams\` command goes (default: ~/.local/bin)
  --no-bin              Leave the command out
  --copy, --force and --dry-run work as for skills

templates: the built-in templates and the ones in ~/.config/agent-teams/templates, which override a built-in of the same name.
  list                  Every template with its description and where it comes from
  show <name>           Print the template's file
  copy <name>           Copy its file to --to (default: the templates folder, where it overrides the built-in; edit it there)
  --force               Replace a file that exists
  --templates <folder>  The user's folder, when the plugin's templatesFolder setting is not the default

Options:
  --dir <path>          Project directory (default: the current directory)
  --project <name>      Project name (default: the directory's name)
  --provider <p>        opencode (default, gets a pane), claude or codex (no pane)
  --model <m>           Default: anthropic/claude-opus-5-5 for opencode, else the provider's default
  --mode <m>            Default: orchestrator for opencode
  --thinking <t>        Default: medium for opencode
  --url <ws-url>        Paseo daemon (default: $PASEO_URL or ws://127.0.0.1:6767/ws)
  --task <text>         What the user asked for: the orchestrator's first prompt carries it (a plain session passing on a request)
  --task-file <path>    Same, from a file
  --prompt-file <path>  Use this file as the orchestrator's first prompt instead of asking the user to approve the template (unattended runs)
  --unattended          Nobody will say yes to the team: approve_team does not check with the user (the eval; never for real work)
  --json                Print the result as JSON
  -h, --help
`;

async function main(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      dir: { type: 'string' }, project: { type: 'string' }, provider: { type: 'string' }, model: { type: 'string' },
      mode: { type: 'string' }, thinking: { type: 'string' }, url: { type: 'string' }, 'prompt-file': { type: 'string' }, for: { type: 'string' }, copy: { type: 'boolean' }, force: { type: 'boolean' }, 'replace-iterm': { type: 'boolean' }, 'dry-run': { type: 'boolean' }, to: { type: 'string' }, templates: { type: 'string' }, bin: { type: 'string' }, 'no-bin': { type: 'boolean' }, task: { type: 'string' }, 'task-file': { type: 'string' }, unattended: { type: 'boolean' }, json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
    },
  });
  const [group, action, template, ...extra] = positionals;
  if (group === 'skills' && (action === 'install' || action === 'remove') && !template && !values.help) return skills(action, values);
  if (group === 'agent' && (action === 'install' || action === 'remove') && !template && !values.help) return agent(action, values);
  if (group === 'templates' && action && !extra.length && !values.help) {
    const { code, out, err } = runTemplates(action, template, { to: values.to, force: values.force, templates: values.templates });
    if (out) process.stdout.write(out);
    if (err) process.stderr.write(err);
    return code;
  }
  if (values.help || group !== 'team' || (action !== 'start' && action !== 'end') || extra.length) {
    process.stderr.write(USAGE);
    return values.help ? 0 : 2;
  }
  if (action === 'end') return endTeam(template ?? values.project ?? basename(resolve(values.dir ?? process.cwd())), values.url ?? process.env.PASEO_URL ?? 'ws://127.0.0.1:6767/ws', values.json ?? false);
  const provider = values.provider ?? 'opencode';
  if (provider !== 'opencode' && provider !== 'claude' && provider !== 'codex') {
    process.stderr.write(`--provider must be opencode, claude or codex (not "${provider}")\n`);
    return 2;
  }
  const directory = resolve(values.dir ?? process.cwd());
  const client = createPaseoClient({
    url: values.url ?? process.env.PASEO_URL ?? 'ws://127.0.0.1:6767/ws',
    ...(process.env.PASEO_PASSWORD ? { password: process.env.PASEO_PASSWORD } : {}),
  });
  await client.connect();
  try {
    const started = await startTeam(client, {
      directory,
      project: values.project ?? basename(directory),
      template,
      ...(values['prompt-file'] ? { prompt: readFileSync(values['prompt-file'], 'utf8') } : {}),
      ...(values.task || values['task-file'] ? { task: values.task ?? readFileSync(values['task-file']!, 'utf8') } : {}),
      ...(values.unattended ? { unattended: true } : {}),
      provider: provider as OrchestratorProvider,
      model: values.model,
      mode: values.mode,
      thinking: values.thinking,
    });
    if (values.json) process.stdout.write(JSON.stringify(started) + '\n');
    else {
      process.stdout.write(`Team ${started.project}: workspace ${started.workspaceId}, orchestrator ${started.agentId} (${started.provider}).\n`);
    }
    return 0;
  } finally {
    await client.close();
  }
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
  if (action === 'install' && binDir && !onPath(binDir)) process.stdout.write(`${binDir} is not on your PATH: add it so \`agent-teams\` runs from anywhere.\n`);
  return results.some(r => r.action === 'skipped') ? 1 : 0;
}

/** Asks the plugin in the daemon to end the team, and prints what it closed and what stays (exit 1 when something stays). */
async function endTeam(project: string, url: string, json: boolean): Promise<number> {
  const outcome = await endTeamViaDaemon(project, url);
  process.stdout.write(json ? JSON.stringify(outcome) + '\n' : describeEnd(project, outcome));
  return outcome.kept.length ? 1 : 0;
}

main(process.argv.slice(2)).then(code => process.exit(code), error => {
  process.stderr.write(`agent-teams: ${(error as Error).message}\n`);
  process.exit(1);
});
