import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { compactionOf, DEFAULT_COMPACT_AT, DEFAULT_DAILY_BUDGET, dailyBudgetOf, isAlwaysOn, isPaused, listAlwaysOnTeams, markAlwaysOn, pauseAlwaysOn, resumeAlwaysOn, staleSweepCandidates, unmarkAlwaysOn } from '../../server/team/alwaysOn';
import { TeamStore } from '../../server/team/store';
import type { Team } from '../../server/model/types';

let root: string;
let store: TeamStore;
const NOW = new Date('2026-12-17T10:00:00.000Z');

const team = (id: string, extra: Partial<Team> = {}): Team => ({
  id, name: id, directory: `/tmp/${id}`, workspaceId: 'w', serverId: 's', createdAt: '2026-12-01T00:00:00.000Z', members: [], ...extra,
});
const charter = (): NonNullable<Team['charter']> => ({ template: 'full-team', approval: 'orchestrator-only', retire: 'auto', external: 'auto', externalTools: [], externalRead: [], members: [] });

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'agent-teams-aoo-'));
  store = new TeamStore(join(root, 'teams'), undefined);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('always-on teams (G7, C5)', () => {
  test('an existing team can be marked: default budget $5, charter keeps its members and asks before posting outside', () => {
    store.save(team('pr-watch', { charter: charter() }));
    store.save(team('plain'));
    const marked = markAlwaysOn(store, 'pr-watch', { now: NOW });
    expect(marked.alwaysOn).toEqual({ dailyBudget: 5, since: NOW.toISOString(), budgetCounts: 'all' });
    expect(marked.charter).toMatchObject({ retire: 'keep', external: 'ask' });
    expect(store.get('pr-watch')!.alwaysOn!.dailyBudget).toBe(DEFAULT_DAILY_BUDGET);
    expect(isAlwaysOn(store.get('plain')!)).toBe(false);
    expect(store.get('plain')).not.toHaveProperty('alwaysOn');
  });

  test('a new budget changes only the budget', () => {
    store.save(team('x', { charter: charter() }));
    markAlwaysOn(store, 'x', { now: NOW });
    const again = markAlwaysOn(store, 'x', { dailyBudget: 2.5, now: new Date('2026-12-18T00:00:00.000Z') });
    expect(again.alwaysOn).toEqual({ dailyBudget: 2.5, since: NOW.toISOString(), budgetCounts: 'all' });
    expect(dailyBudgetOf(again)).toBe(2.5);
    expect(again.charter).toMatchObject({ retire: 'keep', external: 'ask' });
  });

  test('compaction at idle: on by default above 60000 tokens; the definition can opt out or move the threshold, and a later mark keeps it', () => {
    store.save(team('c', { charter: charter() }));
    expect(DEFAULT_COMPACT_AT).toBe(60_000);
    expect(compactionOf(markAlwaysOn(store, 'c', { now: NOW }))).toEqual({ enabled: true, at: 60_000 });
    expect(compactionOf(markAlwaysOn(store, 'c', { compact: false, compactAt: 90_000 }))).toEqual({ enabled: false, at: 90_000 });
    expect(compactionOf(markAlwaysOn(store, 'c', { dailyBudget: 3 }))).toEqual({ enabled: false, at: 90_000 });
    expect(() => markAlwaysOn(store, 'c', { compactAt: 0 })).toThrow('threshold');
    expect(compactionOf(team('plain'))).toMatchObject({ enabled: false });
  });

  test('a team without a charter is refused and no flag is written: retire keep and external ask would not be there to enforce', () => {
    store.save(team('bare'));
    expect(() => markAlwaysOn(store, 'bare')).toThrow(/no approved charter/);
    expect(store.get('bare')).not.toHaveProperty('alwaysOn');
    expect(store.get('bare')).not.toHaveProperty('charter');
    expect(listAlwaysOnTeams(store)).toEqual([]);
  });

  test('refuses a budget that is not above 0, an ended team and an unknown team', () => {
    store.save(team('x', { charter: charter() }));
    store.save(team('gone', { endedAt: NOW.toISOString() }));
    expect(() => markAlwaysOn(store, 'x', { dailyBudget: 0 })).toThrow(/above 0/);
    expect(() => markAlwaysOn(store, 'x', { dailyBudget: Number.NaN })).toThrow(/above 0/);
    expect(() => markAlwaysOn(store, 'gone')).toThrow(/has ended/);
    expect(() => markAlwaysOn(store, 'nope')).toThrow(/No team/);
    expect(store.get('x')).not.toHaveProperty('alwaysOn');
  });

  test('pause and resume: the first pause is kept (its time), except that the user takes a budget pause over; nothing else changes', () => {
    store.save(team('x', { charter: charter() }));
    markAlwaysOn(store, 'x', { now: NOW });
    const paused = pauseAlwaysOn(store, 'x', { by: 'budget', reason: 'over $5 today', now: NOW });
    expect(isPaused(paused)).toBe(true);
    expect(paused.alwaysOn).toMatchObject({ pausedAt: NOW.toISOString(), pausedBy: 'budget', pauseReason: 'over $5 today' });
    expect(pauseAlwaysOn(store, 'x', { by: 'budget', now: new Date('2026-12-17T12:00:00.000Z') }).alwaysOn).toMatchObject({ pausedAt: NOW.toISOString(), pausedBy: 'budget' });
    const taken = pauseAlwaysOn(store, 'x', { by: 'user', now: new Date('2026-12-17T12:00:00.000Z') }).alwaysOn!;
    expect(taken).toMatchObject({ pausedAt: NOW.toISOString(), pausedBy: 'user' });
    expect(taken.pauseReason).toBeUndefined();
    expect(pauseAlwaysOn(store, 'x', { by: 'budget', now: new Date('2026-12-17T13:00:00.000Z') }).alwaysOn!.pausedBy).toBe('user');
    const resumed = resumeAlwaysOn(store, 'x');
    expect(isPaused(resumed)).toBe(false);
    expect(resumed.alwaysOn).toEqual({ dailyBudget: 5, since: NOW.toISOString(), budgetCounts: 'all' });
    expect(() => pauseAlwaysOn(store, 'plain-missing')).toThrow(/No team/);
    store.save(team('plain'));
    expect(() => pauseAlwaysOn(store, 'plain')).toThrow(/not an always-on/);
  });

  test('listAlwaysOnTeams: the always-on teams that have not ended, paused ones included', () => {
    store.save(team('a', { alwaysOn: { dailyBudget: 5, since: NOW.toISOString() } }));
    store.save(team('b', { alwaysOn: { dailyBudget: 5, since: NOW.toISOString(), pausedAt: NOW.toISOString() } }));
    store.save(team('c', { alwaysOn: { dailyBudget: 5, since: NOW.toISOString() }, endedAt: NOW.toISOString() }));
    store.save(team('d'));
    expect(listAlwaysOnTeams(store).map(t => t.id).sort()).toEqual(['a', 'b']);
  });

  test('a stale sweep never sees an always-on team', () => {
    const teams = [team('a', { alwaysOn: { dailyBudget: 5, since: NOW.toISOString() } }), team('d')];
    expect(staleSweepCandidates(teams).map(t => t.id)).toEqual(['d']);
  });

  test('unmark takes the flag off and leaves retire keep and external ask', () => {
    store.save(team('x', { charter: charter() }));
    markAlwaysOn(store, 'x');
    const off = unmarkAlwaysOn(store, 'x');
    expect(off).not.toHaveProperty('alwaysOn');
    expect(off.charter).toMatchObject({ retire: 'keep', external: 'ask' });
  });
});
