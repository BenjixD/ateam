import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { launchAgentsDir, plistPath } from '../../server/autostart/plist';
import { runAoo, type AooContext } from '../../server/aoo/command';
import { builtinDefinitionsDir, findDefinitions, parseDefinition, resolveChain } from '../../server/aoo/definition';
import { aooActive, gateOn, loadRegistry } from '../../server/aoo/legacy';
import { readRegistry, registryFile } from '../../server/aoo/registry';
import { AooRuntime } from '../../server/aoo/runtime';
import { signalAoo, watchAoo } from '../../server/aoo/signal';
import type { Launchd } from '../../server/aoo/install';
import { allowedModelsFile } from '../../server/models';
import { parseTemplate } from '../../server/teams/format';
import type { Team } from '../../server/model/types';
import { startTeam } from '../../server/team/start';
import { TeamStore } from '../../server/team/store';
import { fakePaseo } from '../helpers/fakes';

let root: string;
let home: string;
let env: NodeJS.ProcessEnv;
let store: TeamStore;
let launchdCalls: string[];
let plistThere: boolean;
const NOW = new Date('2026-12-17T10:00:00.000Z');

const team = (id: string, name: string, extra: Partial<Team> = {}): Team => ({
  id, name, directory: `/tmp/${id}`, workspaceId: 'w', serverId: 's', createdAt: '2026-12-01T00:00:00.000Z', members: [],
  orchestrator: { sessionId: `ses_${id}`, agentId: `agent-${id}`, serverId: 's', adoptedAt: '2026-12-01T00:00:00.000Z' }, ...extra,
});
const charter = (): NonNullable<Team['charter']> => ({ template: 'pr-review-team', approval: 'supervised', retire: 'auto', external: 'auto', externalTools: [], externalRead: [], members: [] });
const launchd = (): Launchd => ({
  present: () => plistThere,
  run: async verb => { launchdCalls.push(verb); plistThere = verb === 'install'; return { ok: true, text: '' }; },
});
const ctx = (extra: Partial<AooContext> = {}): AooContext => ({ env, store, now: () => NOW, home, launchd: launchd(), print: () => {}, ...extra });
const run = (action: Parameters<typeof runAoo>[0], args: Parameters<typeof runAoo>[1], extra: Partial<AooContext> = {}) => runAoo(action, args, ctx(extra));

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'agent-teams-aoo-install-'));
  home = join(root, 'home');
  mkdirSync(home, { recursive: true });
  env = { AGENT_TEAMS_HOME: join(root, 'ah'), XDG_CONFIG_HOME: join(root, 'cfg') };
  store = new TeamStore(join(root, 'ah', 'teams'), undefined);
  store.save(team('pr', 'PR watcher', { charter: charter() }));
  store.save(team('plain', 'Plain', { charter: charter() }));
  launchdCalls = [];
  plistThere = false;
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const gateFile = (id = 'pr') => join(store.folder(id), 'gate.json');
const watcherArgs = { name: 'pr-review', team: 'PR watcher', set: ['repos=a/b,c/d'], yes: true };

describe('a fresh machine', () => {
  test('has nothing installed, nothing active and no registry file; looking does not write one', () => {
    expect(aooActive({ env, store, home })).toBe(false);
    expect(gateOn({ env, store, home })).toBe(false);
    expect(loadRegistry({ env, store, home })).toBeUndefined();
    expect(existsSync(registryFile(env))).toBe(false);
    expect(launchdCalls).toEqual([]);
  });

  test('aoo available lists the built-in definitions as not installed', async () => {
    const out = (await run('available', {})).out!;
    for (const name of ['watchdog', 'pr-gate', 'pr-review']) expect(out).toContain(`${name}  not installed`);
    expect(out).not.toContain('problem:');
    expect(out).not.toContain('_template');
  });
});

