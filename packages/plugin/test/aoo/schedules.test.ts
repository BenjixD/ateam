import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { runAoo, type AooContext } from '../../server/aoo/command';
import { builtinDefinitionsDir, findDefinitions, parseDefinition } from '../../server/aoo/definition';
import { readRegistry } from '../../server/aoo/registry';
import { cronProblem, DEFAULT_TURN_USD, quietTurnUsd, runsPerDay } from '../../server/aoo/schedules';
import type { Exec } from '../../server/autostart/exec';
import type { ScheduleAdmin, ScheduleRecord } from '../../server/inbox/scheduleCatchUp';
import type { Team } from '../../server/model/types';
import { TeamStore } from '../../server/team/store';

// G19: an always-on definition declares its schedules as cron; install makes them in Paseo, a second install brings them up to date, uninstall
// deletes them; status and list show each with its cron, next run and cost a day; pr-review declares none by default (the PR gate wakes it).
let root: string;
let home: string;
let env: NodeJS.ProcessEnv;
let store: TeamStore;
let paseo: ScheduleRecord[];
let calls: string[];
let live: Array<Record<string, unknown>>;
const NOW = new Date('2026-12-30T10:00:00.000Z');

const team = (id: string, name: string, extra: Partial<Team> = {}): Team => ({
  id, name, directory: `/tmp/${id}`, workspaceId: 'w', serverId: 's', createdAt: '2026-12-01T00:00:00.000Z', members: [],
  orchestrator: { sessionId: `ses_${id}`, agentId: `agent-${id}-0000`, serverId: 's', adoptedAt: '2026-12-01T00:00:00.000Z' }, ...extra,
});
const charter = (): NonNullable<Team['charter']> => ({ template: 'pr-review-team', approval: 'supervised', retire: 'auto', external: 'auto', externalTools: [], externalRead: [], members: [] });

const record = (id: string, name: string | null, agentId: string, expression: string, extra: Partial<ScheduleRecord> = {}): ScheduleRecord => ({
  id, name, prompt: 'p', cadence: { type: 'cron', expression }, target: { type: 'agent', agentId }, createdAt: NOW.toISOString(), status: 'active', updatedAt: NOW.toISOString(), expiresAt: null, maxRuns: null, runs: [], ...extra,
});
const api = (): ScheduleAdmin => ({
  list: async () => paseo,
  create: async input => { calls.push(`create ${input.name} ${input.cadence.expression}${input.cadence.timezone ? ` ${input.cadence.timezone}` : ''}`); const r = record(`s${paseo.length + 1}`, input.name, input.agentId, input.cadence.expression, { prompt: input.prompt, cadence: input.cadence }); paseo.push(r); return r; },
  update: async input => { calls.push(`update ${input.id} ${input.cadence?.expression}`); const r = paseo.find(x => x.id === input.id)!; if (input.cadence) r.cadence = input.cadence; if (input.prompt) r.prompt = input.prompt; return r; },
  delete: async id => { calls.push(`delete ${id}`); paseo = paseo.filter(r => r.id !== id); },
  runOnce: async () => undefined,
});
const exec: Exec = async (_file, args) => {
  if (args[0] === 'schedule') return { code: 0, stdout: JSON.stringify(live), stderr: '', timedOut: false };
  return { code: 0, stdout: JSON.stringify([{ id: 'agent-pr-0000', status: 'idle' }]), stderr: '', timedOut: false };
};
const ctx = (extra: Partial<AooContext> = {}): AooContext => ({
  env, store, now: () => NOW, home, exec, schedules: api(), print: () => {},
  launchd: { present: () => true, run: async () => ({ ok: true, text: '' }) }, ...extra,
});
const run = (action: Parameters<typeof runAoo>[0], args: Parameters<typeof runAoo>[1], extra: Partial<AooContext> = {}) => runAoo(action, args, ctx(extra));
const install = (extra: string[] = []) => run('install', { name: 'pr-review', team: 'PR watcher', set: ['repos=a/b', ...extra], yes: true });

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'agent-teams-aoo-install-'));
  home = join(root, 'home');
  mkdirSync(home, { recursive: true });
  env = { AGENT_TEAMS_HOME: join(root, 'ah'), XDG_CONFIG_HOME: join(root, 'cfg') };
  store = new TeamStore(join(root, 'ah', 'teams'), undefined);
  store.save(team('pr', 'PR watcher', { charter: charter() }));
  paseo = [];
  calls = [];
  live = [];
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('the cron of a schedule', () => {
  test('runs a day: every 15 minutes is 96, hourly 24, weekdays at nine is 5/7 of one, a time zone does not change the count', () => {
    const from = NOW.getTime();
    expect(runsPerDay('*/15 * * * *', undefined, from)).toBe(96);
    expect(runsPerDay('0 * * * *', 'America/New_York', from)).toBe(24);
    expect(runsPerDay('0 9 * * 1-5', 'UTC', from)).toBeCloseTo(5 / 7, 5);
    expect(runsPerDay('0 0 1 6 *', 'UTC', from)).toBe(0);
  });

  test('a cron or time zone that is not one is told', () => {
    expect(cronProblem('0 * * * *', 'America/New_York')).toBeUndefined();
    expect(cronProblem('every hour')).toMatch(/not a cron expression/);
    expect(cronProblem('0 * * * *', 'Mars/Base')).toMatch(/not a time zone/);
  });

  test('a quiet turn costs what this orchestrator\'s own quiet turns cost once it has three, else the measured default', () => {
    const folder = join(root, 'f');
    mkdirSync(folder);
    expect(quietTurnUsd(folder)).toBe(DEFAULT_TURN_USD);
    const turn = (estCost: number, extra: object = {}) => JSON.stringify({ k: 'turn', label: 'orchestrator', tasks: [], toolCalls: 1, estCost, ...extra });
    writeFileSync(join(folder, 'metrics.jsonl'), [turn(0.1), turn(0.3), turn(5, { toolCalls: 16 }), turn(7, { trigger: 'compaction' })].join('\n'));
    expect(quietTurnUsd(folder)).toBe(DEFAULT_TURN_USD);
    writeFileSync(join(folder, 'metrics.jsonl'), [turn(0.1), turn(0.3), turn(0.2), turn(5, { toolCalls: 16 }), turn(7, { trigger: 'compaction' })].join('\n'));
    expect(quietTurnUsd(folder)).toBeCloseTo(0.2, 5);
  });
});

