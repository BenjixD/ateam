import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { belongsTo, BudgetGuard, Inbox, localDay, spentOn, Teller } from '../../server/inbox';
import type { Exec } from '../../server/autostart/exec';
import { fail, fakeExec, makeTeam, NOW, ok, teamsFolder, tmp } from './helpers';

const FIXTURE = join(__dirname, '..', 'fixtures', 'inbox', 'metrics.jsonl');
const DAY = 24 * 3_600_000;

type Row = { id: string; name: string; target: string; status: string };
const rows = (): Row[] => [
  { id: 'ff1cf7c1', name: 'pr-review-hourly', target: 'agent:8143e86', status: 'active' },
  { id: 'aa000001', name: 'aoo-t1t1t1t1-discover', target: 'new-agent', status: 'active' },
  { id: 'bb000002', name: 'user-paused', target: 'agent:9664020', status: 'paused' },
  { id: 'cc000003', name: 'someone-elses', target: 'agent:ffffffff', status: 'active' },
  { id: 'dd000004', name: 'finished', target: 'agent:8143e86', status: 'completed' },
];

/** A Paseo that holds schedules and answers `schedule ls|pause|resume` as the CLI does. */
function fakePaseo(initial: Row[] = rows()) {
  const schedules = initial.map(r => ({ ...r }));
  const { exec, calls } = fakeExec((_file, args) => {
    const [group, verb, id] = args;
    if (group !== 'schedule') return fail(2, 'unknown');
    if (verb === 'ls') return ok(JSON.stringify(schedules));
    const row = schedules.find(r => r.id === id);
    if (!row) return fail(1, 'Schedule not found');
    if (verb === 'pause') { row.status = 'paused'; return ok(); }
    if (verb === 'resume') { row.status = 'active'; return ok(); }
    return fail(2, 'unknown');
  });
  return { exec: exec as Exec, calls, schedules, status: (id: string) => schedules.find(r => r.id === id)?.status };
}

function world(options: { charter?: Record<string, unknown> | null; metrics?: boolean } = {}) {
  const root = tmp('budget');
  const team = makeTeam('t1t1t1t1-0000-0000-0000-000000000000', {}, options.charter === undefined ? { alwaysOn: true, dailyBudget: 5 } : options.charter);
  const teams = teamsFolder(root, [team]);
  if (options.metrics !== false) copyFileSync(FIXTURE, join(root, team.id, 'metrics.jsonl'));
  let clock = NOW;
  const inbox = new Inbox({ file: join(root, 'inbox.jsonl'), now: () => clock });
  const notifications = fakeExec();
  const teller = new Teller({ inbox, now: () => clock, notify: { exec: notifications.exec, platform: 'darwin', env: { PATH: '/nowhere' }, extraDirs: [] } });
  const paseo = fakePaseo();
  const guard = new BudgetGuard({ teller, teams, exec: paseo.exec, paseo: 'paseo', now: () => clock });
  return { root, team, teams, inbox, notifications, paseo, guard, tick: (ms: number) => { clock += ms; }, statePath: join(root, team.id, 'budget.json') };
}

describe('spentOn', () => {
  const text = readFileSync(FIXTURE, 'utf8');
  const today = localDay(NOW);

  test('sums the cost of the day\'s turns once each, ignoring other days, unmeasured turns, unrecorded turns, other lines and a torn last line', () => {
    expect(spentOn(text, today)).toBeCloseTo(5.25, 6);
    expect(spentOn(text, localDay(NOW - DAY))).toBeCloseTo(4, 6);
    expect(spentOn(text, localDay(NOW + 5 * DAY))).toBe(0);
    expect(spentOn('', today)).toBe(0);
  });
});

describe('belongsTo', () => {
  const team = makeTeam('t1t1t1t1-0000-0000-0000-000000000000');
  test('a schedule is the team\'s when it targets one of its agents or is named for it', () => {
    expect(belongsTo(team, { id: 'x', target: 'agent:8143e86' })).toBe(true);
    expect(belongsTo(team, { id: 'x', target: 'agent:9664020' })).toBe(true);
    expect(belongsTo(team, { id: 'x', target: 'agent:ffffffff' })).toBe(false);
    expect(belongsTo(team, { id: 'x', name: 'aoo-t1t1t1t1-discover', target: 'new-agent' })).toBe(true);
    expect(belongsTo(team, { id: 'x', name: 'aoo-team-t1t1-x', target: 'new-agent' })).toBe(true);
    expect(belongsTo(team, { id: 'x', name: 'pr-review-hourly', target: 'new-agent' })).toBe(false);
    expect(belongsTo(team, { id: 'x', target: 'agent:ab' })).toBe(false);
  });
});

