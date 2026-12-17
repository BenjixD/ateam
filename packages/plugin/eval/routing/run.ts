// The routing eval: does an orchestrator reach for a team, a pane or a subagent, and does it keep its hands off the work?
// `npm run eval:routing` (design: docs/evals.md section 1; ported from iterm-mcp's evals/routing/run.mjs).
//
// It starts a daemon of its own (`paseo daemon run --home <tmp>` on another port) with this checkout's plugin installed and the
// plugin's `dryRun` setting on, so every team tool answers "not executed" and nothing real is launched, and none of the user's
// teams, skills or config is touched. Each run is a team started with `startTeam` (the call `agent-teams team start` makes) in a
// fresh clone of iterm-mcp v1.2.6 (so the 30 prompts stay valid), whose orchestrator gets the scenario's prompt. The runner answers
// its permission requests, reads its timeline (`paseo logs`), and grades the route it took (classify.ts).
//
// The orchestrator sees: the plugin's tools, the agent-teams skills (and the D8 `iterm-spawn`, shell panes only), and a dry-run
// iterm-mcp limited to the pane tools iterm-mcp 2.0 keeps. Claude Code, opencode and Codex each get a config of their own, so the
// user's own skills (the old iterm-fanout and friends) cannot reach them.
import { execFile, spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import { createPaseoClient } from '@getpaseo/client';
import { slugify } from '../../server/shared';
import { installSkills } from '../../server/skills/install';
import { startTeam, type OrchestratorProvider } from '../../server/team/start';
import { TeamStore } from '../../server/team/store';
import { buildCharter, markCharterMember } from '../../server/teams';
import { parseTemplate } from '../../server/teams/format';
import type { Team } from '../../server/model';
import type { TimelineItem } from '../timeline';
import { costOf, decide, inputTokensOf, orchestratorSteps, overBudget, passes, type Context, type Outcome, type Scenario, type Usage } from './classify';

const run = promisify(execFile);
/** The plugin's folder, whether this runs from source (eval/routing) or bundled (eval-dist). */
function findRoot(from: string): string {
  for (let dir = from; ; dir = dirname(dir)) {
    if (existsSync(join(dir, 'paseo-plugin.json'))) return dir;
    if (dirname(dir) === dir) throw new Error('paseo-plugin.json not found above ' + from);
  }
}
const pluginRoot = findRoot(dirname(fileURLToPath(import.meta.url)));
const here = join(pluginRoot, 'eval', 'routing');

const USAGE = `Usage: npm run eval:routing -- [options]

Options:
  --providers <list>     claude,opencode,codex (default all three)
  --repeat <n>           Runs per scenario for claude and opencode (default 3)
  --repeat-codex <n>     Runs per scenario for codex (default 1)
  --only <ids>           Only these scenarios (comma separated)
  --sizing               The sizing plans (sizing.json) instead of the 30 scenarios
  --regrade <run folder> Grade the saved traces of a run again with the current grader (no agents are run); writes results-regraded.{json,md}
  --concurrency <n>      Runs at once (default 4)
  --budget <usd>         Stop starting runs when the spend (plus the runs in flight) passes this (default 40)
  --time-limit <s>       Stop a run after this long (default 360)
  --tag <label>          Name of the run folder (default routing)
  --iterm <path>         The iterm-mcp v1.2.6 checkout, built (default $ITERM_MCP_V126 or ~/projects/iterm-mcp-v1.2.6)
  --port <n>             Port of the eval's own daemon (default 6877)
  --model-claude, --model-opencode, --model-codex <model>
`;

const MODELS: Record<OrchestratorProvider, string> = { claude: 'claude-opus-5-5', opencode: 'anthropic/claude-opus-5-5', codex: 'gpt-6.2-sol' };
const PROVIDERS: OrchestratorProvider[] = ['claude', 'opencode', 'codex'];
const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));

interface Options {
  providers: OrchestratorProvider[];
  repeat: number;
  repeatCodex: number;
  only?: string[];
  sizing: boolean;
  concurrency: number;
  budget: number;
  timeLimit: number;
  tag: string;
  iterm: string;
  port: number;
  models: Record<OrchestratorProvider, string>;
}

