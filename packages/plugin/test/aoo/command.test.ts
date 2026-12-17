import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { runAoo, type AooContext } from '../../server/aoo/command';
import { inboxFor, readInbox } from '../../server/aoo/inbox';
import type { Exec } from '../../server/autostart/exec';
import type { Team } from '../../server/model/types';
import { markAlwaysOn } from '../../server/team/alwaysOn';
import { TeamStore } from '../../server/team/store';

let root: string;
let store: TeamStore;
let env: NodeJS.ProcessEnv;
let opened: string[];
let printed: string[];
let order: string[];
const NOW = new Date('2026-12-17T10:00:00.000Z');

const team = (id: string, name: string, extra: Partial<Team> = {}): Team => ({
  id, name, directory: `/tmp/${id}`, workspaceId: 'w', serverId: 's', createdAt: '2026-12-01T00:00:00.000Z', members: [],
  orchestrator: { sessionId: `ses_${id}`, agentId: `agent-${id}`, serverId: 's', adoptedAt: '2026-12-01T00:00:00.000Z' }, ...extra,
});
const charter = (): NonNullable<Team['charter']> => ({ template: 'full-team', approval: 'orchestrator-only', retire: 'auto', external: 'auto', externalTools: [], externalRead: [], members: [] });
const exec = (agents: object[]): Exec => async () => ({ code: 0, stdout: JSON.stringify(agents), stderr: '', timedOut: false });
const ctx = (extra: Partial<AooContext> = {}): AooContext => ({
  env, store, now: () => NOW, exec: exec([{ id: 'agent-pr', status: 'running' }, { id: 'agent-slack', status: 'closed' }]),
  print: text => { printed.push(text); order.push('print'); },
  openSession: async id => { opened.push(id); order.push('open'); return 0; }, ...extra,
});
const inbox = (...lines: object[]) => writeFileSync(join(root, 'inbox.jsonl'), lines.map(l => JSON.stringify(l)).join('\n') + '\n');

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'agent-teams-aoo-cmd-'));
  env = { AGENT_TEAMS_HOME: root };
  store = new TeamStore(join(root, 'teams'), undefined);
  opened = [];
  printed = [];
  order = [];
  store.save(team('pr', 'PR watcher', { charter: charter() }));
  store.save(team('slack', 'Slack', { charter: charter() }));
  store.save(team('normal', 'Normal', { charter: charter() }));
  store.save(team('bare', 'Bare'));
  markAlwaysOn(store, 'pr', { now: NOW });
  markAlwaysOn(store, 'slack', { dailyBudget: 2, now: NOW });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('aoo list, status, pause, resume, enable, disable (C5)', () => {
  test('list shows only the always-on teams with their state and budget', async () => {
    const result = await runAoo('list', { json: true }, ctx());
    expect(result.json).toEqual([
      expect.objectContaining({ id: 'pr', name: 'PR watcher', state: 'running', dailyBudget: 5 }),
      expect.objectContaining({ id: 'slack', state: 'closed', dailyBudget: 2 }),
    ]);
    const text = (await runAoo('list', {}, ctx())).out!;
    expect(text).toContain('PR watcher  running  $5/day  pr');
    expect(text).not.toContain('Normal');
  });

  test('state is unknown when paseo cannot be read, and the list still works', async () => {
    const result = await runAoo('list', {}, ctx({ exec: async () => ({ code: 1, stdout: '', stderr: 'down', timedOut: false }) }));
    expect(result.out).toContain('PR watcher  unknown');
  });

  test('pause and resume by name, id prefix or case; nothing else changes', async () => {
    expect((await runAoo('pause', { name: 'pr watcher' }, ctx())).out).toContain('is paused since 2026-12-17 10:00Z');
    expect(store.get('pr')!.alwaysOn).toMatchObject({ pausedAt: NOW.toISOString(), pausedBy: 'user' });
    expect((await runAoo('list', { json: true }, ctx())).json).toEqual(expect.arrayContaining([expect.objectContaining({ id: 'pr', state: 'paused' })]));
    await runAoo('resume', { name: 'pr' }, ctx());
    expect(store.get('pr')!.alwaysOn).toEqual({ dailyBudget: 5, since: NOW.toISOString() });
    expect(store.get('slack')!.alwaysOn!.pausedAt).toBeUndefined();
  });

  test('a team that is not always-on is refused with the way to mark it; an unknown name lists the known ones', async () => {
    const normal = await runAoo('pause', { name: 'Normal' }, ctx());
    expect(normal.code).toBe(2);
    expect(normal.err).toContain('not an always-on orchestrator. Mark it with `agent-teams aoo enable Normal`');
    expect((await runAoo('status', { name: 'zzz' }, ctx())).err).toContain('Known: PR watcher, Slack');
    expect(store.get('normal')).not.toHaveProperty('alwaysOn');
  });

  test('without a name, the only always-on team is meant; with several, it asks which', async () => {
    expect((await runAoo('pause', {}, ctx())).err).toContain('Which one? PR watcher, Slack');
    store.update('slack', t => { delete t.alwaysOn; });
    expect((await runAoo('pause', {}, ctx())).code).toBe(0);
    expect(store.get('pr')!.alwaysOn!.pausedAt).toBeDefined();
  });

  test('enable marks an existing team, with a budget; disable takes the mark off', async () => {
    const enabled = await runAoo('enable', { name: 'Normal', budget: 3 }, ctx());
    expect(enabled.out).toContain('$3/day');
    expect(store.get('normal')!.alwaysOn).toEqual({ dailyBudget: 3, since: NOW.toISOString() });
    expect((await runAoo('enable', {}, ctx())).code).toBe(2);
    const bare = await runAoo('enable', { name: 'Bare' }, ctx());
    expect(bare.code).toBe(1);
    expect(bare.err).toContain('no approved charter');
    expect(store.get('bare')).not.toHaveProperty('alwaysOn');
    await runAoo('disable', { name: 'normal' }, ctx());
    expect(store.get('normal')).not.toHaveProperty('alwaysOn');
  });

  test('status: state, budget, session and the unread inbox count; --json carries the same', async () => {
    inbox({ at: '2026-12-17T09:00:00Z', team: 'pr', kind: 'pr', title: 'PR 12 needs your review' }, { at: '2026-12-17T09:30:00Z', team: 'slack', title: 'other team' });
    const text = (await runAoo('status', { name: 'pr' }, ctx())).out!;
    expect(text).toContain('state: running');
    expect(text).toContain('daily budget: $5');
    expect(text).toContain('session: ses_pr (agent agent-pr)');
    expect(text).toContain('inbox: 1 since you last attached');
    expect(text).toContain('[pr] PR 12 needs your review');
    expect(text).not.toContain('other team');
    expect((await runAoo('status', { name: 'pr', json: true }, ctx())).json).toMatchObject({ id: 'pr', state: 'running', inboxUnread: 1, sessionId: 'ses_pr' });
  });
});

