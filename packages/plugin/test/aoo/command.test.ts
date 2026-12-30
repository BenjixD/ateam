import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { runAoo, type AooContext } from '../../server/aoo/command';
import { Inbox, isTerminalAttached } from '../../server/inbox';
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
let inbox: Inbox;
let clock: number;
let attachedDuring: boolean[];
const NOW = new Date('2026-12-17T10:00:00.000Z');

const team = (id: string, name: string, extra: Partial<Team> = {}): Team => ({
  id, name, directory: `/tmp/${id}`, workspaceId: 'w', serverId: 's', createdAt: '2026-12-01T00:00:00.000Z', members: [],
  orchestrator: { sessionId: `ses_${id}`, agentId: `agent-${id}`, serverId: 's', adoptedAt: '2026-12-01T00:00:00.000Z' }, ...extra,
});
const charter = (): NonNullable<Team['charter']> => ({ template: 'full-team', approval: 'supervised', retire: 'auto', external: 'auto', externalTools: [], externalRead: [], members: [] });
const exec = (agents: object[]): Exec => async () => ({ code: 0, stdout: JSON.stringify(agents), stderr: '', timedOut: false });
const ctx = (extra: Partial<AooContext> = {}): AooContext => ({
  env, store, now: () => NOW, exec: exec([{ id: 'agent-pr', status: 'running' }, { id: 'agent-slack', status: 'closed' }]),
  inbox,
  print: text => { printed.push(text); order.push('print'); },
  openSession: async id => { opened.push(id); order.push('open'); attachedDuring.push(isTerminalAttached(store.folder('pr'))); return 0; }, ...extra,
});
const tell = (team: string, title: string, extra: { text?: string; url?: string; kind?: string } = {}) => inbox.append({ team, kind: extra.kind ?? 'notice', title, ...extra });

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'agent-teams-aoo-cmd-'));
  env = { AGENT_TEAMS_HOME: root };
  store = new TeamStore(join(root, 'teams'), undefined);
  opened = [];
  printed = [];
  order = [];
  attachedDuring = [];
  clock = Date.parse('2026-12-17T08:00:00.000Z');
  inbox = new Inbox({ file: join(root, 'inbox.jsonl'), now: () => (clock += 60_000) });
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
      expect.objectContaining({ id: 'pr', name: 'PR watcher', state: 'working', dailyBudget: 5 }),
      expect.objectContaining({ id: 'slack', state: 'down', dailyBudget: 2 }),
    ]);
    const text = (await runAoo('list', {}, ctx())).out!;
    expect(text).toBe('NAME         STATE     BUDGET   SCHEDULES   TEAM ID\nPR watcher   working   $5/day   none        pr\nSlack        down      $2/day   none        slack\n');
    expect(text).not.toContain('Normal');
  });

  test('with no always-on teams the header is still printed, then the way to add one; --json is the bare list', async () => {
    store.save(team('only', 'Only'));
    const empty = new TeamStore(join(root, 'empty-teams'), undefined);
    const result = await runAoo('list', {}, ctx({ store: empty }));
    expect(result.out).toBe('NAME   STATE   BUDGET   SCHEDULES   TEAM ID\nNo always-on orchestrators. Mark a team with `ateam aoo enable <team>`.\n');
    expect((await runAoo('list', { json: true }, ctx({ store: empty }))).json).toEqual([]);
  });

  test('the help text names the table and its columns', () => {
    const help = readFileSync(new URL('../../bin/agent-teams.ts', import.meta.url), 'utf8');
    expect(help).toMatch(/^  list +The always-on teams as a table with a header row: NAME, STATE \(one word\), BUDGET, TEAM ID/m);
  });

  test('state is unknown when paseo cannot be read, and the list still works', async () => {
    const result = await runAoo('list', {}, ctx({ exec: async () => ({ code: 1, stdout: '', stderr: 'down', timedOut: false }) }));
    expect(result.out).toMatch(/^NAME +STATE +BUDGET +SCHEDULES +TEAM ID\nPR watcher +unknown +\$5\/day +none +pr\n/);
  });

  test('pause and resume by name, id prefix or case; nothing else changes', async () => {
    expect((await runAoo('pause', { name: 'pr watcher' }, ctx())).out).toContain('is paused since 2026-12-17 10:00Z');
    expect(store.get('pr')!.alwaysOn).toMatchObject({ pausedAt: NOW.toISOString(), pausedBy: 'user' });
    expect((await runAoo('list', { json: true }, ctx())).json).toEqual(expect.arrayContaining([expect.objectContaining({ id: 'pr', state: 'paused' })]));
    await runAoo('resume', { name: 'pr' }, ctx());
    expect(store.get('pr')!.alwaysOn).toEqual({ dailyBudget: 5, since: NOW.toISOString(), budgetCounts: 'all' });
    expect(store.get('slack')!.alwaysOn!.pausedAt).toBeUndefined();
  });

  test('a team that is not always-on is refused with the way to mark it; an unknown name lists the known ones', async () => {
    const normal = await runAoo('pause', { name: 'Normal' }, ctx());
    expect(normal.code).toBe(2);
    expect(normal.err).toContain('not an always-on orchestrator. Mark it with `ateam aoo enable Normal`');
    expect((await runAoo('status', { name: 'zzz' }, ctx())).err).toContain('Known: PR watcher, Slack');
    expect(store.get('normal')).not.toHaveProperty('alwaysOn');
  });

  test('without a name, the only always-on team is meant; with several, it asks which', async () => {
    expect((await runAoo('pause', {}, ctx())).err).toContain('Which one? PR watcher, Slack');
    store.update('slack', t => { delete t.alwaysOn; });
    expect((await runAoo('pause', {}, ctx())).code).toBe(0);
    expect(store.get('pr')!.alwaysOn!.pausedAt).toBeDefined();
  });

  test('resume marks the team\'s budget entries read (the stale "Daily budget reached") and leaves its other entries and other teams alone', async () => {
    await tell('pr', 'Daily budget reached: $20.82 of $5.00', { kind: 'budget' });
    await tell('pr', 'PR 12 needs your review', { kind: 'pr' });
    await tell('slack', 'Daily budget reached', { kind: 'budget' });
    await runAoo('pause', { name: 'pr' }, ctx());
    const result = await runAoo('resume', { name: 'pr', json: true }, ctx({ now: () => new Date('2026-12-18T00:00:00.000Z') }));
    expect(result.json).toMatchObject({ paused: false, budgetEntriesRead: 1 });
    expect(inbox.list({ team: 'pr', unread: true }).map(e => e.title)).toEqual(['PR 12 needs your review']);
    expect(inbox.unreadCount('slack')).toBe(1);
    expect((await runAoo('resume', { name: 'pr' }, ctx())).out).toBe('PR watcher is resumed.\n');
  });

  test('enable marks an existing team, with a budget; disable takes the mark off', async () => {
    const enabled = await runAoo('enable', { name: 'Normal', budget: 3 }, ctx());
    expect(enabled.out).toContain('$3/day');
    expect(store.get('normal')!.alwaysOn).toEqual({ dailyBudget: 3, since: NOW.toISOString(), budgetCounts: 'all' });
    expect((await runAoo('enable', {}, ctx())).code).toBe(2);
    const bare = await runAoo('enable', { name: 'Bare' }, ctx());
    expect(bare.code).toBe(1);
    expect(bare.err).toContain('no approved charter');
    expect(store.get('bare')).not.toHaveProperty('alwaysOn');
    await runAoo('disable', { name: 'normal' }, ctx());
    expect(store.get('normal')).not.toHaveProperty('alwaysOn');
  });

  test('status: state, budget, session and the unread inbox count; --json carries the same', async () => {
    await tell('pr', 'PR 12 needs your review', { kind: 'pr', text: 'checks green' });
    await tell('slack', 'other team');
    const text = (await runAoo('status', { name: 'pr' }, ctx())).out!;
    expect(text).toContain('state: working: ');
    expect(text).toContain('daily budget: $5');
    expect(text).toContain('session: ses_pr (agent agent-pr)');
    expect(text).toContain('inbox: 1 unread');
    expect(text).toContain('compaction: at idle, above 60000 tokens of context');
    expect(text).toContain('[pr] PR 12 needs your review: checks green');
    expect(text).not.toContain('other team');
    expect((await runAoo('status', { name: 'pr', json: true }, ctx())).json).toMatchObject({ id: 'pr', state: 'working', inboxUnread: 1, sessionId: 'ses_pr', compaction: { enabled: true, at: 60000 } });
  });
});