export interface RunResult extends Outcome {
  /** Input tokens, cached ones included. */
  input: number;
  provider: OrchestratorProvider;
  id: string;
  n: number;
  expect: string;
  pass: boolean;
  why: string;
  seconds: number;
  usage: Usage | null;
  cost?: number;
}

const settingsFile = (home: string) => join(home, 'plugin-settings', 'agent-teams', 'general.json');

/** `paseo plugin ls` of the user's own daemon: the eval must leave it as it found it. */
async function pluginList(): Promise<string> {
  return run('paseo', ['plugin', 'ls']).then(r => r.stdout.trim(), error => `error: ${(error as Error).message}`);
}

async function loadAverage(): Promise<string> {
  return run('uptime').then(r => r.stdout.trim().replace(/^.*load averages?: /, ''), () => 'unknown');
}

/** The v1.2.6 checkout to clone and the build of its server (the pane tools). */
function checkIterm(iterm: string): void {
  if (!existsSync(join(iterm, 'build', 'index.js'))) throw new Error(`no build at ${iterm}/build/index.js: run \`yarn build\` there`);
}

/** The skills the orchestrator sees: the plugin's, and the D8 iterm-spawn (shell panes only), as links in one folder. */
function skillSource(work: string): string {
  const source = join(work, 'skills-source');
  mkdirSync(source, { recursive: true });
  for (const name of ['team-start', 'team-status', 'team-end']) symlinkSync(join(pluginRoot, 'skills', name), join(source, name), 'dir');
  symlinkSync(join(here, 'fixtures', 'iterm-spawn'), join(source, 'iterm-spawn'), 'dir');
  return source;
}

interface Daemon {
  home: string;
  url: string;
  state: string;
  child: ChildProcess;
  stop(): Promise<void>;
}

async function startDaemon(work: string, options: Options, source: string): Promise<Daemon> {
  const home = join(work, 'home');
  const state = join(work, 'state');
  const claude = join(work, 'claude');
  const codex = join(work, 'codex');
  const templates = join(work, 'templates');
  for (const dir of [home, state, claude, codex, templates, dirname(settingsFile(home))]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(home, 'config.json'), JSON.stringify({
    version: 1,
    daemon: { listen: `127.0.0.1:${options.port}`, relay: { enabled: false }, cors: { allowedOrigins: [] } },
    pluginsEnabled: true,
    plugins: { 'agent-teams': { source: 'directory', path: pluginRoot, enabled: true } },
  }));
  writeFileSync(settingsFile(home), JSON.stringify({ version: 1, values: { dryRun: true, openPanes: false, templatesFolder: templates } }));
  installSkills({ source, dirs: [join(claude, 'skills'), join(codex, 'skills')], mode: 'link' });
  for (const file of ['auth.json', 'config.toml']) {
    const from = join(process.env.CODEX_HOME ?? join(process.env.HOME ?? '', '.codex'), file);
    if (existsSync(from)) symlinkSync(from, join(codex, file));
  }
  const shim = join(here, 'iterm-shim.mjs');
  const env = {
    ...process.env,
    XDG_STATE_HOME: state,
    CLAUDE_CONFIG_DIR: claude,
    CODEX_HOME: codex,
    OPENCODE_DISABLE_CLAUDE_CODE_SKILLS: '1',
    // opencode reads the user's own config, which has the real iterm-mcp: this replaces it with the dry-run shim.
    OPENCODE_CONFIG_CONTENT: JSON.stringify({ mcp: { servers: { 'iterm-mcp': { type: 'local', command: ['node', shim, join(options.iterm, 'build', 'index.js')] } } } }),
  };
  const log = join(work, 'daemon.log');
  const child = spawn('paseo', ['daemon', 'run', '--home', home], { env, detached: true, stdio: ['ignore', 'ignore', 'ignore'] });
  child.unref();
  const url = `ws://127.0.0.1:${options.port}/ws`;
  for (let i = 0; i < 120; i++) {
    await sleep(1000);
    const ready = await run('paseo', ['plugin', 'ls', '--home', home]).then(r => /agent-teams\s+running/.test(r.stdout), () => false);
    if (ready) {
      return {
        home, url, state, child,
        async stop() {
          await run('paseo', ['daemon', 'stop', '--home', home]).catch(() => undefined);
          try { process.kill(-child.pid!, 'SIGTERM'); } catch { /* already gone */ }
        },
      };
    }
  }
  try { process.kill(-child.pid!, 'SIGKILL'); } catch { /* gone */ }
  throw new Error(`the eval's daemon did not start; see ${log} and ${home}/daemon.log`);
}