describe('aoo attach (C2)', () => {
  test('prints the inbox first, then opens the team\'s own session; the second attach shows only what is new', async () => {
    inbox(
      { at: '2026-12-17T08:00:00Z', team: 'pr', kind: 'pr', title: 'PR 12 needs your review', text: 'checks green', url: 'https://github.com/o/r/pull/12', read: false },
      { at: '2026-12-17T08:30:00Z', title: 'for everyone' },
      { at: '2026-12-17T08:40:00Z', team: 'slack', title: 'not mine' },
    );
    const first = await runAoo('attach', { name: 'PR watcher' }, ctx());
    expect(first.code).toBe(0);
    expect(opened).toEqual(['ses_pr']);
    expect(order).toEqual(['print', 'open']);
    expect(printed.join('')).toContain('2 since the beginning');
    expect(printed.join('')).toContain('PR 12 needs your review: checks green https://github.com/o/r/pull/12');
    expect(printed.join('')).toContain('for everyone');
    expect(printed.join('')).not.toContain('not mine');

    appendFileSync(join(root, 'inbox.jsonl'), JSON.stringify({ at: '2026-12-17T11:00:00Z', team: 'pr', title: 'PR 13 merged' }) + '\n');
    printed = [];
    await runAoo('attach', { name: 'pr' }, ctx({ now: () => new Date('2026-12-17T11:30:00.000Z') }));
    expect(printed.join('')).toContain('PR 13 merged');
    expect(printed.join('')).not.toContain('PR 12');
    printed = [];
    await runAoo('attach', { name: 'pr' }, ctx({ now: () => new Date('2026-12-17T12:00:00.000Z') }));
    expect(printed.join('')).toContain('nothing new since 2026-12-17 11:30Z');
  });

  test('quitting leaves the orchestrator as it was: attach changes nothing in the team record and stops nothing', async () => {
    const before = readFileSync(join(root, 'teams', 'pr', 'team.json'), 'utf8');
    const result = await runAoo('attach', { name: 'pr' }, ctx({ exec: async () => { throw new Error('attach must not call paseo'); } }));
    expect(result.code).toBe(0);
    expect(readFileSync(join(root, 'teams', 'pr', 'team.json'), 'utf8')).toBe(before);
  });

  test('a paused team is attached to all the same, with a note; a failed opencode is reported and the team keeps running', async () => {
    await runAoo('pause', { name: 'pr' }, ctx());
    const result = await runAoo('attach', { name: 'pr' }, ctx({ openSession: async () => 127 }));
    expect(printed.join('')).toContain('is paused');
    expect(result).toMatchObject({ code: 127 });
    expect(result.err).toContain('keeps running');
  });

  test('a team with no session recorded says what to run; a team that is not always-on is not attached', async () => {
    store.update('pr', t => { delete t.orchestrator; });
    expect((await runAoo('attach', { name: 'pr' }, ctx())).err).toContain('no orchestrator session recorded');
    expect((await runAoo('attach', { name: 'Normal' }, ctx())).err).toContain('not an always-on orchestrator');
    expect(opened).toEqual([]);
  });
});

