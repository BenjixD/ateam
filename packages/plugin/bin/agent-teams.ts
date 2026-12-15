#!/usr/bin/env node
// agent-teams CLI: `agent-teams team start [<template>]` and `agent-teams team end [<project>]`. Paseo 0.20.3 has no plugin CLI
// commands, so this talks to the daemon through the SDK; the plugin (installed in the daemon) does the rest: `start` from its
// hooks, `end` as an RPC it serves.
import { createPaseoClient } from '@getpaseo/client';
import { DaemonClient } from '@getpaseo/client/internal/daemon-client';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { endTeamRpc } from '../server/team/retireTools';
import { startTeam, type OrchestratorProvider } from '../server/team/start';

const USAGE = `Usage: agent-teams team start [<template>] [options]
       agent-teams team end [<project>] [--url <ws-url>] [--json]

Ends a team: every member retires under the same checks as retire_member (its worktree clean and pushed), what could not be
closed is listed with the reason, and when everyone closed the team's workspace is archived. Project: default the current
directory's name.

Starts a team: a Paseo workspace and its orchestrator. With a template name, the orchestrator proposes it to the user.

Options:
  --dir <path>          Project directory (default: the current directory)
  --project <name>      Project name (default: the directory's name)
  --provider <p>        opencode (default, gets a pane), claude or codex (no pane)
  --model <m>           Default: anthropic/claude-opus-5-5 for opencode, else the provider's default
  --mode <m>            Default: orchestrator for opencode
  --thinking <t>        Default: medium for opencode
  --url <ws-url>        Paseo daemon (default: $PASEO_URL or ws://127.0.0.1:6767/ws)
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
      mode: { type: 'string' }, thinking: { type: 'string' }, url: { type: 'string' }, 'prompt-file': { type: 'string' }, unattended: { type: 'boolean' }, json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
    },
  });
  const [group, action, template, ...extra] = positionals;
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

/** Asks the plugin in the daemon to end the team, and prints what it closed and what stays (exit 1 when something stays). */
async function endTeam(project: string, url: string, json: boolean): Promise<number> {
  const client = new DaemonClient({ url, clientId: `agent-teams-${randomUUID()}`, clientType: 'cli', ...(process.env.PASEO_PASSWORD ? { password: process.env.PASEO_PASSWORD } : {}) } as ConstructorParameters<typeof DaemonClient>[0]);
  await client.connect();
  try {
    const outcome = endTeamRpc.output.parse(await client.invokePluginRpc('agent-teams', endTeamRpc.name, endTeamRpc.input.parse({ project })));
    if (json) process.stdout.write(JSON.stringify(outcome) + '\n');
    else {
      process.stdout.write(`Team ${project}: ${outcome.closed.length} member${outcome.closed.length === 1 ? '' : 's'} retired${outcome.closed.length ? ` (${outcome.closed.join(', ')})` : ''}.\n`);
      for (const { label, reason } of outcome.kept) process.stdout.write(`  ${label} stays open: ${reason}.\n`);
      for (const { label, reason } of outcome.worktreesKept) process.stdout.write(`  ${label}'s worktree was kept${reason ? `: ${reason}` : ''}.\n`);
      process.stdout.write(outcome.workspaceArchived ? 'The team workspace is archived.\n' : 'The team is still running: fix what stays open and end it again.\n');
    }
    return outcome.kept.length ? 1 : 0;
  } finally {
    await client.close();
  }
}

main(process.argv.slice(2)).then(code => process.exit(code), error => {
  process.stderr.write(`agent-teams: ${(error as Error).message}\n`);
  process.exit(1);
});