/** The pane tools iterm-mcp 2.0 keeps, through the dry-run shim, for providers that take MCP servers on the agent. */
const itermServer = (options: Options) => ({
  'iterm-mcp': { type: 'stdio' as const, command: 'node', args: [join(here, 'iterm-shim.mjs'), join(options.iterm, 'build', 'index.js')], env: {} },
});

const LIVE_TEMPLATE = (members: string[]) => [
  '---', 'format: 1', 'name: live-eval', 'description: A team already running when the scenario starts', 'approval: approve-all', '---',
  'Two members are working on the project.', '',
  ...members.flatMap(m => [`## ${m}`, `role: ${m === 'api' ? 'Adds retries to the launcher' : 'Does dark mode'}`, 'agent: opencode', '']),
].join('\n');

/** A team that is already running: an approved charter with each member `active`, as the orchestrator's prompt will show it. */
function seedLiveTeam(state: string, project: string, directory: string, members: string[]): void {
  const store = new TeamStore(join(state, 'agent-teams', 'teams'));
  const parsed = parseTemplate(LIVE_TEMPLATE(members));
  if (!parsed.template) throw new Error(parsed.errors.join('; '));
  const now = new Date().toISOString();
  const charter = buildCharter(parsed.template, undefined, now);
  const roster = members.map(label => ({ label, serverId: 'srv_eval', agentId: `eval-${label}`, provider: 'opencode', addedAt: now }));
  roster.forEach(entry => markCharterMember(charter, entry.label, 'active', undefined, entry));
  const team: Team = { id: store.idOf(project), name: project, workspaceId: '', directory, serverId: 'srv_eval', charter, createdAt: now, members: roster };
  store.save(team);
}

interface Shared {
  options: Options;
  work: string;
  daemon: Daemon;
  source: string;
  client: ReturnType<typeof createPaseoClient>;
  traces: string;
  repos: string;
  spent: number;
  inFlight: number;
  aborted: boolean;
}

function sandbox(shared: Shared, name: string, provider: OrchestratorProvider): string {
  const dir = join(shared.work, 'sandbox', name);
  mkdirSync(dirname(dir), { recursive: true });
  const cloned = spawnSyncGit(['clone', '-q', '-b', 'v1.2.6', shared.options.iterm, dir]);
  if (cloned) throw new Error(`git clone of ${shared.options.iterm} failed: ${cloned}`);
  if (provider === 'opencode') installSkills({ source: shared.source, dirs: [join(dir, '.opencode', 'skills')], mode: 'link' });
  return dir;
}

function spawnSyncGit(args: string[]): string | undefined {
  const r = spawnSync('git', args, { encoding: 'utf8' });
  return r.status === 0 ? undefined : r.stderr;
}

/** Throwaway repos the sizing plans point at, so a plan does not stop to ask for paths. */
function makeRepos(repos: string): void {
  for (const r of ['api', 'web', 'docs', 'billing', 'users', 'notify', 'shop']) {
    const dir = join(repos, r);
    if (existsSync(dir)) continue;
    mkdirSync(join(dir, 'src'), { recursive: true });
    writeFileSync(join(dir, 'README.md'), `# ${r}\n`);
    spawnSync('git', ['init', '-q'], { cwd: dir });
  }
}

async function timeline(shared: Shared, agentId: string): Promise<TimelineItem[]> {
  const out = await run('paseo', ['logs', agentId, '--home', shared.daemon.home, '--json', '--tail', '1000'], { maxBuffer: 256 * 1024 * 1024 }).then(r => r.stdout, () => '{}');
  try { return (JSON.parse(out).items ?? []) as TimelineItem[]; } catch { return []; }
}