describe('the inbox reader', () => {
  test('skips what is not an entry (a half-written last line, no time, no text) and accepts ts and message', () => {
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, 'inbox.jsonl'), [
      JSON.stringify({ ts: '2026-12-17T08:00:00Z', message: 'by ts and message' }),
      'not json', '[]', JSON.stringify({ at: 'yesterday', title: 'bad time' }), JSON.stringify({ at: '2026-12-17T08:00:00Z' }),
      '{"at":"2026-12-17T09:00:00Z","title":"cut off',
    ].join('\n'));
    expect(readInbox(join(root, 'inbox.jsonl'))).toEqual([{ at: '2026-12-17T08:00:00Z', title: 'by ts and message' }]);
    expect(readInbox(join(root, 'missing.jsonl'))).toEqual([]);
  });

  test('inboxFor matches the team by id or name in any case, and takes only entries after `since`', () => {
    const entries = [
      { at: '2026-12-17T08:00:00Z', team: 'PR WATCHER', title: 'a' }, { at: '2026-12-17T09:00:00Z', team: 'pr', title: 'b' },
      { at: '2026-12-17T10:00:00Z', title: 'c' }, { at: '2026-12-17T10:00:00Z', team: 'slack', title: 'd' },
    ];
    expect(inboxFor(entries, { id: 'pr', name: 'PR watcher' }).map(e => e.title)).toEqual(['a', 'b', 'c']);
    expect(inboxFor(entries, { id: 'pr', name: 'PR watcher' }, '2026-12-17T08:30:00Z').map(e => e.title)).toEqual(['b', 'c']);
  });
});