describe('a definition declares schedules (C1)', () => {
  const parse = (step: object, settings: object = {}) => parseDefinition({ name: 'x', description: 'd', settings, steps: [step] }, '/nowhere', 'yours');

  test('a schedule has a name, a cron (and a time zone) and a prompt; a cron that is wrong or a name that is missing is refused', () => {
    expect(parse({ type: 'schedule', name: 'daily', cron: '0 9 * * *', timezone: 'America/New_York', prompt: 'look' })).toMatchObject({ steps: [{ type: 'schedule', name: 'daily', cron: '0 9 * * *', timezone: 'America/New_York' }] });
    expect(parse({ type: 'schedule', name: 'daily', cron: 'nine', prompt: 'look' })).toMatch(/not a cron expression/);
    expect(parse({ type: 'schedule', cron: '0 9 * * *', prompt: 'look' })).toMatch(/"name"/);
    expect(parse({ type: 'schedule', name: 'daily', cron: '0 9 * * *' })).toMatch(/"prompt"/);
    expect(parse({ type: 'schedule', name: 'daily', cron: '0 9 * * *', timezone: 'Mars/Base', prompt: 'look' })).toMatch(/not a time zone/);
  });

  test('an opt-in schedule takes its cron from a setting that exists', () => {
    expect(parse({ type: 'schedule', name: 'sweep', cron: '0 * * * *', optIn: true, prompt: 'p' })).toMatch(/takes its cron from a setting/);
    expect(parse({ type: 'schedule', name: 'sweep', cron: '{{sweep}}', optIn: true, prompt: 'p' })).toMatch(/not a setting/);
    expect(parse({ type: 'schedule', name: 'sweep', cron: '{{sweep}}', optIn: true, prompt: 'p' }, { sweep: { type: 'string', description: 'd' } })).toMatchObject({ steps: [{ optIn: true }] });
  });

  describe('a definition of yours with a fixed schedule', () => {
    beforeEach(() => {
      const dir = join(env.AGENT_TEAMS_HOME!, 'aoo', 'daily-look');
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'aoo.json'), JSON.stringify({
        name: 'daily-look', description: 'looks once a day',
        steps: [{ type: 'always-on', budget: 3 }, { type: 'schedule', name: 'morning', cron: '0 9 * * 1-5', timezone: 'America/New_York', prompt: 'Look at the board.' }],
      }));
    });
    const dailyInstall = () => run('install', { name: 'daily-look', team: 'PR watcher', yes: true });

    test('install creates it on the team\'s orchestrator and shows its cost; the dry run asks nothing of Paseo and changes nothing', async () => {
      const dry = await run('install', { name: 'daily-look', team: 'PR watcher', dryRun: true });
      expect(dry.out).toMatch(/schedule:morning: create "daily-look-morning" at "0 9 \* \* 1-5" \(America\/New_York\) on PR watcher's orchestrator: 0\.7 runs\/day, about \$0\.14\/day/);
      expect(calls).toEqual([]);
      const result = await dailyInstall();
      expect(result.code).toBe(0);
      expect(calls).toEqual(['create daily-look-morning 0 9 * * 1-5 America/New_York']);
      expect(paseo[0]).toMatchObject({ name: 'daily-look-morning', target: { agentId: 'agent-pr-0000' } });
      expect(readRegistry(env)!['daily-look']!.added.find(i => i.key === 'schedule:morning')!.schedule).toMatchObject({ id: 's1', cron: '0 9 * * 1-5', timezone: 'America/New_York' });
    });

    test('a second install changes nothing; a changed cron updates the same schedule in place; one deleted in Paseo is made again', async () => {
      await dailyInstall();
      calls.length = 0;
      expect((await dailyInstall()).out).toContain('already installed');
      expect(calls).toEqual([]);
      const file = join(env.AGENT_TEAMS_HOME!, 'aoo', 'daily-look', 'aoo.json');
      writeFileSync(file, readFileSync(file, 'utf8').replace('0 9 * * 1-5', '30 8 * * 1-5'));
      expect((await run('install', { name: 'daily-look', team: 'PR watcher', dryRun: true })).out).toMatch(/schedule:morning: update "daily-look-morning" \(s1\) to "30 8 \* \* 1-5"/);
      expect(calls).toEqual([]);
      await dailyInstall();
      expect(calls).toEqual(['update s1 30 8 * * 1-5']);
      expect(paseo).toHaveLength(1);
      expect(readRegistry(env)!['daily-look']!.added.filter(i => i.key === 'schedule:morning')).toHaveLength(1);
      paseo = [];
      calls.length = 0;
      expect((await run('install', { name: 'daily-look', team: 'PR watcher', dryRun: true })).out).toMatch(/the one made earlier is gone from Paseo/);
      await dailyInstall();
      expect(calls).toEqual(['create daily-look-morning 30 8 * * 1-5 America/New_York']);
    });

    test('uninstall deletes it; a schedule already gone is not an error', async () => {
      await dailyInstall();
      const dry = await run('uninstall', { name: 'daily-look', dryRun: true });
      expect(dry.out).toContain('schedule:morning: delete the Paseo schedule "daily-look-morning" (s1)');
      expect(paseo).toHaveLength(1);
      calls.length = 0;
      const result = await run('uninstall', { name: 'daily-look', yes: true });
      expect(result.code).toBe(0);
      expect(calls).toEqual(['delete s1']);
      expect(paseo).toEqual([]);
      expect(readRegistry(env)!['daily-look']).toBeUndefined();
    });

    test('a live edit (cron, time zone, prompt) is drift: the install says so and puts the declared one back', async () => {
      await dailyInstall();
      for (const edit of [(r: ScheduleRecord) => { r.cadence = { type: 'cron', expression: '0 * * * *', timezone: 'America/New_York' }; }, (r: ScheduleRecord) => { r.cadence = { type: 'cron', expression: '0 9 * * 1-5' }; }, (r: ScheduleRecord) => { r.prompt = 'something else'; }]) {
        edit(paseo[0]!);
        calls.length = 0;
        expect((await run('install', { name: 'daily-look', team: 'PR watcher', dryRun: true })).out).toMatch(/schedule:morning: update/);
        await dailyInstall();
        expect(calls).toEqual(['update s1 0 9 * * 1-5']);
        expect(paseo[0]).toMatchObject({ prompt: 'Look at the board.', cadence: { expression: '0 9 * * 1-5', timezone: 'America/New_York' } });
      }
      calls.length = 0;
      expect((await dailyInstall()).out).toContain('already installed');
    });

    test('the catch-up made it again under a new id for a replaced orchestrator: status shows that one as declared, a reinstall keeps its id, uninstall deletes it', async () => {
      await dailyInstall();
      paseo[0]!.status = 'completed';
      paseo[0]!.target = { type: 'agent', agentId: 'agent-old-0000' };
      paseo.push(record('s9', 'daily-look-morning', 'agent-pr-0000', '0 9 * * 1-5', { prompt: 'Look at the board.', cadence: { type: 'cron', expression: '0 9 * * 1-5', timezone: 'America/New_York' } }));
      live = [{ id: 's1', name: 'daily-look-morning', cadence: 'cron:0 9 * * 1-5 (America/New_York)', target: 'agent:agent-ol', status: 'completed' }, { id: 's9', name: 'daily-look-morning', cadence: 'cron:0 9 * * 1-5 (America/New_York)', target: 'agent:agent-p', status: 'active', nextRunAt: '2026-12-31T14:00:00.000Z' }];
      const status = (await run('status', { name: 'PR watcher', json: true })).json as { schedules: Array<Record<string, unknown>> };
      expect(status.schedules).toEqual([expect.objectContaining({ kind: 'declared', id: 's9', status: 'active' })]);
      calls.length = 0;
      await dailyInstall();
      expect(calls).toEqual(['update s9 0 9 * * 1-5']);
      expect(readRegistry(env)!['daily-look']!.added.find(i => i.key === 'schedule:morning')!.schedule!.id).toBe('s9');
      calls.length = 0;
      expect((await dailyInstall()).out).toContain('already installed');
      await run('uninstall', { name: 'daily-look', yes: true });
      expect(paseo.filter(r => r.status !== 'completed')).toEqual([]);
    });

    test('uninstall after the catch-up recreated it, before any reinstall, still deletes the live schedule', async () => {
      await dailyInstall();
      paseo[0]!.status = 'completed';
      paseo.push(record('s9', 'daily-look-morning', 'agent-pr-0000', '0 9 * * 1-5'));
      await run('uninstall', { name: 'daily-look', yes: true });
      expect(paseo.find(r => r.id === 's9')).toBeUndefined();
    });

    test('Paseo\'s list cannot be read and the declared cron changed: the one made earlier is changed by its id, not made twice', async () => {
      await dailyInstall();
      const file = join(env.AGENT_TEAMS_HOME!, 'aoo', 'daily-look', 'aoo.json');
      writeFileSync(file, readFileSync(file, 'utf8').replace('0 9 * * 1-5', '30 8 * * 1-5'));
      calls.length = 0;
      const blind = { ...api(), list: async () => { throw new Error('daemon down'); } };
      await run('install', { name: 'daily-look', team: 'PR watcher', yes: true }, { schedules: blind });
      expect(calls).toEqual(['update s1 30 8 * * 1-5']);
      expect(paseo).toHaveLength(1);
    });

    test('an update that fails when the list is blind creates nothing: it fails closed, or creates only once Paseo shows the schedule absent', async () => {
      await dailyInstall();
      const file = join(env.AGENT_TEAMS_HOME!, 'aoo', 'daily-look', 'aoo.json');
      writeFileSync(file, readFileSync(file, 'utf8').replace('0 9 * * 1-5', '30 8 * * 1-5'));
      const asks = (listing: Array<'down' | 'ok'>, updateFails: boolean): ScheduleAdmin => {
        let n = 0;
        return { ...api(), list: async () => { if (listing[n++] === 'down') throw new Error('daemon down'); return paseo; }, update: async input => { calls.push(`update ${input.id}`); if (updateFails) { throw new Error('timed out'); } return paseo[0]!; } };
      };
      const go = (schedules: ScheduleAdmin) => run('install', { name: 'daily-look', team: 'PR watcher', yes: true }, { schedules });
      calls.length = 0;
      // the update may have been applied and its answer lost, and the list stays blind
      expect((await go(asks(['down', 'down'], true))).out ?? '').not.toContain('installed');
      expect(calls).toEqual(['update s1']);
      expect(paseo).toHaveLength(1);
      // a transient failure, and the schedule is plainly still there
      calls.length = 0;
      await go(asks(['down', 'ok'], true));
      expect(calls).toEqual(['update s1']);
      expect(paseo).toHaveLength(1);
      expect(readRegistry(env)!['daily-look']!.added.find(i => i.key === 'schedule:morning')!.schedule).toMatchObject({ id: 's1', cron: '0 9 * * 1-5' });
      // Paseo shows it absent: a new one is made, once
      paseo = [];
      calls.length = 0;
      await go(asks(['down', 'ok'], true));
      expect(calls).toEqual(['update s1', 'create daily-look-morning 30 8 * * 1-5 America/New_York']);
      expect(paseo).toHaveLength(1);
    });

    test('without a team it waits for one, and says so; no schedule is made', async () => {
      const result = await run('install', { name: 'daily-look', yes: true });
      expect(result.out).toMatch(/schedule:morning, which wait for a team/);
      expect(calls).toEqual([]);
    });
  });
});

