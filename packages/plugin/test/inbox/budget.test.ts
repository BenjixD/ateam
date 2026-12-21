import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { belongsTo, BudgetGuard, Inbox, localDay, spentOn, Teller } from '../../server/inbox';
import type { Exec } from '../../server/autostart/exec';
import { pauseAlwaysOn, resumeAlwaysOn } from '../../server/team/alwaysOn';
import { fail, fakeExec, makeTeam, NOW, ok, teamStore, tmp } from './helpers';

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

function world(options: { alwaysOn?: Record<string, unknown> | null; metrics?: boolean } = {}) {
  const root = tmp('budget');
  const team = makeTeam('t1t1t1t1-0000-0000-0000-000000000000', {}, options.alwaysOn === undefined ? { dailyBudget: 5 } : options.alwaysOn);
  const store = teamStore(root, [team]);
  if (options.metrics !== false) copyFileSync(FIXTURE, join(store.folder(team.id), 'metrics.jsonl'));
  let clock = NOW;
  const inbox = new Inbox({ file: join(root, 'inbox.jsonl'), now: () => clock });
  const notifications = fakeExec();
  const teller = new Teller({ inbox, now: () => clock, notify: { exec: notifications.exec, platform: 'darwin', env: { PATH: '/nowhere' }, extraDirs: [] } });
  const paseo = fakePaseo();
  const guardWith = (exec: Exec, at: () => number = () => clock) => new BudgetGuard({ teller, store, exec, paseo: 'paseo', now: at, daemonSchedule: async () => { throw new Error('no daemon in tests'); } });
  const guard = guardWith(paseo.exec);
  const alwaysOn = () => store.get(team.id)!.alwaysOn;
  return { root, team, store, inbox, notifications, paseo, guard, guardWith, alwaysOn, tick: (ms: number) => { clock += ms; }, statePath: join(store.folder(team.id), 'budget.json') };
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

  test('turns before `since` (before the team became always-on) are left out', () => {
    expect(spentOn(text, today, new Date(NOW + DAY).toISOString())).toBe(0);
    expect(spentOn(text, today, new Date(NOW - 10 * DAY).toISOString())).toBeCloseTo(5.25, 6);
    expect(spentOn(text, today, 'not a date')).toBeCloseTo(5.25, 6);
  });
});