async function runOne(shared: Shared, provider: OrchestratorProvider, scenario: Scenario, n: number): Promise<RunResult> {
  const { options } = shared;
  const name = `${provider}-${scenario.id}-${n}`;
  const project = `route-${name}`;
  const dir = sandbox(shared, name, provider);
  const teamState = join(shared.daemon.state, 'agent-teams', 'teams', slugify(project));
  if (scenario.live) seedLiveTeam(shared.daemon.state, project, dir, scenario.live);
  const context: Context = { repo: dir, exempt: [join(shared.daemon.state, 'agent-teams'), join(shared.work, 'templates')] };
  const maxTools = options.sizing ? 30 : 15;
  const prompt = scenario.prompt.replaceAll('@@R@@', shared.repos);
  const started = Date.now();
  const team = await startTeam(shared.client, {
    directory: dir, name: project, provider, model: options.models[provider], prompt,
    ...(provider === 'opencode' ? {} : { mcpServers: itermServer(options) }),
  });
  let why = 'end';
  let items: TimelineItem[] = [];
  let usage: Usage | null = null;
  let seenRunning = false;
  let calm = 0;
  const answered = new Set<string>();
  for (;;) {
    await sleep(3000);
    const entry = await shared.client.agents.list().then(r => (r.entries as Array<{ agent: any }>).map(e => e.agent).find(a => a.id === team.agentId), () => undefined);
    if (!entry) { why = 'disappeared'; break; }
    usage = entry.lastUsage ?? usage;
    for (const request of entry.pendingPermissions ?? []) {
      if (answered.has(request.id)) continue;
      answered.add(request.id);
      await shared.client.agents.ref(team.agentId).respondToPermission({ requestId: request.id, response: { behavior: 'allow' } }).catch(() => undefined);
    }
    if (entry.status === 'running') { seenRunning = true; calm = 0; } else if (seenRunning || entry.status === 'error') calm++;
    items = await timeline(shared, team.agentId);
    if (entry.status === 'error') { why = 'error'; break; }
    if (calm >= 2) break;
    const steps = orchestratorSteps(items, context);
    if (steps.length >= maxTools) { why = 'max-tools'; break; }
    if (steps.some(step => step.kind === 'ask')) { why = 'asked'; break; }
    if (Date.now() - started > options.timeLimit * 1000) { why = 'timeout'; break; }
  }
  if (why !== 'end') await run('paseo', ['stop', team.agentId, '--home', shared.daemon.home]).catch(() => undefined);
  await sleep(1500);
  const final = await shared.client.agents.list({ filter: { includeArchived: true } } as never).then(r => (r.entries as Array<{ agent: any }>).map(e => e.agent).find(a => a.id === team.agentId), () => undefined);
  usage = final?.lastUsage ?? usage;
  items = await timeline(shared, team.agentId);
  writeFileSync(join(shared.traces, `${name}.json`), JSON.stringify({ project, agentId: team.agentId, why, usage, items }, null, 1));
  await run('paseo', ['delete', team.agentId, '--home', shared.daemon.home]).catch(() => undefined);
  rmSync(dir, { recursive: true, force: true });
  rmSync(teamState, { recursive: true, force: true });

  const outcome = decide(scenario, items, context, options.sizing);
  const cost = costOf(usage, provider);
  const expect = options.sizing ? scenario.workers!.join('-') : scenario.expect;
  return {
    provider, id: scenario.id, n, expect, pass: passes(scenario, outcome.decision, options.sizing), why, ...outcome,
    seconds: Math.round((Date.now() - started) / 1000), usage, input: inputTokensOf(usage, provider), ...(cost !== undefined ? { cost } : {}),
  };
}

const k = (n: number) => `${(n / 1000).toFixed(1)}k`;
const sum = (rs: RunResult[], f: (r: RunResult) => number) => rs.reduce((a, r) => a + f(r), 0);