describe('pr-review declares no model poll by default; the PR gate wakes it (C3)', () => {
  test('its definition has one schedule, opt-in, and the free PR gate is among what it needs', () => {
    const def = findDefinitions(env).definitions.find(d => d.name === 'pr-review')!;
    const schedules = def.steps.filter(s => s.type === 'schedule');
    expect(schedules).toHaveLength(1);
    expect(schedules[0]).toMatchObject({ name: 'sweep', optIn: true, cron: '{{sweep}}' });
    expect(def.requires).toContain('pr-gate');
  });

  test('installed as it comes, it makes no schedule and does not ask Paseo; it says how to turn a sweep on', async () => {
    let asked = 0;
    const counting: ScheduleAdmin = { ...api(), list: async () => { asked++; return paseo; } };
    const plan = await run('install', { name: 'pr-review', team: 'PR watcher', set: ['repos=a/b'], dryRun: true }, { schedules: counting });
    expect(plan.out).toMatch(/pr-review: schedule:sweep: not turned on .*--set sweep="<cron>"/);
    const result = await run('install', { name: 'pr-review', team: 'PR watcher', set: ['repos=a/b'], yes: true }, { schedules: counting });
    expect(result.code).toBe(0);
    expect(calls).toEqual([]);
    expect(asked).toBe(0);
    expect(paseo).toEqual([]);
  });

  test('--set sweep="0 * * * *" turns it on with its cost: 24 runs a day', async () => {
    const dry = await run('install', { name: 'pr-review', team: 'PR watcher', set: ['repos=a/b', 'sweep=0 * * * *'], dryRun: true });
    expect(dry.out).toMatch(/schedule:sweep: create "pr-review-sweep" at "0 \* \* \* \*" \(UTC\) on PR watcher's orchestrator: 24 runs\/day, about \$4\.80\/day/);
    const result = await install(['sweep=0 * * * *']);
    expect(result.code).toBe(0);
    expect(calls).toEqual(['create pr-review-sweep 0 * * * *']);
    const bad = await run('install', { name: 'pr-review', team: 'PR watcher', set: ['repos=a/b', 'sweep=hourly'], dryRun: true });
    expect(bad.code).toBe(2);
    expect(bad.err).toMatch(/not a cron expression/);
  });

  test('its team template tells the orchestrator to make no schedule or poll of its own', () => {
    const text = readFileSync(join(builtinDefinitionsDir(env)!, 'pr-review', 'pr-review-team.md'), 'utf8');
    expect(text).toMatch(/woken by the PR gate, which costs nothing/);
    expect(text).toMatch(/Create no schedule, heartbeat or poll on your own initiative/);
  });
});

describe('status and list show each schedule with its cron, next run and cost a day (C2)', () => {
  const sweepRow = { id: 's1', name: 'pr-review-sweep', cadence: 'cron:0 * * * * (UTC)', target: 'agent:agent-p', status: 'active', nextRunAt: '2026-12-30T11:00:00.000Z' };
  const pollRow = { id: 'p9', name: 'pr-watch-inbox-15m', cadence: 'cron:*/15 * * * * (America/New_York)', target: 'agent:agent-p', status: 'active', nextRunAt: '2026-12-30T10:15:00.000Z' };

  test('a team with no schedule says nothing wakes it on a clock; with a gate.json it says the gate wakes it', async () => {
    await install();
    const text = (await run('status', { name: 'PR watcher' })).out!;
    expect(text).toContain('schedules: none (it is woken by the PR gate, which costs nothing, and nothing wakes it on a clock)');
  });

  test('a declared one shows cron, time zone, state, next run and the estimate; the registry and Paseo are both read', async () => {
    await install(['sweep=0 * * * *']);
    live = [{ ...sweepRow, id: 's1' }];
    const status = (await run('status', { name: 'PR watcher', json: true })).json as { schedules: Array<Record<string, unknown>>; schedulesUsdPerDay: number };
    expect(status.schedules).toEqual([expect.objectContaining({ kind: 'declared', by: 'pr-review', name: 'pr-review-sweep', cron: '0 * * * *', status: 'active', nextRunAt: '2026-12-30T11:00:00.000Z', runsPerDay: 24 })]);
    expect(status.schedulesUsdPerDay).toBeCloseTo(4.8, 5);
    const text = (await run('status', { name: 'PR watcher' })).out!;
    expect(text).toContain('schedules: 1, about $4.80/day');
    expect(text).toMatch(/pr-review-sweep {2}cron "0 \* \* \* \*" \(UTC\) {2}active, next 2026-12-30 11:00Z {2}24 runs\/day, about \$4\.80\/day at \$0\.20 a quiet turn/);
  });

  test('a schedule that nothing declared but that wakes the orchestrator is shown, with its cost, as declared by no definition', async () => {
    await install();
    live = [pollRow, { ...pollRow, id: 'other', target: 'agent:zzzzzzz' }];
    const text = (await run('status', { name: 'PR watcher' })).out!;
    expect(text).toContain('schedules: 1, about $19.20/day');
    expect(text).toMatch(/pr-watch-inbox-15m .*96 runs\/day, about \$19\/day.*\[declared by no definition\]/);
    expect(text).not.toContain('other');
  });

  test('a declared one that Paseo does not have is marked missing, and Paseo not answering is unknown, not a guess', async () => {
    await install(['sweep=0 * * * *']);
    expect((await run('status', { name: 'PR watcher' })).out).toMatch(/pr-review-sweep .* missing .*run the install again/);
    const down = (await run('status', { name: 'PR watcher', json: true }, { exec: async () => ({ code: 1, stdout: '', stderr: 'down', timedOut: false }) })).json as { schedules: Array<{ status: string }> };
    expect(down.schedules[0]!.status).toBe('unknown');
    expect((await run('status', { name: 'PR watcher' }, { exec: async () => ({ code: 1, stdout: '', stderr: 'down', timedOut: false }) })).out).toMatch(/schedules: 1, about/);
  });

  test('with no declared schedule and Paseo not answering, status says unknown, not none', async () => {
    await install();
    expect((await run('status', { name: 'PR watcher' }, { exec: async () => ({ code: 1, stdout: '', stderr: 'down', timedOut: false }) })).out).toMatch(/schedules: unknown \(Paseo could not be asked/);
  });

  test('a paused one costs nothing; list has a column with the count and the cost a day', async () => {
    await install(['sweep=0 * * * *']);
    live = [{ ...sweepRow, status: 'paused', nextRunAt: null }, pollRow];
    const list = (await run('list', {})).out!;
    expect(list).toMatch(/SCHEDULES/);
    expect(list).toMatch(/PR watcher .* 2, ~\$19\.20\/day /);
    const rows = (await run('list', { json: true })).json as Array<{ schedulesUsdPerDay: number }>;
    expect(rows[0]!.schedulesUsdPerDay).toBeCloseTo(19.2, 5);
    expect(list).toMatch(/PR watcher: pr-review-sweep {2}cron "0 \* \* \* \*" \(UTC\) {2}paused {2}paused: costs nothing/);
    expect(list).toMatch(/PR watcher: pr-watch-inbox-15m {2}cron "\*\/15 \* \* \* \*" \(America\/New_York\) {2}active, next 2026-12-30 10:15Z {2}96 runs\/day, about \$19\/day/);
  });
});
