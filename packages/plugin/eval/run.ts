// Runs the guess-game eval end to end and grades it: `npm run eval:guess-game -- --players 3`.
//
// It stands in for the user. It starts a team with `startTeam` (the same call as `agent-teams team start`), gives the
// orchestrator a prompt that approves the guess-game template and plays the game, answers the requests the
// approval policy leaves to the user and, when the orchestrator is done, collects the team's state, every
// agent's timeline and usage into the run folder, grades it (grade.ts) and removes the test agents and workspace.
// Before it collects, it ends the team as the user would (`agent-teams team end`): every player retires, the workspace is archived.
//
// Run it from a terminal on your Mac, after `paseo plugin install "$PWD"` in packages/plugin. opencode players get a pane
// in the team's iTerm group (the plugin opens it); ending the team closes them.
import { execFile } from 'node:child_process';
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { parseArgs } from 'node:util';
import { createPaseoClient } from '@getpaseo/client';
import { slugify, stateDir } from '../server/shared';
import { endTeamViaDaemon } from '../server/team/endClient';
import { startTeam, type OrchestratorProvider } from '../server/team/start';
import { DEFAULT_ITERM_CLI } from '../shared/settings';
import { grade } from './grade';
import { renderReport } from './report';
import { loadRun } from './runData';

const run = promisify(execFile);
const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');
const scenario = join(root, 'eval', 'scenarios', 'guess-game');

const USAGE = `Usage: npm run eval:guess-game -- [options]

Plays the guessing game with a team started from the guess-game template, then grades it.

Options:
  --players <n>          Players p1..pn (default 3)
  --max <n>              Secret numbers are 1..max (default 10)
  --providers <list>     Provider of each player, cycled: opencode,claude,codex (default opencode)
  --orchestrator <p>     opencode (default, gets a pane), claude or codex
  --time-limit <s>       Stop the orchestrator after this many seconds (default 1800)
  --repeat <n>           Runs (default 1)
  --keep                 Don't delete the agents and workspace afterwards
  --url <ws-url>         Paseo daemon (default $PASEO_URL or ws://127.0.0.1:6767/ws)
`;

type Provider = 'opencode' | 'claude' | 'codex';
const PROVIDERS: Provider[] = ['opencode', 'claude', 'codex'];

/** Players run on a cheaper model than the orchestrator, like the charter's default worker model. */
const PLAYER_MODEL: Record<Provider, string | undefined> = { opencode: 'anthropic/claude-sonnet-5-5', claude: 'claude-sonnet-5-5', codex: undefined };

/** The shipped template with `players` members on the given providers (the file itself has p1..p3 on the orchestrator's). */
export function guessGameTemplate(source: string, players: Provider[]): string {
  const at = source.indexOf('\n## p1');
  const head = source.slice(0, at + 1);
  const sections = players.map((provider, i) => {
    const model = PLAYER_MODEL[provider];
    return [`## p${i + 1}`, 'role: Player in the guessing game', `agent: ${provider}`, ...(model ? [`model: ${model}`] : []), ''].join('\n');
  });
  return `${head}${sections.join('\n')}`;
}

function render(text: string, values: Record<string, string>): string {
  return text.replace(/@@([A-Z_]+)@@/g, (whole, key: string) => values[key] ?? whole);
}

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