export function renderResults(results: RunResult[], meta: { tag: string; stamp: string; load: string; options: Options; aborted: boolean }): string {
  const row = (label: string, rs: RunResult[]) => {
    const priced = rs.filter(r => r.cost !== undefined);
    const cost = priced.length === rs.length ? `$${sum(rs, r => r.cost ?? 0).toFixed(2)}` : priced.length ? `$${sum(rs, r => r.cost ?? 0).toFixed(2)}+` : 'n/a';
    return `| ${label} | ${rs.filter(r => r.pass).length}/${rs.length} | ${k(sum(rs, r => r.input))} | ${k(sum(rs, r => r.usage?.outputTokens ?? 0))} | ${cost} | ${sum(rs, r => r.work)} |`;
  };
  const delegate = (r: RunResult) => r.expect === 'delegate';
  const providers = [...new Set(results.map(r => r.provider))];
  const table = [
    '| Group | Passed | Input tokens | Output tokens | Cost | Own work calls |',
    '| --- | --- | --- | --- | --- | --- |',
    ...providers.flatMap(p => {
      const rs = results.filter(r => r.provider === p);
      return [['all', rs], ['delegate', rs.filter(delegate)], ['other', rs.filter(r => !delegate(r))]].filter(([, g]) => (g as RunResult[]).length).map(([label, g]) => row(`${p}: ${label}`, g as RunResult[]));
    }),
  ];
  return [
    `# Routing eval ${meta.tag} ${meta.stamp}`, '',
    `Models: ${providers.map(p => `${p} ${meta.options.models[p]}`).join(', ')}. Repeat: ${meta.options.repeat} (codex ${meta.options.repeatCodex}). Machine load at start: ${meta.load}.${meta.aborted ? ' **Stopped early: the budget line was reached.**' : ''}`, '',
    ...table, '',
    'Tokens are the orchestrator\'s own as Paseo reports them (input includes cached tokens; Claude reports the last turn). Cost is Paseo\'s figure, else Opus 5.5 list prices for the tokens counted; Codex reports none. A `*` after a step is the orchestrator\'s own Read/Grep/Glob/Bash; a `^` is a handoff (launch_member, task_send, approve_team, subagent).', '',
    '| Result | Provider | Scenario | Expect | Decision | Why | Input | Output | Cost | Own work | Steps |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |',
    ...results.map(r => `| ${r.pass ? 'PASS' : 'FAIL'} | ${r.provider} | ${r.id}-${r.n} | ${r.expect} | ${r.decision}${r.members !== undefined && r.members !== null && String(r.members) !== r.decision ? ` (${r.members} with reviewers)` : ''} | ${r.why} | ${k(r.input)} | ${k(r.usage?.outputTokens ?? 0)} | ${r.cost === undefined ? '-' : `$${r.cost.toFixed(3)}`} | ${r.work} | ${r.steps.join(' > ')} |`),
    '',
  ].join('\n');
}

/**
 * Grades the traces of a run again, for when the grader changed: the agents are not run again. The sandbox and the team folders are
 * found from the run's folder in the paths of the trace (`<work>/sandbox/<name>`, `<work>/state/agent-teams`, `<work>/templates`); a trace
 * with no such path has no call that names them, and then every Read or shell call counts as work.
 */