describe('what the budget counts (G7 C4)', () => {
  const line = (extra: Record<string, unknown>) => JSON.stringify({ k: 'turn', key: `k${Math.random()}`, label: 'orchestrator', agent: 'a', provider: 'opencode', at: new Date(NOW).toISOString(), tasks: [], ...extra });
  const text = [
    line({ trigger: 'schedule', tokens: { input: 1, output: 1, reasoning: 0, cacheRead: 0, cacheWrite: 0, cost: 1 } }),
    line({ trigger: 'user', tokens: { input: 1, output: 1, reasoning: 0, cacheRead: 0, cacheWrite: 0, cost: 8 } }),
    line({ trigger: 'task', tokens: { input: 1, output: 1, reasoning: 0, cacheRead: 0, cacheWrite: 0, cost: 3 } }),
  ].join('\n') + '\n';
  const today = localDay(NOW);

  test('by default every turn counts (what the user typed too); `autonomous` counts only the turns nobody asked for; untagged lines count only under `all`', () => {
    expect(spentOn(text, today)).toBe(12);
    expect(spentOn(text, today, undefined, 'autonomous')).toBe(1);
    expect(spentOn(text, today, undefined, 'all')).toBe(12);
    expect(spentOn(text + line({ tokens: { input: 1, output: 1, reasoning: 0, cacheRead: 0, cacheWrite: 0, cost: 2 } }) + '\n', today, undefined, 'autonomous')).toBe(1);
    expect(spentOn(text + line({ tokens: { input: 1, output: 1, reasoning: 0, cacheRead: 0, cacheWrite: 0, cost: 2 } }) + '\n', today)).toBe(14);
    expect(spentOn(text + line({ tokens: { input: 1, output: 1, reasoning: 0, cacheRead: 0, cacheWrite: 0, cost: 2 } }) + '\n', today, undefined, 'all')).toBe(14);
  });

  test('a user-asked $11 does not pause an `autonomous`-budget team; the same under the default (all) does, and the note says what it counted and how sure it is', async () => {
    const quiet = world({ metrics: false, alwaysOn: { dailyBudget: 5, budgetCounts: 'autonomous' } });
    writeFileSync(join(quiet.store.folder(quiet.team.id), 'metrics.jsonl'), text);
    expect(await quiet.guard.run()).toMatchObject([{ action: 'ok', spentUsd: 1, capUsd: 5 }]);
    expect(quiet.alwaysOn()).not.toHaveProperty('pausedAt');

    const strict = world({ metrics: false, alwaysOn: { dailyBudget: 5 } });
    writeFileSync(join(strict.store.folder(strict.team.id), 'metrics.jsonl'), text + line({ trigger: 'user', label: 'reviewer-gpt', tokens: { input: 5, output: 1, reasoning: 0, cacheRead: 0, cacheWrite: 0, cost: 0 } }) + '\n');
    expect(await strict.guard.run()).toMatchObject([{ action: 'paused', spentUsd: 12 }]);
    const entry = strict.inbox.list()[0]!;
    expect(entry.text).toContain('autonomous $1.00, asked $11.00 (lower bound: 1 turn without a price (reviewer-gpt))');
    expect(entry.text).toContain('counts every turn');
  });

  test('tasks sent from an autonomous turn count: a cheap scheduled turn that fans out $6 of member work trips the cap; the same fan-out from a user turn does not', async () => {
    const cost = (usd: number) => ({ input: 1, output: 1, reasoning: 0, cacheRead: 0, cacheWrite: 0, cost: usd });
    const fanOut = (root: 'schedule' | 'user', origin: 'autonomous' | 'asked') => line({ trigger: root, tokens: cost(0.1) }) + '\n' + line({ trigger: 'task', origin, label: 'coder', tokens: cost(3) }) + '\n' + line({ trigger: 'task', origin, label: 'reviewer', tokens: cost(3) }) + '\n';
    const scheduled = world({ metrics: false, alwaysOn: { dailyBudget: 5, budgetCounts: 'autonomous' } });
    writeFileSync(join(scheduled.store.folder(scheduled.team.id), 'metrics.jsonl'), fanOut('schedule', 'autonomous'));
    expect(await scheduled.guard.run()).toMatchObject([{ action: 'paused', spentUsd: 6.1 }]);
    const typed = world({ metrics: false, alwaysOn: { dailyBudget: 5, budgetCounts: 'autonomous' } });
    writeFileSync(join(typed.store.folder(typed.team.id), 'metrics.jsonl'), fanOut('user', 'asked'));
    expect(await typed.guard.run()).toMatchObject([{ action: 'ok', spentUsd: 0 }]);
    const everything = world({ metrics: false });
    writeFileSync(join(everything.store.folder(everything.team.id), 'metrics.jsonl'), fanOut('user', 'asked'));
    expect(await everything.guard.run()).toMatchObject([{ action: 'paused', spentUsd: 6.1 }]);
  });

  test('late compaction charges are taken in before the day is read: a team under its cap by what it was told at the time is over it once they arrive, and a failing read does not stop the check', async () => {
    const w = world({ metrics: false, alwaysOn: { dailyBudget: 5, budgetCounts: 'all' } });
    const journal = join(w.store.folder(w.team.id), 'metrics.jsonl');
    writeFileSync(journal, line({ trigger: 'schedule', tokens: { input: 1, output: 1, reasoning: 0, cacheRead: 0, cacheWrite: 0, cost: 3 } }) + '\n');
    const settled: string[] = [];
    const late = line({ trigger: 'compaction', compaction: 'timeout', topUp: true, tokens: { input: 1, output: 1, reasoning: 0, cacheRead: 0, cacheWrite: 0, cost: 2.5 } }) + '\n';
    const guard = new BudgetGuard({ teller: w.guard['deps'].teller, store: w.store, exec: w.paseo.exec, paseo: 'paseo', now: () => NOW, daemonSchedule: async () => { throw new Error('no daemon in tests'); }, settle: async id => { settled.push(id); appendFileSync(journal, late); } });
    expect(await guard.run()).toMatchObject([{ action: 'paused', spentUsd: 5.5 }]);
    expect(settled).toEqual([w.team.id]);
    const broken = world({ metrics: false, alwaysOn: { dailyBudget: 5, budgetCounts: 'all' } });
    writeFileSync(join(broken.store.folder(broken.team.id), 'metrics.jsonl'), line({ trigger: 'schedule', tokens: { input: 1, output: 1, reasoning: 0, cacheRead: 0, cacheWrite: 0, cost: 6 } }) + '\n');
    const failing = new BudgetGuard({ teller: broken.guard['deps'].teller, store: broken.store, exec: broken.paseo.exec, paseo: 'paseo', now: () => NOW, daemonSchedule: async () => { throw new Error('no daemon in tests'); }, settle: async () => { throw new Error('opencode is down'); } });
    expect(await failing.run()).toMatchObject([{ action: 'paused', spentUsd: 6 }]);
  });

  test('an autonomous-budget team over its cap by autonomous spend pauses, and the note says only autonomous turns are counted', async () => {
    const w = world({ metrics: false, alwaysOn: { dailyBudget: 5, budgetCounts: 'autonomous' } });
    writeFileSync(join(w.store.folder(w.team.id), 'metrics.jsonl'), line({ trigger: 'schedule', tokens: { input: 1, output: 1, reasoning: 0, cacheRead: 0, cacheWrite: 0, cost: 6 } }) + '\n' + text);
    expect(await w.guard.run()).toMatchObject([{ action: 'paused', spentUsd: 7 }]);
    expect(w.inbox.list()[0]!.text).toContain('only autonomous turns');
    expect(w.alwaysOn()).toMatchObject({ pauseReason: 'daily budget: $7.00 of $5.00 (autonomous turns)' });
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
  test('at the cap it pauses the team, its active schedules and heartbeats, writes an inbox entry and shows a notification', async () => {
    const w = world();
    const [outcome] = await w.guard.run();
    expect(outcome).toMatchObject({ action: 'paused', capUsd: 5 });
    expect((outcome as { spentUsd: number }).spentUsd).toBeCloseTo(5.25, 6);
    expect(w.alwaysOn()).toMatchObject({ pausedBy: 'budget', pauseReason: 'daily budget: $5.25 of $5.00' });
    // The team's: the heartbeat of its orchestrator and the named one. Not the user's paused one, not another team's, not a finished one.
    expect(w.paseo.status('ff1cf7c1')).toBe('paused');
    expect(w.paseo.status('aa000001')).toBe('paused');
    expect(w.paseo.status('cc000003')).toBe('active');
    expect(w.paseo.status('dd000004')).toBe('completed');
    const entries = w.inbox.list();
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ team: w.team.id, kind: 'budget' });
    expect(entries[0]!.title).toBe('Daily budget reached: $5.25 of $5.00');
    expect(entries[0]!.text).toContain('ff1cf7c1');
    expect(w.notifications.calls).toHaveLength(1);
    expect(JSON.parse(readFileSync(w.statePath, 'utf8'))).toMatchObject({ day: localDay(NOW), by: 'budget', scheduleIds: ['ff1cf7c1', 'aa000001'] });
  });

  test('under the cap it does nothing at all', async () => {
    const w = world({ alwaysOn: { dailyBudget: 6 } });
    expect(await w.guard.run()).toMatchObject([{ action: 'ok', capUsd: 6 }]);
    expect(w.paseo.calls).toEqual([]);
    expect(w.inbox.list()).toEqual([]);
    expect(existsSync(w.statePath)).toBe(false);
    expect(w.alwaysOn()?.pausedAt).toBeUndefined();
  });

  test('a team that is not always-on is left alone however much it spent', async () => {
    const w = world({ alwaysOn: null });
    expect(await w.guard.run()).toEqual([]);
    expect(w.paseo.calls).toEqual([]);
  });

  test('a team that has ended is left alone', async () => {
    const w = world();
    w.store.update(w.team.id, t => { t.endedAt = 'then'; });
    expect(await w.guard.run()).toEqual([]);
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

  test('a schedule made while the team is paused is paused too', async () => {
    const w = world();
    await w.guard.run();
    w.paseo.schedules.push({ id: 'ee000005', name: 'aoo-t1t1t1t1-later', target: 'new-agent', status: 'active' });
    w.tick(60_000);
    expect(await w.guard.run()).toMatchObject([{ action: 'still-paused', paused: ['ff1cf7c1', 'aa000001', 'ee000005'] }]);
    expect(w.paseo.status('ee000005')).toBe('paused');
    expect(w.inbox.list()).toHaveLength(1);
  });

  test('the next day it resumes the team and exactly what it paused, never one the user paused, tells the inbox and forgets', async () => {
    const w = world();
    await w.guard.run();
    w.tick(DAY);
    expect(await w.guard.run()).toMatchObject([{ action: 'resumed', resumed: ['ff1cf7c1', 'aa000001'] }]);
    expect(w.paseo.status('ff1cf7c1')).toBe('active');
    expect(w.paseo.status('aa000001')).toBe('active');
    expect(w.paseo.status('bb000002')).toBe('paused');
    expect(w.alwaysOn()).toEqual({ dailyBudget: 5, since: '2026-12-01T00:00:00.000Z' });
    expect(existsSync(w.statePath)).toBe(false);
    expect(w.inbox.list().map(e => e.title)).toEqual(['Daily budget reached: $5.25 of $5.00', 'New day: resumed after the daily budget']);
  });

  test('over the cap again on the new day, it pauses again (the day\'s spend is of that day only)', async () => {
    const w = world();
    await w.guard.run();
    w.tick(DAY);
    writeFileSync(join(w.store.folder(w.team.id), 'metrics.jsonl'), readFileSync(FIXTURE, 'utf8') + `${JSON.stringify({ k: 'turn', key: 'x:t9', label: 'orchestrator', agent: 'x', provider: 'opencode', at: new Date(NOW + DAY).toISOString(), tasks: [], trigger: 'schedule', tokens: { cost: 6 } })}\n`);
    expect(await w.guard.run()).toMatchObject([{ action: 'paused', paused: ['ff1cf7c1', 'aa000001'] }]);
    expect(JSON.parse(readFileSync(w.statePath, 'utf8')).day).toBe(localDay(NOW + DAY));
    expect(w.alwaysOn()).toMatchObject({ pausedBy: 'budget' });
  });

  test('a resume that fails keeps the team paused and is retried; a schedule the user resumed or deleted meanwhile is not touched', async () => {
    const w = world();
    await w.guard.run();
    w.paseo.schedules.find(r => r.id === 'ff1cf7c1')!.status = 'active';
    w.tick(DAY);
    const flaky = w.guardWith(async (f, args, o) => (args[1] === 'resume' && args[2] === 'aa000001' ? fail(1, 'busy') : w.paseo.exec(f, args, o)));
    expect(await flaky.run()).toMatchObject([{ action: 'still-paused', paused: ['aa000001'] }]);
    expect(w.alwaysOn()?.pausedBy).toBe('budget');
    expect(w.paseo.calls.filter(c => c.includes('schedule resume'))).toEqual([]);
    expect(await w.guard.run()).toMatchObject([{ action: 'resumed' }]);
    expect(w.paseo.calls.filter(c => c.includes('schedule resume'))).toEqual(['paseo schedule resume aa000001']);
    expect(w.paseo.status('aa000001')).toBe('active');
    expect(w.alwaysOn()?.pausedAt).toBeUndefined();
    expect(existsSync(w.statePath)).toBe(false);
  });

  test('with no journal nothing is spent; when paseo fails the outcome is an error', async () => {
    const empty = world({ metrics: false });
    expect(await empty.guard.run()).toMatchObject([{ action: 'ok', spentUsd: 0 }]);
    const w = world();
    const broken = w.guardWith(async () => fail(1, 'daemon down'));
    expect(await broken.run()).toMatchObject([{ action: 'error' }]);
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

describe('BudgetGuard and `aoo pause` / `aoo resume`', () => {
  test('a team the user paused gets its schedules paused, with nothing told; the day never lifts it', async () => {
    const w = world({ alwaysOn: { dailyBudget: 50 } });
    pauseAlwaysOn(w.store, w.team.id, { by: 'user', now: new Date(NOW) });
    expect(await w.guard.run()).toMatchObject([{ action: 'still-paused', paused: ['ff1cf7c1', 'aa000001'] }]);
    expect(w.paseo.status('ff1cf7c1')).toBe('paused');
    expect(JSON.parse(readFileSync(w.statePath, 'utf8'))).toMatchObject({ by: 'user' });
    expect(w.inbox.list()).toEqual([]);
    w.tick(3 * DAY);
    expect(await w.guard.run()).toMatchObject([{ action: 'still-paused' }]);
    expect(w.paseo.status('ff1cf7c1')).toBe('paused');
    expect(w.alwaysOn()?.pausedBy).toBe('user');
  });

  test('when the user resumes the team, the guard resumes the schedules it paused (the user\'s own stay paused)', async () => {
    const w = world({ alwaysOn: { dailyBudget: 50 } });
    pauseAlwaysOn(w.store, w.team.id, { by: 'user', now: new Date(NOW) });
    await w.guard.run();
    resumeAlwaysOn(w.store, w.team.id);
    expect(await w.guard.run()).toMatchObject([{ action: 'resumed', resumed: ['ff1cf7c1', 'aa000001'] }]);
    expect(w.paseo.status('ff1cf7c1')).toBe('active');
    expect(w.paseo.status('bb000002')).toBe('paused');
    expect(existsSync(w.statePath)).toBe(false);
  });

  test('a user who resumes the team after the budget paused it, the same day, is not paused again that day, but is the next', async () => {
    const w = world();
    await w.guard.run();
    resumeAlwaysOn(w.store, w.team.id);
    expect(await w.guard.run()).toMatchObject([{ action: 'resumed' }]);
    expect(w.paseo.status('ff1cf7c1')).toBe('active');
    w.tick(60_000);
    expect(await w.guard.run()).toMatchObject([{ action: 'ok' }]);
    expect(w.alwaysOn()?.pausedAt).toBeUndefined();
    expect(w.inbox.list()).toHaveLength(1);
  });

  test('paseo failing on the pass that pauses the team: the next pass pauses the schedules and tells the inbox, once', async () => {
    const w = world();
    const down = w.guardWith(async () => fail(1, 'daemon down'));
    expect(await down.run()).toMatchObject([{ action: 'error' }]);
    expect(w.alwaysOn()).toMatchObject({ pausedBy: 'budget' });
    expect(w.inbox.list()).toEqual([]);
    expect(w.notifications.calls).toEqual([]);

    w.tick(300_000);
    expect(await w.guard.run()).toMatchObject([{ action: 'paused', paused: ['ff1cf7c1', 'aa000001'] }]);
    expect(w.paseo.status('ff1cf7c1')).toBe('paused');
    expect(w.inbox.list().map(e => [e.kind, e.title])).toEqual([['budget', 'Daily budget reached: $5.25 of $5.00']]);
    expect(w.notifications.calls).toHaveLength(1);
    expect(JSON.parse(readFileSync(w.statePath, 'utf8'))).not.toHaveProperty('told');

    w.tick(300_000);
    expect(await w.guard.run()).toMatchObject([{ action: 'still-paused' }]);
    expect(w.inbox.list()).toHaveLength(1);
    expect(w.notifications.calls).toHaveLength(1);
  });

  test('a schedule the CLI refuses (it targets an existing agent) is paused and resumed through the daemon', async () => {
    const w = world();
    const viaDaemon: string[] = [];
    const refusing: Exec = async (f, args, o) => (args[0] === 'schedule' && (args[1] === 'pause' || args[1] === 'resume') && args[2] === 'ff1cf7c1' ? fail(1, 'Schedule not found: ff1cf7c1') : w.paseo.exec(f, args, o));
    const guard = new BudgetGuard({ teller: w.guard['deps'].teller, store: w.store, exec: refusing, paseo: 'paseo', now: () => NOW, daemonSchedule: async (verb, id) => { viaDaemon.push(`${verb} ${id}`); w.paseo.schedules.find(r => r.id === id)!.status = verb === 'pause' ? 'paused' : 'active'; } });
    expect(await guard.run()).toMatchObject([{ action: 'paused', paused: ['ff1cf7c1', 'aa000001'] }]);
    expect(viaDaemon).toEqual(['pause ff1cf7c1']);
    expect(w.paseo.status('ff1cf7c1')).toBe('paused');
    const later = new BudgetGuard({ teller: w.guard['deps'].teller, store: w.store, exec: refusing, paseo: 'paseo', now: () => NOW + DAY, daemonSchedule: async (verb, id) => { viaDaemon.push(`${verb} ${id}`); w.paseo.schedules.find(r => r.id === id)!.status = 'active'; } });
    expect(await later.run()).toMatchObject([{ action: 'resumed' }]);
    expect(viaDaemon).toEqual(['pause ff1cf7c1', 'resume ff1cf7c1']);
    expect(w.paseo.status('ff1cf7c1')).toBe('active');
  });

  test('the user pausing a team the budget paused takes the pause over: the schedules stay paused, the next day does not lift it, resume resumes them', async () => {
    const w = world();
    await w.guard.run();
    expect(w.alwaysOn()).toMatchObject({ pausedBy: 'budget' });
    pauseAlwaysOn(w.store, w.team.id, { by: 'user' });
    expect(w.alwaysOn()).toMatchObject({ pausedBy: 'user' });
    w.tick(DAY);
    expect(await w.guard.run()).toMatchObject([{ action: 'still-paused' }]);
    expect(w.paseo.status('ff1cf7c1')).toBe('paused');
    expect(w.alwaysOn()?.pausedAt).toBeDefined();
    resumeAlwaysOn(w.store, w.team.id);
    expect(await w.guard.run()).toMatchObject([{ action: expect.stringMatching(/resumed|ok/) }]);
    expect(w.paseo.status('ff1cf7c1')).toBe('active');
  });

  test('a pause pass that fails after the state is written and before the tell is finished by the next, which tells', async () => {
    const w = world();
    const flaky = w.guardWith(async (f, args, o) => (args[1] === 'pause' ? fail(1, 'busy') : w.paseo.exec(f, args, o)));
    // The schedules could not be paused, but the budget pause itself stands and the user is told.
    expect(await flaky.run()).toMatchObject([{ action: 'paused', paused: [] }]);
    expect(w.inbox.list()).toHaveLength(1);
    w.tick(300_000);
    expect(await w.guard.run()).toMatchObject([{ action: 'still-paused', paused: ['ff1cf7c1', 'aa000001'] }]);
    expect(w.inbox.list()).toHaveLength(1);
  });

  test('a team paused by the budget whose pause was recorded but whose schedules were not yet paused (a crash between) is finished by the next pass', async () => {
    const w = world();
    pauseAlwaysOn(w.store, w.team.id, { by: 'budget', reason: 'daily budget', now: new Date(NOW) });
    expect(await w.guard.run()).toMatchObject([{ action: 'paused', paused: ['ff1cf7c1', 'aa000001'] }]);
    expect(JSON.parse(readFileSync(w.statePath, 'utf8'))).toMatchObject({ by: 'budget', day: localDay(NOW) });
    expect(w.inbox.list().map(e => e.title)).toEqual(['Daily budget reached: $5.25 of $5.00']);
    w.tick(DAY);
    expect(await w.guard.run()).toMatchObject([{ action: 'resumed' }]);
  });
});