describe('aoo status: a permission ask a day old (G7)', () => {
  const byArgs = (pending: unknown[], inspectFails = false): Exec => async (_file, args) => {
    if (args[0] === 'agent') return inspectFails ? { code: 1, stdout: '', stderr: 'down', timedOut: false } : { code: 0, stdout: JSON.stringify({ PendingPermissions: pending }), stderr: '', timedOut: false };
    return { code: 0, stdout: JSON.stringify([{ id: 'agent-pr', status: 'idle' }, { id: 'coder-agent', status: 'running' }]), stderr: '', timedOut: false };
  };
  beforeEach(() => {
    store.update('pr', t => { t.members = [{ label: 'coder', serverId: 's', agentId: 'coder-agent', provider: 'opencode', addedAt: 'now' } as never]; });
    clock = NOW.getTime() - 30 * 3_600_000;
    tell('pr', 'coder asks to run a command', { kind: 'permission' });
  });
  const state = async (exec: Exec) => (await runAoo('status', { name: 'pr', json: true }, ctx({ exec }))).json as { state: string };

  test('does not hold the state at blocked once no member has a request open', async () => {
    expect((await state(byArgs([]))).state).toBe('idle');
  });

  test('keeps the state blocked when a member on another host was not asked, though the local ones have nothing open', async () => {
    store.update('pr', t => { t.members = [...t.members, { label: 'far', serverId: 's2', agentId: 'far-agent', host: 'other', provider: 'opencode', addedAt: 'now' } as never]; });
    expect((await state(byArgs([]))).state).toBe('blocked');
  });

  test('keeps the state blocked while a member still has a request open, and when Paseo cannot be asked', async () => {
    expect((await state(byArgs([{ id: 'req-1' }]))).state).toBe('blocked');
    expect((await state(byArgs([], true))).state).toBe('blocked');
  });
});