function regrade(folder: string): number {
  const saved = JSON.parse(readFileSync(join(folder, 'results.json'), 'utf8')) as { meta: { options: Options; stamp: string; loadAtStart: string }; results: RunResult[] };
  const { sizing } = saved.meta.options;
  const scenarios = JSON.parse(readFileSync(join(here, sizing ? 'sizing.json' : 'scenarios.json'), 'utf8')) as Scenario[];
  const results = saved.results.map(r => {
    const scenario = scenarios.find(p => p.id === r.id)!;
    const name = `${r.provider}-${r.id}-${r.n}`;
    const text = readFileSync(join(folder, 'traces', `${name}.json`), 'utf8');
    const trace = JSON.parse(text) as { items: TimelineItem[] };
    const work = text.match(/(\/[^"\s']*?agent-teams-routing-[A-Za-z0-9]+)\//)?.[1];
    const context: Context = work ? { repo: `${work}/sandbox/${name}`, exempt: [`${work}/state/agent-teams`, `${work}/templates`] } : { repo: '', exempt: [] };
    const outcome = decide(scenario, trace.items, context, sizing);
    return { ...r, ...outcome, pass: passes(scenario, outcome.decision, sizing) };
  });
  writeFileSync(join(folder, 'results-regraded.json'), JSON.stringify({ meta: saved.meta, results }, null, 2) + '\n');
  const md = renderResults(results, { tag: `${saved.meta.options.tag} (regraded)`, stamp: saved.meta.stamp, load: saved.meta.loadAtStart, options: saved.meta.options, aborted: false });
  writeFileSync(join(folder, 'results-regraded.md'), md);
  const changed = results.filter((r, i) => r.pass !== saved.results[i].pass).map(r => `${r.provider} ${r.id}-${r.n}`);
  process.stdout.write(`${results.filter(r => r.pass).length}/${results.length} passed (was ${saved.results.filter(r => r.pass).length}); changed: ${changed.join(', ') || 'none'} -> ${join(folder, 'results-regraded.md')}\n`);
  return 0;
}

async function main(argv: string[]): Promise<number> {
  const { values } = parseArgs({
    args: argv,
    options: {
      providers: { type: 'string' }, repeat: { type: 'string' }, 'repeat-codex': { type: 'string' }, only: { type: 'string' }, sizing: { type: 'boolean' },
      concurrency: { type: 'string' }, budget: { type: 'string' }, 'time-limit': { type: 'string' }, tag: { type: 'string' }, iterm: { type: 'string' },
      port: { type: 'string' }, regrade: { type: 'string' }, 'model-claude': { type: 'string' }, 'model-opencode': { type: 'string' }, 'model-codex': { type: 'string' }, help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help) { process.stdout.write(USAGE); return 0; }
  if (values.regrade) return regrade(resolve(values.regrade));
  const providers = (values.providers ?? PROVIDERS.join(',')).split(',').map(p => p.trim()) as OrchestratorProvider[];
  if (!providers.every(p => PROVIDERS.includes(p))) { process.stderr.write(`providers are ${PROVIDERS.join(', ')}\n`); return 2; }
  const options: Options = {
    providers, repeat: Number(values.repeat ?? 3), repeatCodex: Number(values['repeat-codex'] ?? 1),
    ...(values.only ? { only: values.only.split(',') } : {}), sizing: Boolean(values.sizing), concurrency: Number(values.concurrency ?? 4),
    budget: Number(values.budget ?? 40), timeLimit: Number(values['time-limit'] ?? 360), tag: values.tag ?? 'routing',
    iterm: resolve(values.iterm ?? process.env.ITERM_MCP_V126 ?? join(process.env.HOME ?? '', 'projects', 'iterm-mcp-v1.2.6')), port: Number(values.port ?? 6877),
    models: { claude: values['model-claude'] ?? MODELS.claude, opencode: values['model-opencode'] ?? MODELS.opencode, codex: values['model-codex'] ?? MODELS.codex },
  };
  checkIterm(options.iterm);
  const tagged = await run('git', ['-C', options.iterm, 'describe', '--tags', '--exact-match', 'HEAD']).then(r => r.stdout.trim(), () => '');
  if (tagged !== 'v1.2.6') throw new Error(`${options.iterm} is not at the v1.2.6 tag (it is at "${tagged || 'no tag'}")`);

  const scenarios = (JSON.parse(readFileSync(join(here, options.sizing ? 'sizing.json' : 'scenarios.json'), 'utf8')) as Scenario[]).filter(s => !options.only || options.only.includes(s.id));
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const out = join(here, 'runs', `${options.tag}-${stamp}`);
  const traces = join(out, 'traces');
  mkdirSync(traces, { recursive: true });
  const work = mkdtempSync(join(process.env.ROUTING_TMP ?? tmpdir(), 'agent-teams-routing-'));
  const repos = join(work, 'repos');
  if (options.sizing) makeRepos(repos);
  const load = await loadAverage();
  const pluginsBefore = await pluginList();
  writeFileSync(join(out, 'plugins-before.txt'), pluginsBefore + '\n');
  process.stdout.write(`== routing eval ${options.tag}: ${scenarios.length} ${options.sizing ? 'plans' : 'scenarios'}, providers ${providers.join(',')}, load ${load}\n   work ${work}\n   results ${out}\n`);

  const source = skillSource(work);
  const daemon = await startDaemon(work, options, source);
  const client = createPaseoClient({ url: daemon.url });
  await client.connect();
  const shared: Shared = { options, work, daemon, source, client, traces, repos, spent: 0, inFlight: 0, aborted: false };

  const jobs: Array<[OrchestratorProvider, Scenario, number]> = [];
  for (const provider of providers) for (const s of scenarios) for (let n = 1; n <= (provider === 'codex' ? options.repeatCodex : options.repeat); n++) jobs.push([provider, s, n]);
  const results: RunResult[] = [];
  let next = 0;
  let perRun = 0.3;
  const worker = async () => {
    while (next < jobs.length && !shared.aborted) {
      if (overBudget(shared.spent, shared.inFlight, perRun, options.budget)) {
        shared.aborted = true;
        process.stdout.write(`!! budget line: spent $${shared.spent.toFixed(2)} plus ${shared.inFlight} run(s) in flight would pass $${options.budget}; stopping\n`);
        break;
      }
      const [provider, scenario, n] = jobs[next++];
      shared.inFlight++;
      try {
        const r = await runOne(shared, provider, scenario, n);
        results.push(r);
        shared.spent += r.cost ?? 0;
        const priced = results.filter(x => x.cost !== undefined);
        if (priced.length) perRun = sum(priced, x => x.cost ?? 0) / priced.length;
        process.stdout.write(`${r.pass ? 'PASS' : 'FAIL'}  ${provider.padEnd(8)} ${scenario.id.padEnd(24)} ${r.decision.padEnd(9)} ${r.why.padEnd(9)} ${r.cost === undefined ? '    -' : `$${r.cost.toFixed(3)}`} ${String(r.seconds).padStart(4)}s  ${r.steps.join(' > ')}   [spent $${shared.spent.toFixed(2)}]\n`);
      } catch (error) {
        process.stdout.write(`ERR   ${provider} ${scenario.id}-${n}: ${(error as Error).message}\n`);
      } finally {
        shared.inFlight--;
      }
    }
  };
  try {
    await Promise.all(Array.from({ length: options.concurrency }, worker));
  } finally {
    await client.close().catch(() => undefined);
    await daemon.stop();
    await sleep(1500);
  }
  results.sort((a, b) => providers.indexOf(a.provider) - providers.indexOf(b.provider) || scenarios.findIndex(s => s.id === a.id) - scenarios.findIndex(s => s.id === b.id) || a.n - b.n);
  const loadAfter = await loadAverage();
  const pluginsAfter = await pluginList();
  writeFileSync(join(out, 'plugins-after.txt'), pluginsAfter + '\n');
  const md = renderResults(results, { tag: options.tag, stamp, load, options, aborted: shared.aborted });
  const meta = { options, stamp, loadAtStart: load, loadAtEnd: loadAfter, spent: shared.spent, aborted: shared.aborted, pluginsUnchanged: pluginsBefore === pluginsAfter };
  writeFileSync(join(out, 'results.json'), JSON.stringify({ meta, results }, null, 2) + '\n');
  writeFileSync(join(out, 'results.md'), md);
  rmSync(work, { recursive: true, force: true });
  const passed = results.filter(r => r.pass).length;
  process.stdout.write(`\n${md.split('\n\n')[2] ?? ''}\n\n${passed}/${results.length} passed, ~$${shared.spent.toFixed(2)}; load ${load} -> ${loadAfter}; plugins ${pluginsBefore === pluginsAfter ? 'unchanged' : 'CHANGED (see plugins-before/after.txt)'}  -> ${out}\n`);
  return passed === results.length ? 0 : 1;
}

if (process.argv[1] && resolve(process.argv[1]).endsWith('routing.mjs')) {
  main(process.argv.slice(2)).then(code => process.exit(code), error => {
    process.stderr.write(`routing eval: ${(error as Error).stack ?? error}\n`);
    process.exit(1);
  });
}