describe('install', () => {
  test('G7: a finished install says so when the Mac is set to sleep, and says nothing when it is not', async () => {
    const pmset = (sleep: number) => async () => ({ code: 0, stdout: ` sleep ${sleep} (sleep prevented by powerd)\n`, stderr: '', timedOut: false });
    const plat = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { value: 'darwin' });
    try {
      const sleepy = await run('install', { name: 'watchdog', yes: true }, { exec: pmset(1) });
      expect(sleepy.out).toMatch(/set to sleep after 1 minute idle.*caffeinate/);
      await run('uninstall', { name: 'watchdog', yes: true });
      expect((await run('install', { name: 'watchdog', yes: true }, { exec: pmset(0) })).out).not.toMatch(/set to sleep/);
    } finally {
      Object.defineProperty(process, 'platform', plat);
    }
  });

  test('refuses without a yes when nobody can be asked, and changes nothing', async () => {
    const result = await run('install', { name: 'watchdog' });
    expect(result.code).toBe(2);
    expect(result.err).toContain('--yes');
    expect(launchdCalls).toEqual([]);
    expect(existsSync(registryFile(env))).toBe(false);
  });

  test('--dry-run shows the plan and changes nothing', async () => {
    const result = await run('install', { ...watcherArgs, yes: false, dryRun: true });
    expect(result.out).toContain('watchdog: launchd: write');
    expect(result.out).toContain('pr-gate: gate:pr');
    expect(result.out).toContain('(dry run: nothing changed)');
    expect(launchdCalls).toEqual([]);
    expect(existsSync(registryFile(env))).toBe(false);
    expect(store.get('pr')!.alwaysOn).toBeUndefined();
  });

  test('asks on a terminal and does nothing on a no', async () => {
    const asked: string[][] = [];
    const no = await run('install', { name: 'watchdog' }, { confirm: async lines => { asked.push(lines); return false; } });
    expect(no.code).toBe(1);
    expect(asked[0]!.join('\n')).toContain('launchd');
    expect(launchdCalls).toEqual([]);
    const yes = await run('install', { name: 'watchdog' }, { confirm: async () => true });
    expect(yes.code).toBe(0);
    expect(launchdCalls).toEqual(['install']);
  });

  test('watchdog: installs the launchd job and records it', async () => {
    const result = await run('install', { name: 'watchdog', yes: true });
    expect(result.code).toBe(0);
    expect(launchdCalls).toEqual(['install']);
    const entry = readRegistry(env)!.watchdog!;
    expect(entry.added.map(i => i.key)).toEqual(['launchd']);
    expect(entry.added[0]!.path).toBe(plistPath(launchAgentsDir(home)));
    expect(aooActive({ env, store, home })).toBe(true);
    expect(gateOn({ env, store, home })).toBe(false);
  });

  test('pr-gate turns the gate on; it is only on while installed', async () => {
    await run('install', { name: 'pr-gate', yes: true });
    expect(gateOn({ env, store, home })).toBe(true);
    await run('uninstall', { name: 'pr-gate', yes: true });
    expect(gateOn({ env, store, home })).toBe(false);
    expect(aooActive({ env, store, home })).toBe(false);
  });

  test('pr-review installs its requirements, the template, the mark and gate.json', async () => {
    const result = await run('install', watcherArgs);
    expect(result.code).toBe(0);
    expect(Object.keys(readRegistry(env)!).sort()).toEqual(['pr-gate', 'pr-review', 'watchdog']);
    expect(store.get('pr')!.alwaysOn).toMatchObject({ dailyBudget: 5, budgetCounts: 'all' });
    expect(JSON.parse(readFileSync(gateFile(), 'utf8'))).toEqual({ repos: ['a/b', 'c/d'] });
    expect(existsSync(join(root, 'cfg', 'agent-teams', 'templates', 'pr-review-team.md'))).toBe(true);
    expect(gateOn({ env, store, home })).toBe(true);
    expect((await run('install', watcherArgs)).out).toContain('already installed');
    expect(launchdCalls).toEqual(['install']);
  });

  describe('G7: an installed template that still runs on a direct provider', () => {
    const installed = () => join(root, 'cfg', 'agent-teams', 'templates', 'pr-review-team.md');
    const definition = () => readFileSync(join(builtinDefinitionsDir(env)!, 'pr-review', 'pr-review-team.md'), 'utf8');
    const direct = () => definition().replace(/openrouter\/anthropic\//g, 'anthropic/').replace(/openrouter\/openai\//g, 'openai/');
    const withInstalled = async (text: string, record: boolean | 'edited') => {
      await run('install', watcherArgs);
      writeFileSync(installed(), text);
      const registry = JSON.parse(readFileSync(registryFile(env), 'utf8'));
      const item = registry['pr-review'].added.find((i: { key: string }) => i.key.startsWith('template:'));
      if (record === true) item.sha = createHash('sha256').update(text).digest('hex');
      else if (record === 'edited') writeFileSync(installed(), text + '\n# my change\n');
      writeFileSync(registryFile(env), JSON.stringify(registry));
    };

    test('one this install wrote and nobody edited is replaced by the definition\'s, after a yes, and uninstall still removes it', async () => {
      await withInstalled(direct(), true);
      const plan = await run('install', { ...watcherArgs, yes: false, dryRun: true });
      expect(plan.out).toMatch(/replace .*pr-review-team\.md.*wrote and nobody edited/);
      expect(readFileSync(installed(), 'utf8')).toBe(direct());
      const result = await run('install', watcherArgs);
      expect(result.code).toBe(0);
      expect(readFileSync(installed(), 'utf8')).toBe(definition());
      const items = readRegistry(env)!['pr-review']!.added.filter(i => i.key.startsWith('template:'));
      expect(items).toHaveLength(1);
      await run('uninstall', { name: 'pr-review', yes: true });
      expect(existsSync(installed())).toBe(false);
    });

    test('one that was edited, or that nobody installed, is left alone and the install says so', async () => {
      await withInstalled(direct(), 'edited');
      const edited = readFileSync(installed(), 'utf8');
      const result = await run('install', watcherArgs);
      expect(result.out).toMatch(/Note: pr-review: template: .* on a direct provider and is left as it is \(it was edited\)/);
      expect(readFileSync(installed(), 'utf8')).toBe(edited);
      await run('uninstall', { name: 'pr-review', yes: true });
      rmSync(installed(), { force: true });
      mkdirSync(join(root, 'cfg', 'agent-teams', 'templates'), { recursive: true });
      writeFileSync(installed(), direct());
      const again = await run('install', watcherArgs);
      expect(again.out).toMatch(/this install did not write it/);
      expect(readFileSync(installed(), 'utf8')).toBe(direct());
    });

    test('one the allowed-models list would refuse once replaced is left as it is, and the install says why', async () => {
      await withInstalled(direct(), true);
      mkdirSync(join(root, 'cfg', 'agent-teams'), { recursive: true });
      writeFileSync(allowedModelsFile(env), JSON.stringify({ models: ['openrouter/anthropic/claude-sonnet-5.5'] }));
      const result = await run('install', watcherArgs);
      expect(result.code).toBe(0);
      expect(result.out).toMatch(/Note: pr-review: template: .* left as it is: the definition's template, which would replace it, uses a model the allowed-models list refuses/);
      expect(readFileSync(installed(), 'utf8')).toBe(direct());
    });

    test('one edited while the install waited for the yes is not overwritten', async () => {
      await withInstalled(direct(), true);
      const edit = direct() + '\n# mine\n';
      const result = await run('install', { ...watcherArgs, yes: false }, { confirm: async () => { writeFileSync(installed(), edit); return true; } });
      expect(result.code).toBe(1);
      expect(result.err).toMatch(/edited while the install waited for the yes/);
      expect(readFileSync(installed(), 'utf8')).toBe(edit);
    });

    test('an openrouter copy that differs, and a current one, say nothing', async () => {
      await run('install', watcherArgs);
      writeFileSync(installed(), definition() + '\nMy note.\n');
      expect((await run('install', watcherArgs)).out).not.toContain('Note:');
    });
  });

  test('the pr-review reviewers pull the PR and review the code: no test suites, builds or installs; and what is installed is that definition', async () => {
    const source = readFileSync(join(builtinDefinitionsDir(env)!, 'pr-review', 'pr-review-team.md'), 'utf8');
    const parsed = parseTemplate(source);
    expect(parsed.errors).toEqual([]);
    const reviewer = parsed.template!.members.find(member => member.label === 'reviewer')!;
    for (const text of [parsed.template!.rules, reviewer.context]) expect(text).toMatch(/no test suites, builds\s+or package installs|Run no test suites, builds or package installs/);
    expect(reviewer.context).toContain('`gh pr view`');
    expect(reviewer.context).toContain('`gh pr diff`');
    expect(reviewer.context).toMatch(/read-only checkout/);
    expect(reviewer.context).toMatch(/`go test`.*`npm`\/`yarn`\/`pnpm`.*`vitest`/);
    await run('install', watcherArgs);
    expect(readFileSync(join(root, 'cfg', 'agent-teams', 'templates', 'pr-review-team.md'), 'utf8')).toBe(source);
  });

  test('the pr-review rules tell the orchestrator that a turn with nothing new ends with no text, never NO_REPLY (G7 C10: the user read it in the session)', () => {
    const rules = parseTemplate(readFileSync(join(builtinDefinitionsDir(env)!, 'pr-review', 'pr-review-team.md'), 'utf8')).template!.rules;
    expect(rules).toMatch(/ends with no text at all: no final message, never NO_REPLY/);
    expect(rules).not.toMatch(/ends with exactly NO_REPLY|answered NO_REPLY/);
  });

  test('the pr-review definition is light: every model through openrouter (Haiku 5.5 communicator, Sonnet 5.5 orchestrator and reviewer, GPT reviewer on gpt-6.2-sol): no direct anthropic/ or openai/ model', async () => {
    const dir = join(builtinDefinitionsDir(env)!, 'pr-review');
    const parsed = parseTemplate(readFileSync(join(dir, 'pr-review-team.md'), 'utf8'));
    expect(parsed.errors).toEqual([]);
    const members = parsed.template!.members;
    expect(members.find(member => member.label === 'communicator')).toMatchObject({ kind: 'communicator', model: 'openrouter/anthropic/claude-haiku-5.5' });
    expect(members.find(member => member.label === 'reviewer')!.model).toBe('openrouter/anthropic/claude-sonnet-5.5');
    expect(members.find(member => member.label === 'communicator')!.context).toMatch(/never post/);
    const gpt = members.find(member => member.label === 'reviewer-gpt')!;
    expect(gpt).toMatchObject({ kind: 'reviewer', model: 'openrouter/openai/gpt-6.2-sol', provider: 'opencode' });
    expect(gpt.context).toBe(members.find(member => member.label === 'reviewer')!.context);
    expect(members.map(member => member.model).filter(model => !/^openrouter\//.test(model ?? ''))).toEqual([]);
    expect(parsed.template!.orchestratorModel).toMatch(/^openrouter\//);
    expect(members.some(member => /^openai\//.test(member.model ?? ''))).toBe(false);
    expect(parsed.template!.rules).toContain('openrouter/anthropic/claude-sonnet-5.5');
    expect(JSON.parse(readFileSync(join(dir, 'aoo.json'), 'utf8')).next).toMatch(/`ateam team start pr-review-team --spawn`/);
    expect(readFileSync(join(dir, '..', 'README.md'), 'utf8')).toMatch(/team start pr-review-team --spawn.*orchestrator-model.*openrouter\/anthropic\/claude-sonnet-5\.5.*openrouter\/anthropic\/claude-haiku-5\.5/);
  });

  test('team start --spawn pr-review-team, with no --model, starts the orchestrator on Sonnet 5.5 (openrouter) (the template\'s orchestrator-model); an explicit model, another template and other providers keep their own default', async () => {
    const source = readFileSync(join(builtinDefinitionsDir(env)!, 'pr-review', 'pr-review-team.md'), 'utf8');
    expect(parseTemplate(source).template!.orchestratorModel).toBe('openrouter/anthropic/claude-sonnet-5.5');
    const dir = join(root, 'spawn-templates');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'pr-review-team.md'), source);
    writeFileSync(join(dir, 'plain-team.md'), source.replace(/^orchestrator-model:.*\n/m, '').replace('name: pr-review-team', 'name: plain-team'));
    const start = async (extra: Record<string, unknown>) => {
      const paseo = fakePaseo();
      await startTeam(paseo.api, { directory: '/repo', name: 'watch', templatesDir: dir, ...extra });
      return (paseo.calls.agentCreate[0] as { config: { provider: string } }).config.provider;
    };
    expect(await start({ template: 'pr-review-team' })).toBe('opencode/openrouter/anthropic/claude-sonnet-5.5');
    expect(await start({ template: 'pr-review-team', model: 'anthropic/claude-opus-5-5' })).toBe('opencode/anthropic/claude-opus-5-5');
    expect(await start({ template: 'plain-team' })).toBe('opencode/anthropic/claude-opus-5-5');
    expect(await start({ template: 'no-such-team' })).toBe('opencode/anthropic/claude-opus-5-5');
    expect(await start({ template: 'pr-review-team', provider: 'claude' })).toBe('claude');
  });

  test('without a team the steps that need one wait, and a later install with --team finishes them', async () => {
    const first = await run('install', { name: 'pr-review', yes: true, set: ['repos=a/b'] });
    expect(first.code).toBe(0);
    expect(first.out).toContain('except for always-on, team-file:gate.json');
    expect(first.out).toContain('team start pr-review-team');
    expect(readRegistry(env)!['pr-review']!.pending).toEqual(['always-on', 'team-file:gate.json']);
    expect(store.get('pr')!.alwaysOn).toBeUndefined();
    const second = await run('install', { name: 'pr-review', yes: true, set: ['repos=a/b'], team: 'PR watcher' });
    expect(second.code).toBe(0);
    expect(readRegistry(env)!['pr-review']!.pending).toEqual([]);
    expect(store.get('pr')!.alwaysOn).toBeDefined();
  });

  test('a required setting that is missing, an unknown setting and an unknown team are refused before anything changes', async () => {
    expect((await run('install', { name: 'pr-review', yes: true, team: 'PR watcher' })).err).toContain('--set repos=');
    expect((await run('install', { name: 'pr-review', yes: true, team: 'PR watcher', set: ['nope=1'] })).err).toContain('no definition here has that setting');
    expect((await run('install', { name: 'pr-review', yes: true, team: 'ghost', set: ['repos=a/b'] })).code).toBe(1);
    expect((await run('install', { name: 'nothing', yes: true })).err).toContain('No definition "nothing"');
    expect(existsSync(registryFile(env))).toBe(false);
    expect(launchdCalls).toEqual([]);
  });

  test('a team without a charter is not made always-on (the install stops and records what it did)', async () => {
    store.save(team('bare', 'Bare'));
    const result = await run('install', { name: 'pr-review', yes: true, team: 'Bare', set: ['repos=a/b'] });
    expect(result.code).toBe(1);
    expect(result.err).toContain('always-on');
    expect(store.get('bare')!.alwaysOn).toBeUndefined();
    expect(readRegistry(env)!['pr-review']!.added.map(i => i.key)).toEqual(['template:pr-review-team.md']);
  });
});

describe('uninstall removes only what install added', () => {
  test('pr-review first, then what it needed; the team, its members and its charter stay', async () => {
    await run('install', watcherArgs);
    expect((await run('uninstall', { name: 'watchdog', yes: true })).err).toContain('pr-review needs watchdog');
    const result = await run('uninstall', { name: 'pr-review', yes: true });
    expect(result.code).toBe(0);
    const after = store.get('pr')!;
    expect(after.alwaysOn).toBeUndefined();
    expect(after.name).toBe('PR watcher');
    expect(after.charter).toBeDefined();
    expect(existsSync(gateFile())).toBe(false);
    expect(existsSync(join(root, 'cfg', 'agent-teams', 'templates', 'pr-review-team.md'))).toBe(false);
    expect(launchdCalls).toEqual(['install']);
    await run('uninstall', { name: 'pr-gate', yes: true });
    await run('uninstall', { name: 'watchdog', yes: true });
    expect(launchdCalls).toEqual(['install', 'uninstall']);
    expect(readRegistry(env)).toEqual({});
    expect(aooActive({ env, store, home })).toBe(false);
  });

  test('a file you edited since is left, and so is a team that was already always-on and a launchd job that was already there', async () => {
    plistThere = true;
    store.update('plain', t => { t.alwaysOn = { dailyBudget: 9, since: NOW.toISOString() }; });
    writeFileSync(gateFile('plain'), '{"repos":["x/y"]}\n');
    await run('install', { name: 'pr-review', yes: true, team: 'Plain', set: ['repos=a/b'] });
    expect(JSON.parse(readFileSync(gateFile('plain'), 'utf8'))).toEqual({ repos: ['x/y'] });
    expect(store.get('plain')!.alwaysOn!.dailyBudget).toBe(9);
    const templateFile = join(root, 'cfg', 'agent-teams', 'templates', 'pr-review-team.md');
    writeFileSync(templateFile, readFileSync(templateFile, 'utf8') + '\nmy edit\n');
    const out = (await run('uninstall', { name: 'pr-review', yes: true })).out!;
    expect(out).toContain('kept: template:pr-review-team.md');
    expect(existsSync(templateFile)).toBe(true);
    expect(store.get('plain')!.alwaysOn!.dailyBudget).toBe(9);
    expect(existsSync(gateFile('plain'))).toBe(true);
    const watchdog = (await run('uninstall', { name: 'watchdog', yes: true })).out!;
    expect(watchdog).toContain('autostart uninstall');
    expect(launchdCalls).toEqual(['install']);
    expect(plistThere).toBe(true);
  });

  test('--dry-run changes nothing; an uninstall of what is not installed does nothing', async () => {
    await run('install', { name: 'watchdog', yes: true });
    expect((await run('uninstall', { name: 'watchdog', dryRun: true })).out).toContain('dry run');
    expect(readRegistry(env)!.watchdog).toBeDefined();
    expect((await run('uninstall', { name: 'pr-review', yes: true })).out).toContain('not installed');
    expect((await run('uninstall', { name: 'watchdog' })).code).toBe(2);
  });

  test('a team that has ended is not touched', async () => {
    await run('install', watcherArgs);
    store.update('pr', t => { t.endedAt = NOW.toISOString(); });
    expect((await run('uninstall', { name: 'pr-review', yes: true })).code).toBe(0);
    expect(store.get('pr')!.alwaysOn).toBeDefined();
  });
});

describe('your own definition', () => {
  test('aoo new copies the template, the result is listed and installs', async () => {
    const made = await run('new', { name: 'slack-watch' });
    expect(made.code).toBe(0);
    const dir = join(env.AGENT_TEAMS_HOME!, 'aoo', 'slack-watch');
    expect(JSON.parse(readFileSync(join(dir, 'aoo.json'), 'utf8')).name).toBe('slack-watch');
    expect(existsSync(join(dir, 'slack-watch-team.md'))).toBe(true);
    expect((await run('new', { name: 'slack-watch' })).code).toBe(1);
    expect((await run('available', {})).out).toContain('slack-watch  not installed  (yours, needs watchdog)');
    const result = await run('install', { name: 'slack-watch', team: 'Plain', set: ['topic=#alerts'], yes: true });
    expect(result.code).toBe(0);
    expect(JSON.parse(readFileSync(gateFile('plain').replace('gate.json', 'watch.json'), 'utf8'))).toEqual({ topic: '#alerts' });
    expect(store.get('plain')!.alwaysOn).toBeDefined();
    expect(launchdCalls).toEqual(['install']);
    expect((await run('uninstall', { name: 'slack-watch', yes: true })).code).toBe(0);
    expect(store.get('plain')!.alwaysOn).toBeUndefined();
    expect(existsSync(gateFile('plain').replace('gate.json', 'watch.json'))).toBe(false);
  });

  test('a definition that is not valid is reported and never installed; yours wins over a built-in', async () => {
    const mine = join(env.AGENT_TEAMS_HOME!, 'aoo');
    mkdirSync(join(mine, 'broken'), { recursive: true });
    writeFileSync(join(mine, 'broken', 'aoo.json'), JSON.stringify({ name: 'broken', description: 'x', steps: [{ type: 'shell', command: 'rm -rf ~' }] }));
    mkdirSync(join(mine, 'watchdog'), { recursive: true });
    writeFileSync(join(mine, 'watchdog', 'aoo.json'), JSON.stringify({ name: 'watchdog', description: 'my own', steps: [{ type: 'gate', gate: 'pr' }] }));
    const found = findDefinitions(env);
    expect(found.problems.join('\n')).toContain('unknown step type "shell"');
    expect(found.definitions.find(d => d.name === 'watchdog')).toMatchObject({ source: 'yours', description: 'my own' });
    expect((await run('install', { name: 'broken', yes: true })).code).toBe(1);
  });

  test('an always-on step can opt out of compaction at idle or set the threshold; nonsense is refused', () => {
    const base = { name: 'x', description: 'd', requires: [] };
    expect(parseDefinition({ ...base, steps: [{ type: 'always-on', compact: false }] }, root, 'yours')).toMatchObject({ steps: [{ type: 'always-on', compact: false }] });
    expect(parseDefinition({ ...base, steps: [{ type: 'always-on', compactAt: 90000 }] }, root, 'yours')).toMatchObject({ steps: [{ type: 'always-on', compactAt: 90000 }] });
    expect(parseDefinition({ ...base, steps: [{ type: 'always-on', compact: 'no' }] }, root, 'yours')).toContain('"compact" is true or false');
    expect(parseDefinition({ ...base, steps: [{ type: 'always-on', compactAt: -1 }] }, root, 'yours')).toContain('"compactAt" must be a number of tokens');
  });

  test('parseDefinition refuses the plugin\'s own files, an undeclared setting and a missing template file', () => {
    const base = { name: 'x', description: 'd' };
    expect(parseDefinition({ ...base, steps: [{ type: 'team-file', file: 'team.json', json: {} }] }, root, 'yours')).toContain('not one of the plugin');
    expect(parseDefinition({ ...base, steps: [{ type: 'team-file', file: 'a.json', json: { a: '{{nope}}' } }] }, root, 'yours')).toContain('not a setting');
    expect(parseDefinition({ ...base, steps: [{ type: 'template', file: 'gone.md' }] }, root, 'yours')).toContain('not in the definition');
    expect(parseDefinition({ ...base, steps: [{ type: 'launchd' }, { type: 'launchd' }] }, root, 'yours')).toContain('two steps');
    expect(parseDefinition({ ...base, steps: [{ type: 'launchd' }] }, root, 'yours')).toMatchObject({ name: 'x' });
  });

  test('requirements that loop or are missing are reported', () => {
    const d = (name: string, requires: string[]) => parseDefinition({ name, description: 'd', requires, steps: [{ type: 'launchd' }] }, root, 'yours') as never;
    expect(resolveChain('a', [d('a', ['b']), d('b', ['a'])])).toContain('requires itself');
    expect(resolveChain('a', [d('a', ['zz'])])).toContain('requires "zz"');
  });

  test('the built-in folder is found next to the plugin', () => {
    expect(builtinDefinitionsDir({})).toMatch(/plugin\/aoo$/);
  });
});

describe('an existing always-on setup (the pilot) is recognised, not changed', () => {
  test('the plist and an always-on team with a gate.json are adopted, once, and nothing on the machine is touched', async () => {
    mkdirSync(launchAgentsDir(home), { recursive: true });
    writeFileSync(plistPath(launchAgentsDir(home)), '<plist/>');
    store.update('pr', t => { t.alwaysOn = { dailyBudget: 5, since: NOW.toISOString(), pausedAt: NOW.toISOString(), pausedBy: 'budget' }; });
    writeFileSync(gateFile(), '{"repos":["a/b"]}\n');
    const before = JSON.stringify(store.get('pr'));
    const registry = loadRegistry({ env, store, home })!;
    expect(Object.keys(registry).sort()).toEqual(['pr-gate', 'pr-review', 'watchdog']);
    expect(registry['pr-review']).toMatchObject({ team: 'pr', added: [] });
    expect(registry.watchdog!.added).toEqual([]);
    expect(registry['pr-gate']).toMatchObject({ added: [], adopted: [{ key: 'gate:pr' }] });
    expect(gateOn({ env, store, home })).toBe(true);
    expect(aooActive({ env, store, home })).toBe(true);
    const written = readFileSync(registryFile(env), 'utf8');
    expect(loadRegistry({ env, store, home })).toEqual(registry);
    expect(readFileSync(registryFile(env), 'utf8')).toBe(written);
    expect(JSON.stringify(store.get('pr'))).toBe(before);
    expect(readFileSync(plistPath(launchAgentsDir(home)), 'utf8')).toBe('<plist/>');

    const out = (await run('uninstall', { name: 'pr-review', yes: true })).out!;
    expect(out).toContain('kept: always-on');
    expect(JSON.stringify(store.get('pr'))).toBe(before);
    expect(existsSync(gateFile())).toBe(true);
    const gate = (await run('uninstall', { name: 'pr-gate', yes: true })).out!;
    expect(gate).toContain('kept: gate:pr');
    expect(gateOn({ env, store, home })).toBe(true);
    expect((await run('available', {})).out).toContain('kept  the PR gate stays on');
    await run('uninstall', { name: 'watchdog', yes: true });
    expect(launchdCalls).toEqual([]);
    expect(existsSync(plistPath(launchAgentsDir(home)))).toBe(true);
    expect(existsSync(gateFile())).toBe(true);
    expect(gateOn({ env, store, home })).toBe(true);
    expect((await run('uninstall', { name: 'kept' })).code).toBe(2);
    expect((await run('uninstall', { name: 'kept', yes: true })).out).toContain('stop running the PR gate');
    expect(gateOn({ env, store, home })).toBe(false);
    expect(existsSync(gateFile())).toBe(true);
    expect(JSON.stringify(store.get('pr'))).toBe(before);
  });

  test('a gate that install itself turned on is turned off by uninstall, and is not kept', async () => {
    await run('install', { name: 'pr-gate', yes: true });
    expect((await run('uninstall', { name: 'pr-gate', yes: true })).out).not.toContain('kept');
    expect(gateOn({ env, store, home })).toBe(false);
    expect(readRegistry(env)).toEqual({});
  });

  test('a team marked with aoo enable keeps the budget guard on, but not the gate', async () => {
    await run('enable', { name: 'Plain' });
    expect(aooActive({ env, store, home })).toBe(true);
    expect(gateOn({ env, store, home })).toBe(false);
    expect(existsSync(registryFile(env))).toBe(false);
  });
});

describe('the timers', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  const make = (active: { on: boolean }) => {
    const ran: string[] = [];
    const runtime = new AooRuntime({ active: () => active.on, jobs: [{ name: 'a', firstMs: 1000, everyMs: 5000, run: async () => { ran.push('a'); } }], recheckMs: 60_000, now: () => Date.now() });
    return { runtime, ran };
  };

  test('with nothing always-on no timer is armed and nothing runs', () => {
    const { runtime, ran } = make({ on: false });
    runtime.ensure(true);
    expect(runtime.running).toBe(false);
    vi.advanceTimersByTime(600_000);
    expect(ran).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  test('they arm when something becomes always-on and disarm when it goes, at the next look', () => {
    const active = { on: false };
    const { runtime, ran } = make(active);
    runtime.ensure(true);
    active.on = true;
    runtime.ensure();
    expect(runtime.running).toBe(false);
    vi.advanceTimersByTime(61_000);
    runtime.ensure();
    expect(runtime.running).toBe(true);
    vi.advanceTimersByTime(11_000);
    expect(ran.length).toBeGreaterThanOrEqual(2);
    active.on = false;
    vi.advanceTimersByTime(61_000);
    runtime.ensure();
    expect(runtime.running).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  test('a failing check or job does not stop the plugin', async () => {
    const errors: string[] = [];
    const runtime = new AooRuntime({ active: () => { throw new Error('boom'); }, jobs: [], onError: name => errors.push(name) });
    runtime.ensure(true);
    expect(errors).toEqual(['always-on check']);
    const jobs = new AooRuntime({ active: () => true, jobs: [{ name: 'j', firstMs: 1, everyMs: 1000, run: async () => { throw new Error('x'); } }], onError: name => errors.push(name) });
    jobs.ensure(true);
    await vi.advanceTimersByTimeAsync(5);
    expect(errors).toContain('j');
    jobs.stop();
  });
});

describe('a plugin that is running and idle hears about a terminal install', () => {
  const until = async (what: () => boolean) => {
    for (let i = 0; i < 100 && !what(); i++) await new Promise(r => setTimeout(r, 50));
    return what();
  };
  let stop: () => void;
  afterEach(() => stop?.());

  const idlePlugin = () => {
    const runtime = new AooRuntime({ active: () => aooActive({ env, store, home }), jobs: [{ name: 'j', firstMs: 3_600_000, everyMs: 3_600_000, run: async () => {} }], recheckMs: 3_600_000 });
    runtime.ensure(true);
    const unwatch = watchAoo(() => runtime.ensure(true), env, 20);
    stop = () => { unwatch(); runtime.stop(); };
    return runtime;
  };

  test('install arms it and uninstall disarms it, with no reload and no hook (the folder did not exist when it started)', async () => {
    const runtime = idlePlugin();
    expect(runtime.running).toBe(false);
    expect((await run('install', { name: 'watchdog', yes: true })).code).toBe(0);
    expect(await until(() => runtime.running)).toBe(true);
    expect((await run('uninstall', { name: 'watchdog', yes: true })).code).toBe(0);
    expect(await until(() => !runtime.running)).toBe(true);
  });

  test('so do enable and disable, with the folder already there', async () => {
    signalAoo(env, () => NOW);
    const runtime = idlePlugin();
    expect((await run('enable', { name: 'Plain' })).code).toBe(0);
    expect(await until(() => runtime.running)).toBe(true);
    expect((await run('disable', { name: 'Plain' })).code).toBe(0);
    expect(await until(() => !runtime.running)).toBe(true);
  });

  test('a dry run does not signal; the watcher stops cleanly', async () => {
    const runtime = idlePlugin();
    await run('install', { name: 'watchdog', dryRun: true });
    await new Promise(r => setTimeout(r, 200));
    expect(existsSync(join(env.AGENT_TEAMS_HOME!, 'aoo', 'changed'))).toBe(false);
    expect(runtime.running).toBe(false);
    stop();
  });

  test('a fresh machine where AGENT_TEAMS_HOME itself does not exist yet: the first install still arms it, uninstall disarms it', async () => {
    const fresh = join(root, 'missing', 'deeper', 'ah');
    const freshEnv = { ...env, AGENT_TEAMS_HOME: fresh };
    const freshStore = new TeamStore(join(fresh, 'teams'), undefined);
    expect(existsSync(join(root, 'missing'))).toBe(false);
    const runtime = new AooRuntime({ active: () => aooActive({ env: freshEnv, store: freshStore, home }), jobs: [{ name: 'j', firstMs: 3_600_000, everyMs: 3_600_000, run: async () => {} }], recheckMs: 3_600_000 });
    runtime.ensure(true);
    const unwatch = watchAoo(() => runtime.ensure(true), freshEnv, 20);
    stop = () => { unwatch(); runtime.stop(); };
    expect(runtime.running).toBe(false);
    const result = await runAoo('install', { name: 'watchdog', yes: true }, { ...ctx(), env: freshEnv, store: freshStore });
    expect(result.code).toBe(0);
    expect(await until(() => runtime.running)).toBe(true);
    expect((await runAoo('uninstall', { name: 'watchdog', yes: true }, { ...ctx(), env: freshEnv, store: freshStore })).code).toBe(0);
    expect(await until(() => !runtime.running)).toBe(true);
  });

  test('the watch follows the folders as they appear, and stopping it ends the calls', async () => {
    const fresh = { AGENT_TEAMS_HOME: join(root, 'a', 'b', 'ah') };
    let calls = 0;
    const unwatch = watchAoo(() => calls++, fresh, 20);
    mkdirSync(join(root, 'a'));
    await new Promise(r => setTimeout(r, 100));
    expect(calls).toBe(0);
    signalAoo(fresh);
    expect(await until(() => calls >= 1)).toBe(true);
    unwatch();
    const seen = calls;
    signalAoo(fresh);
    await new Promise(r => setTimeout(r, 150));
    expect(calls).toBe(seen);
  });
});