describe('aoo status and enable: what the budget counts (G7 C4)', () => {
  const turn = (extra: Record<string, unknown>) => JSON.stringify({ k: 'turn', key: `k${Math.random()}`, label: 'orchestrator', agent: 'a', provider: 'opencode', at: NOW.toISOString(), tasks: [], tokens: { input: 1, output: 1, reasoning: 0, cacheRead: 0, cacheWrite: 0, cost: 0, ...(extra.cost !== undefined ? { cost: extra.cost } : {}) }, ...(extra.label ? { label: extra.label } : {}), trigger: extra.trigger }) + '\n';
  const journal = (...lines: string[]) => { mkdirSync(store.folder('pr'), { recursive: true }); writeFileSync(join(store.folder('pr'), 'metrics.jsonl'), lines.join('')); };

  test('enable takes --budget-counts (default all); `autonomous` is still an option; a bad value is refused; a later enable keeps it', async () => {
    await runAoo('enable', { name: 'Normal' }, ctx());
    expect(store.get('normal')!.alwaysOn).toEqual({ dailyBudget: 5, since: NOW.toISOString(), budgetCounts: 'all' });
    await runAoo('enable', { name: 'Normal', budgetCounts: 'autonomous' }, ctx());
    expect(store.get('normal')!.alwaysOn).toMatchObject({ budgetCounts: 'autonomous' });
    await runAoo('enable', { name: 'Normal', budget: 7 }, ctx());
    expect(store.get('normal')!.alwaysOn).toMatchObject({ dailyBudget: 7, budgetCounts: 'autonomous' });
    await runAoo('enable', { name: 'Normal', budgetCounts: 'all' }, ctx());
    expect(store.get('normal')!.alwaysOn).toMatchObject({ dailyBudget: 7, budgetCounts: 'all' });
    expect(() => markAlwaysOn(store, 'normal', { budgetCounts: 'some' as never })).toThrow(/autonomous' or 'all'/);
  });

  test('status reports autonomous and user-asked dollars apart, and that a total is a lower bound when a model has no price', async () => {
    journal(turn({ trigger: 'schedule', cost: 0.5 }), turn({ trigger: 'user', cost: 8.5 }), turn({ trigger: 'task', label: 'reviewer-gpt', cost: 0 }));
    const result = await runAoo('status', { name: 'pr' }, ctx());
    expect(result.out).toContain('daily budget: $5 for every turn');
    expect(result.out).toContain('today: autonomous $0.50, asked $8.50 (lower bound: 1 turn without a price (reviewer-gpt))');
    expect((await runAoo('status', { name: 'pr', json: true }, ctx())).json).toMatchObject({ budgetCounts: 'all', today: { autonomousUsd: 0.5, askedUsd: 8.5, unpricedTurns: 1 } });
    await runAoo('enable', { name: 'pr', budgetCounts: 'autonomous' }, ctx());
    expect((await runAoo('status', { name: 'pr' }, ctx())).out).toContain('daily budget: $5 for autonomous turns');
  });

  test('status with no journal says $0.00 and nothing is a gap', async () => {
    expect((await runAoo('status', { name: 'pr' }, ctx())).out).toContain('today: autonomous $0.00, asked $0.00\n');
  });
});

describe('aoo attach (C2, C3)', () => {
  test('prints the unread inbox first, marks it read, then opens the team\'s own session; the second attach has nothing new', async () => {
    await tell('pr', 'PR 12 needs your review', { kind: 'pr', text: 'checks green', url: 'https://github.com/o/r/pull/12' });
    await tell('slack', 'not mine');
    const first = await runAoo('attach', { name: 'PR watcher' }, ctx());
    expect(first.code).toBe(0);
    expect(opened).toEqual(['ses_pr']);
    expect(order).toEqual(['print', 'open']);
    expect(printed.join('')).toContain('1 unread');
    expect(printed.join('')).toContain('[pr] PR 12 needs your review: checks green https://github.com/o/r/pull/12');
    expect(printed.join('')).not.toContain('not mine');
    expect(inbox.unreadCount('pr')).toBe(0);
    expect(inbox.unreadCount('slack')).toBe(1);

    await tell('pr', 'PR 13 merged');
    printed = [];
    await runAoo('attach', { name: 'pr' }, ctx());
    expect(printed.join('')).toContain('PR 13 merged');
    expect(printed.join('')).not.toContain('PR 12');
    printed = [];
    await runAoo('attach', { name: 'pr' }, ctx());
    expect(printed.join('')).toContain('nothing unread');
  });

  test('the attached marker is there while the session is open and gone once it is quit, also when opencode fails or throws', async () => {
    expect(isTerminalAttached(store.folder('pr'))).toBe(false);
    await runAoo('attach', { name: 'pr' }, ctx());
    expect(attachedDuring).toEqual([true]);
    expect(isTerminalAttached(store.folder('pr'))).toBe(false);
    expect(existsSync(join(store.folder('pr'), 'attached.json'))).toBe(false);
    await runAoo('attach', { name: 'pr' }, ctx({ openSession: async () => 127 }));
    expect(isTerminalAttached(store.folder('pr'))).toBe(false);
    await expect(runAoo('attach', { name: 'pr' }, ctx({ openSession: async () => { throw new Error('boom'); } }))).rejects.toThrow('boom');
    expect(isTerminalAttached(store.folder('pr'))).toBe(false);
  });

  test('the session is opened in the team\'s folder', async () => {
    const dirs: Array<string | undefined> = [];
    await runAoo('attach', { name: 'pr' }, ctx({ openSession: async (_id, _env, directory) => { dirs.push(directory); return 0; } }));
    expect(dirs).toEqual(['/tmp/pr']);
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
    expect(existsSync(join(store.folder('pr'), 'attached.json'))).toBe(false);
  });
});