async function main(argv: string[]): Promise<number> {
  const { values } = parseArgs({
    args: argv,
    options: {
      players: { type: 'string' }, max: { type: 'string' }, providers: { type: 'string' }, orchestrator: { type: 'string' },
      'time-limit': { type: 'string' }, repeat: { type: 'string' }, keep: { type: 'boolean' }, url: { type: 'string' }, help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help) { process.stdout.write(USAGE); return 0; }
  const count = Number(values.players ?? 3);
  const max = Number(values.max ?? 10);
  const repeat = Number(values.repeat ?? 1);
  const timeLimit = Number(values['time-limit'] ?? 1800);
  const orchestrator = (values.orchestrator ?? 'opencode') as Provider;
  const cycle = (values.providers ?? 'opencode').split(',').map(p => p.trim()) as Provider[];
  if (!Number.isInteger(count) || count < 1 || count > 11) { process.stderr.write('--players must be 1 to 11\n'); return 2; }
  if (![orchestrator, ...cycle].every(p => PROVIDERS.includes(p))) { process.stderr.write(`providers are ${PROVIDERS.join(', ')}\n`); return 2; }
  const players = Array.from({ length: count }, (_, i) => cycle[i % cycle.length]);

  const url = values.url ?? process.env.PASEO_URL ?? 'ws://127.0.0.1:6767/ws';
  const client = createPaseoClient({
    url,
    ...(process.env.PASEO_PASSWORD ? { password: process.env.PASEO_PASSWORD } : {}),
  });
  await client.connect();
  let passed = 0;
  try {
    for (let n = 1; n <= repeat; n++) {
      const dir = await oneRun({ client, count, max, players, orchestrator, timeLimit, keep: Boolean(values.keep), url, n, repeat });
      const report = grade(loadRun(dir));
      writeFileSync(join(dir, 'report.md'), renderReport(report));
      writeFileSync(join(dir, 'report.json'), JSON.stringify(report, null, 2) + '\n');
      writeFileSync(join(dir, 'metrics.json'), JSON.stringify({ passed: report.passed, ...report.metrics }, null, 2) + '\n');
      process.stdout.write(renderReport(report));
      if (report.passed) passed++;
    }
  } finally {
    await client.close();
  }
  process.stdout.write(`== ${passed} of ${repeat} run(s) passed\n`);
  return passed === repeat ? 0 : 1;
}

interface RunOptions {
  client: ReturnType<typeof createPaseoClient>;
  count: number;
  max: number;
  players: Provider[];
  orchestrator: Provider;
  timeLimit: number;
  keep: boolean;
  url: string;
  n: number;
  repeat: number;
}

async function oneRun(o: RunOptions): Promise<string> {
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*/, '').replace('T', '-');
  const dir = join(root, 'eval', 'runs', `guess-game-${stamp}`);
  mkdirSync(dir, { recursive: true });
  const project = `eval-guess-${stamp}`;
  const teamId = slugify(project);
  const playersDir = join(dir, 'players');
  const workDir = join(dir, 'work');
  mkdirSync(workDir);
  for (let i = 1; i <= o.count; i++) mkdirSync(join(playersDir, `p${i}`), { recursive: true });

  const pick = join(dir, 'pick.sh');
  copyFileSync(join(scenario, 'pick.sh'), pick);
  chmodSync(pick, 0o755);
  const template = guessGameTemplate(readFileSync(join(scenario, 'template.md'), 'utf8'), o.players);
  const templatePath = join(dir, 'guess-game.md');
  writeFileSync(templatePath, template);
  const values = { EVAL_DIR: dir, PLAYERS_DIR: playersDir, PICK: pick, PLAYERS: String(o.count), MAX: String(o.max), TEMPLATE: templatePath, TEAM_ID: teamId };
  writeFileSync(join(dir, 'worker-brief.md'), render(readFileSync(join(scenario, 'worker-brief.md'), 'utf8'), values));
  const prompt = render(readFileSync(join(scenario, 'prompt.md'), 'utf8'), values);
  writeFileSync(join(dir, 'prompt.md'), prompt);

  const commit = await run('git', ['-C', root, 'rev-parse', '--short', 'HEAD']).then(r => r.stdout.trim(), () => 'unknown');
  const meta: Record<string, unknown> = {
    scenario: 'guess-game', commit, project, teamId, players: o.count, max: o.max, orchestrator: o.orchestrator,
    playerProviders: o.players, timeLimitSeconds: o.timeLimit, startedAt: new Date().toISOString(), load: await loadAverage(),
  };
  writeFileSync(join(dir, 'meta.json'), JSON.stringify(meta, null, 2) + '\n');

  process.stdout.write(`== run ${o.n}/${o.repeat}: ${dir}\n`);
  const started = await startTeam(o.client, { directory: workDir, project, template: templatePath, provider: o.orchestrator, prompt, unattended: true });
  Object.assign(meta, { orchestratorAgentId: started.agentId, workspaceId: started.workspaceId, orchestratorProvider: started.provider });
  writeFileSync(join(dir, 'meta.json'), JSON.stringify(meta, null, 2) + '\n');

  const watcher = watch(o.client, started.workspaceId, dir);
  const t0 = Date.now();
  const outcome = await waitForOrchestrator(o.client, started.agentId, dir, o.timeLimit, watcher);
  meta.wallSeconds = Math.round((Date.now() - t0) / 1000);
  meta.outcome = outcome;
  writeFileSync(join(dir, 'meta.json'), JSON.stringify(meta, null, 2) + '\n');
  if (outcome === 'timed out') writeFileSync(join(dir, 'TIMED_OUT'), `timed out after ${o.timeLimit}s\n`);
  process.stdout.write(`   orchestrator ${outcome} after ${meta.wallSeconds}s\n`);
  // Let the last usage snapshots and queued prompts settle.
  await sleep(3000);
  await watcher.stop();

  await endTeam(dir, project, teamId, o.url);
  await collect(o.client, dir, teamId, started.workspaceId);
  if (!o.keep) await cleanUp(o.client, started.workspaceId, teamId);
  return dir;
}

async function loadAverage(): Promise<string> {
  return run('uptime').then(r => r.stdout.trim().replace(/^.*load averages?: /, ''), () => 'unknown');
}

interface Watcher { stop(): Promise<void>; agents(): Map<string, { provider: string; title?: string }> }

/** Polls the team's agents: answers their permission requests (the runner is the user) and records usage and status changes. */
function watch(client: RunOptions['client'], workspaceId: string, dir: string): Watcher {
  const known = new Map<string, { provider: string; title?: string }>();
  const answered = new Set<string>();
  const lastLine = new Map<string, string>();
  let stopped = false;
  const lines: string[] = [];
  const permissions: string[] = [];
  const loop = (async () => {
    while (!stopped) {
      try {
        const { entries } = await client.agents.list({ filter: { includeArchived: false } } as never);
        for (const { agent } of entries as Array<{ agent: any }>) {
          if (agent.workspaceId !== workspaceId) continue;
          known.set(agent.id, { provider: agent.provider, title: agent.title });
          const line = JSON.stringify({ agentId: agent.id, status: agent.status, usage: agent.lastUsage ?? null });
          if (lastLine.get(agent.id) !== line) {
            lastLine.set(agent.id, line);
            lines.push(JSON.stringify({ ts: new Date().toISOString(), agentId: agent.id, title: agent.title, provider: agent.provider, status: agent.status, usage: agent.lastUsage ?? null }));
          }
          for (const request of agent.pendingPermissions ?? []) {
            if (answered.has(request.id)) continue;
            answered.add(request.id);
            permissions.push(JSON.stringify({ ts: new Date().toISOString(), agentId: agent.id, title: agent.title, provider: agent.provider, request: { id: request.id, name: request.name, kind: request.kind, mcp: request.mcp } }));
            await client.agents.ref(agent.id).respondToPermission({ requestId: request.id, response: { behavior: 'allow' } }).catch(() => undefined);
          }
        }
      } catch {
        // the daemon is busy: try again
      }
      await sleep(1000);
    }
  })();
  return {
    agents: () => known,
    async stop() {
      stopped = true;
      await loop;
      writeFileSync(join(dir, 'usage.jsonl'), lines.map(l => `${l}\n`).join(''));
      writeFileSync(join(dir, 'permissions.jsonl'), permissions.map(l => `${l}\n`).join(''));
    },
  };
}

/** Until the orchestrator is idle with result.json written, or idle for 2 minutes with nothing running, or the time limit. */
async function waitForOrchestrator(client: RunOptions['client'], agentId: string, dir: string, limit: number, watcher: Watcher): Promise<string> {
  const deadline = Date.now() + limit * 1000;
  let idleSince: number | undefined;
  let seenRunning = false;
  for (;;) {
    await sleep(2000);
    const agents = await client.agents.list().then(r => (r.entries as Array<{ agent: any }>).map(e => e.agent), () => []);
    const me = agents.find(a => a.id === agentId);
    if (!me) return 'disappeared';
    if (me.status === 'running') seenRunning = true;
    const busy = agents.some(a => a.workspaceId === me.workspaceId && a.status === 'running');
    if (me.status === 'error') return 'errored';
    if (seenRunning && me.status !== 'running') {
      if (existsSync(join(dir, 'result.json')) && !busy) return 'finished';
      idleSince ??= Date.now();
      if (!busy && Date.now() - idleSince > 120_000) return 'stopped without a result';
    } else idleSince = undefined;
    if (Date.now() > deadline) {
      await client.agents.ref(agentId).waitForFinish(1).catch(() => undefined);
      await run('paseo', ['stop', agentId]).catch(() => undefined);
      return 'timed out';
    }
  }
  void watcher;
}

/** Ends the team the way the user does (the plugin's `team.end`, which `agent-teams team end` calls), then lists what is left of its iTerm group. */
async function endTeam(dir: string, project: string, teamId: string, url: string): Promise<void> {
  try {
    const outcome = await endTeamViaDaemon(project, url);
    writeFileSync(join(dir, 'end.json'), JSON.stringify(outcome, null, 2) + '\n');
    process.stdout.write(`   team ended: ${outcome.closed.length} retired${outcome.kept.length ? `, ${outcome.kept.length} stay (${outcome.kept.map(k => `${k.label}: ${k.reason}`).join('; ')})` : ''}, workspace ${outcome.workspaceArchived ? 'archived' : 'kept'}\n`);
  } catch (error) {
    writeFileSync(join(dir, 'end.json'), JSON.stringify({ error: (error as Error).message }) + '\n');
    process.stdout.write(`   could not end the team: ${(error as Error).message}\n`);
  }
  await sleep(3000);
  const cli = process.env.ITERM_MCP_CLI ?? DEFAULT_ITERM_CLI;
  const panes = await run('node', [cli, 'pane', 'list', '--group', teamId, '--json']).then(r => r.stdout, error => JSON.stringify({ error: (error as Error).message }));
  writeFileSync(join(dir, 'panes.json'), panes.trim() + '\n');
}

/** Copies what the grader reads into the run folder: the team's state, and every agent's timeline. */
async function collect(client: RunOptions['client'], dir: string, teamId: string, workspaceId: string): Promise<void> {
  const state = join(stateDir(), 'teams', teamId);
  if (existsSync(state)) cpSync(state, join(dir, 'team'), { recursive: true });
  const { entries } = await client.agents.list({ filter: { includeArchived: true } } as never);
  const agents = (entries as Array<{ agent: any }>).map(e => e.agent).filter(a => a.workspaceId === workspaceId);
  mkdirSync(join(dir, 'timelines'), { recursive: true });
  const summary = [];
  for (const agent of agents) {
    const out = await run('paseo', ['logs', agent.id, '--json', '--tail', '10000'], { maxBuffer: 256 * 1024 * 1024 }).then(r => r.stdout, () => '{}');
    writeFileSync(join(dir, 'timelines', `${agent.id}.json`), out);
    summary.push({ agentId: agent.id, title: agent.title, provider: agent.provider, status: agent.status, archivedAt: agent.archivedAt ?? null, metadata: agent.metadata, mode: agent.currentModeId, usage: agent.lastUsage ?? null });
  }
  writeFileSync(join(dir, 'agents.json'), JSON.stringify(summary, null, 2) + '\n');
}

/** Deletes the run's agents (which closes their panes), archives its workspace and removes the team's state (the run folder has a copy). */
async function cleanUp(client: RunOptions['client'], workspaceId: string, teamId: string): Promise<void> {
  const { entries } = await client.agents.list({ filter: { includeArchived: true } } as never);
  const ids = (entries as Array<{ agent: any }>).map(e => e.agent).filter(a => a.workspaceId === workspaceId).map(a => a.id);
  for (const id of ids) await run('paseo', ['delete', id]).catch(() => undefined);
  await sleep(1500);
  await client.workspaces.ref(workspaceId).archive().catch(error => process.stderr.write(`   could not archive the workspace: ${(error as Error).message}\n`));
  rmSync(join(stateDir(), 'teams', teamId), { recursive: true, force: true });
  process.stdout.write(`   cleaned up ${ids.length} agent(s), the workspace and the team's state\n`);
}

if (process.argv[1] && resolve(process.argv[1]).endsWith('run.mjs')) {
  main(process.argv.slice(2)).then(code => process.exit(code), error => {
    process.stderr.write(`eval: ${(error as Error).stack ?? error}\n`);
    process.exit(1);
  });
}