describe('BudgetGuard (C4)', () => {
  test('at the cap it pauses the team\'s active schedules and heartbeats, writes an inbox entry and shows a notification', async () => {
    const w = world();
    const [outcome] = await w.guard.run();
    expect(outcome).toMatchObject({ action: 'paused', capUsd: 5 });
    expect((outcome as { spentUsd: number }).spentUsd).toBeCloseTo(5.25, 6);
    // The team's: the heartbeat of its orchestrator (8143e86) and the named one. Not the user's paused one, not another team's, not a finished one.
    expect(w.paseo.status('ff1cf7c1')).toBe('paused');
    expect(w.paseo.status('aa000001')).toBe('paused');
    expect(w.paseo.status('cc000003')).toBe('active');
    expect(w.paseo.status('dd000004')).toBe('completed');
    const entries = w.inbox.list();
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ team: w.team.id, kind: 'budget', read: false });
    expect(entries[0]!.title).toBe('Daily budget reached: $5.25 of $5.00');
    expect(entries[0]!.summary).toContain('ff1cf7c1');
    expect(w.notifications.calls).toHaveLength(1);
    expect(JSON.parse(readFileSync(w.statePath, 'utf8'))).toMatchObject({ day: localDay(NOW), scheduleIds: ['ff1cf7c1', 'aa000001'] });
  });

  test('under the cap it does nothing at all', async () => {
    const w = world({ charter: { alwaysOn: true, dailyBudget: 6 } });
    expect(await w.guard.run()).toMatchObject([{ action: 'ok', capUsd: 6 }]);
    expect(w.paseo.calls).toEqual([]);
    expect(w.inbox.list()).toEqual([]);
    expect(existsSync(w.statePath)).toBe(false);
  });

  test('a team that is not always-on, or has ended, is left alone however much it spent', async () => {
    const normal = world({ charter: { dailyBudget: 1 } });
    expect(await normal.guard.run()).toEqual([]);
    const none = world({ charter: null });
    expect(await none.guard.run()).toEqual([]);
    expect(normal.paseo.calls).toEqual([]);
  });

  test('with no budget set the default of $5 applies', async () => {
    const w = world({ charter: { alwaysOn: true } });
    expect(await w.guard.run()).toMatchObject([{ action: 'paused', capUsd: 5 }]);
  });

  test('a second pass the same day pauses nothing more and does not tell the inbox again', async () => {
    const w = world();
    await w.guard.run();
    w.paseo.calls.length = 0;
    w.tick(3_600_000);
    expect(await w.guard.run()).toMatchObject([{ action: 'still-paused', paused: ['ff1cf7c1', 'aa000001'] }]);
    expect(w.paseo.calls.every(c => c.includes('schedule ls'))).toBe(true);
    expect(w.inbox.list()).toHaveLength(1);
  });

  test('a schedule made after the pause is paused too, with its own entry', async () => {
    const w = world();
    await w.guard.run();
    w.paseo.schedules.push({ id: 'ee000005', name: 'aoo-t1t1t1t1-later', target: 'new-agent', status: 'active' });
    w.tick(60_000);
    expect(await w.guard.run()).toMatchObject([{ action: 'paused', paused: ['ee000005'] }]);
    expect(w.paseo.status('ee000005')).toBe('paused');
    expect(JSON.parse(readFileSync(w.statePath, 'utf8')).scheduleIds).toEqual(['ff1cf7c1', 'aa000001', 'ee000005']);
    expect(w.inbox.list()).toHaveLength(2);
  });

  test('the next day it resumes exactly what it paused, never one the user paused, tells the inbox and forgets', async () => {
    const w = world();
    await w.guard.run();
    w.tick(DAY);
    const outcome = await w.guard.run();
    expect(outcome).toMatchObject([{ action: 'resumed', resumed: ['ff1cf7c1', 'aa000001'] }]);
    expect(w.paseo.status('ff1cf7c1')).toBe('active');
    expect(w.paseo.status('aa000001')).toBe('active');
    expect(w.paseo.status('bb000002')).toBe('paused');
    expect(existsSync(w.statePath)).toBe(false);
    const titles = w.inbox.list().map(e => e.title);
    expect(titles).toEqual(['Daily budget reached: $5.25 of $5.00', 'New day: schedules resumed']);
  });

  test('a schedule the user resumed or deleted meanwhile is not touched again; one that cannot be resumed is retried', async () => {
    const w = world();
    await w.guard.run();
    w.paseo.schedules.find(r => r.id === 'ff1cf7c1')!.status = 'active';
    w.paseo.schedules.splice(w.paseo.schedules.findIndex(r => r.id === 'dd000004'), 1);
    w.tick(DAY);
    await w.guard.run();
    expect(w.paseo.calls.filter(c => c.includes('schedule resume'))).toEqual(['paseo schedule resume aa000001']);

    const w2 = world();
    await w2.guard.run();
    w2.tick(DAY);
    const failing = new BudgetGuard({ teller: new Teller({ inbox: w2.inbox, notify: { exec: w2.notifications.exec, platform: 'darwin', env: { PATH: '/x' }, extraDirs: [] } }), teams: w2.teams, now: () => NOW + DAY, paseo: 'paseo', exec: async (f, args, o) => (args[1] === 'resume' && args[2] === 'aa000001' ? fail(1, 'busy') : w2.paseo.exec(f, args, o)) });
    expect(await failing.run()).toMatchObject([{ action: 'resumed', resumed: ['ff1cf7c1'] }]);
    expect(JSON.parse(readFileSync(w2.statePath, 'utf8'))).toMatchObject({ scheduleIds: ['aa000001'] });
    const again = new BudgetGuard({ teller: new Teller({ inbox: w2.inbox, notify: { exec: w2.notifications.exec, platform: 'darwin', env: { PATH: '/x' }, extraDirs: [] } }), teams: w2.teams, now: () => NOW + DAY + 60_000, paseo: 'paseo', exec: w2.paseo.exec });
    await again.run();
    expect(w2.paseo.status('aa000001')).toBe('active');
    expect(existsSync(w2.statePath)).toBe(false);
  });

  test('over the cap again on the new day, it pauses again (the day\'s spend is of that day only)', async () => {
    const w = world();
    await w.guard.run();
    w.tick(DAY);
    // The day after, the journal gets a turn that costs the whole budget.
    writeFileSync(join(w.root, w.team.id, 'metrics.jsonl'), readFileSync(FIXTURE, 'utf8') + `${JSON.stringify({ k: 'turn', key: 'x:t9', label: 'orchestrator', agent: 'x', provider: 'opencode', at: new Date(NOW + DAY).toISOString(), tasks: [], tokens: { cost: 6 } })}\n`);
    expect(await w.guard.run()).toMatchObject([{ action: 'paused', paused: ['ff1cf7c1', 'aa000001'] }]);
    expect(JSON.parse(readFileSync(w.statePath, 'utf8')).day).toBe(localDay(NOW + DAY));
  });

  test('with no journal nothing is spent; when paseo fails the outcome is an error and the state is not written', async () => {
    const empty = world({ metrics: false });
    expect(await empty.guard.run()).toMatchObject([{ action: 'ok', spentUsd: 0 }]);
    const w = world();
    const broken = new BudgetGuard({ teller: new Teller({ inbox: w.inbox, notify: { exec: w.notifications.exec, platform: 'darwin', env: { PATH: '/x' }, extraDirs: [] } }), teams: w.teams, now: () => NOW, paseo: 'paseo', exec: async () => fail(1, 'daemon down') });
    expect(await broken.run()).toMatchObject([{ action: 'error' }]);
    expect(existsSync(w.statePath)).toBe(false);
    expect(w.inbox.list()).toEqual([]);
  });

  test('it never deletes or edits a schedule: only ls, pause and resume are run', async () => {
    const w = world();
    await w.guard.run();
    w.tick(DAY);
    await w.guard.run();
    const verbs = new Set(w.paseo.calls.map(c => c.split(' ')[2]));
    expect([...verbs].every(v => ['ls', 'pause', 'resume'].includes(v!))).toBe(true);
  });
});
