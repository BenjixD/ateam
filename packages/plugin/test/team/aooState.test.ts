import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { AOO_STATES, AOO_STATE_DOCS, aooState, lastRunFromLog, readAooSignals, repairFromLog, type AooSignals } from '../../server/team/aooState';
import { runAoo, type AooContext } from '../../server/aoo/command';
import { Inbox } from '../../server/inbox';
import type { Exec } from '../../server/autostart/exec';
import type { Team } from '../../server/model/types';
import { markAlwaysOn, pauseAlwaysOn } from '../../server/team/alwaysOn';
import { TeamStore } from '../../server/team/store';
import { TaskStore } from '../../server/tasks/TaskStore';
import { clearFault, setFault } from '../../server/team/faultFile';
import { setHung } from '../../server/team/hungFile';

const NOW = Date.parse('2026-12-17T10:00:00.000Z');
const minutesAgo = (n: number): number => NOW - n * 60_000;
const base = (extra: Partial<AooSignals> = {}): AooSignals => ({
  name: 'PR watcher', now: NOW, dailyBudget: 5, agent: 'idle', watchdog: { lastRunAt: minutesAgo(2) }, needsYou: [], failed: [], stalled: [], active: 0, waiting: [], ...extra,
});
const word = (extra: Partial<AooSignals>) => aooState(base(extra)).state;

describe('a member reported as hung (G11 N1b)', () => {
  const hung = [{ label: 'communicator', line: 'communicator has been in one turn for 3 h with no change. The oldest process under its worktree is gh (pid 7).' }];

  test('an orchestrator with nothing going is stuck, and says which member and what it waits on', () => {
    const result = aooState(base({ hung }));
    expect(result.state).toBe('stuck');
    expect(result.reason).toContain('communicator has been in one turn for 3 h');
    expect(result.reason).toContain('gh (pid 7)');
  });

  test('an orchestrator whose own turn runs stays working with the hung member added', () => {
    expect(word({ active: 1 })).toBe('working');
    expect(word({ active: 1, hung })).toBe('working');
    const running = aooState(base({ agent: 'running', hung }));
    expect(running.state).toBe('working');
    expect(running.reason).toContain('its agent is running a turn; communicator has been in one turn');
  });

  test('G7: the orchestrator\'s own turn reported hung is stuck, not working, though Paseo says running; a hung member still is not', () => {
    const own = [{ label: 'orchestrator', line: 'The orchestrator of PR watcher has been in one turn for 61 minutes without a team tool call.' }];
    const result = aooState(base({ agent: 'running', hung: own }));
    expect(result.state).toBe('stuck');
    expect(result.reason).toContain('has been in one turn for 61 minutes');
    expect(word({ agent: 'running', hung: [...hung, ...own], active: 2 })).toBe('stuck');
    expect(word({ agent: 'running', hung })).toBe('working');
    expect(word({ agent: 'idle', hung: own })).toBe('stuck');
    expect(word({ agent: 'running', hung: own, paused: { by: 'user', at: '2026-12-17T09:00:00.000Z' } })).toBe('paused');
  });

  test('a request for the user still comes before it; the paused and down words are untouched', () => {
    expect(word({ hung, needsYou: [{ kind: 'permission', title: 'x' }] })).toBe('blocked');
    expect(word({ hung, paused: { by: 'user', at: '2026-12-17T09:00:00.000Z' } })).toBe('paused');
    expect(word({ hung, agent: 'closed', watchdog: { lastRunAt: minutesAgo(1), repair: { kind: 'failed', at: minutesAgo(1), detail: 'x' } } })).toBe('down');
  });

  test('readAooSignals keeps a record only for the roster\'s agent, while it runs, until a later turn begins', () => {
    const root = mkdtempSync(join(tmpdir(), 'agent-teams-aoo-hung-'));
    try {
      const team = { id: 't', name: 'T', orchestrator: { agentId: 'ag' }, members: [{ label: 'comm', agentId: 'a-comm' }, { label: 'old', agentId: 'a-new' }] } as unknown as Team;
      const records = [{ label: 'comm', agentId: 'a-comm', turnStartedAt: 1000, toldAt: 2, line: 'comm has been in one turn.' }, { label: 'old', agentId: 'a-old', turnStartedAt: 1000, toldAt: 2, line: 'old.' }];
      const known = new Map([['a-comm', 900], ['a-old', 900], ['a-new', 900]]);
      const read = (agents: Map<string, string> | undefined, agentMoved: Map<string, number> | null = known) => readAooSignals({ team, now: NOW, agents, unread: [], teamFolder: id => join(root, id), autostartLog: '', dailyBudget: 5, hung: records, ...(agentMoved ? { agentMoved } : {}) }).hung;
      const running = new Map([['ag', 'idle'], ['a-comm', 'running'], ['a-old', 'running'], ['a-new', 'running']]);
      // `old` was replaced (its roster agent is a-new): the old agent still running does not flag it.
      expect(read(running)).toEqual([{ label: 'comm', line: 'comm has been in one turn.' }]);
      expect(read(running, new Map([['a-comm', 1000]]))).toHaveLength(1);
      // when the turn cannot be dated, a report is not shown: an unknown timestamp is not evidence that it is the same turn
      expect(read(running, null)).toEqual([]);
      expect(read(running, new Map([['a-rev', 5]]))).toEqual([]);
      expect(read(running, new Map([['a-comm', 1001]]))).toEqual([]);
      expect(read(new Map([['ag', 'idle'], ['a-comm', 'idle']]))).toEqual([]);
      expect(read(new Map([['ag', 'idle']]))).toEqual([]);
      expect(read(undefined)).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('G7: the orchestrator\'s record, written with its turn\'s time, is kept while its agent runs and no later turn began', () => {
    const team = { id: 't', name: 'T', orchestrator: { agentId: 'ag' }, members: [{ label: 'orchestrator', agentId: 'ag' }] } as unknown as Team;
    const records = [{ label: 'orchestrator', agentId: 'ag', turnStartedAt: 5000, toldAt: 6000, line: 'The orchestrator has been in one turn.' }];
    const read = (status: string, moved: number) => readAooSignals({ team, now: NOW, agents: new Map([['ag', status]]), unread: [], teamFolder: () => '/nonexistent', autostartLog: '', dailyBudget: 5, hung: records, agentMoved: new Map([['ag', moved]]) });
    expect(aooState(read('running', 5000)).state).toBe('stuck');
    expect(aooState(read('running', 5001)).state).toBe('working');
    expect(aooState(read('idle', 5000)).state).not.toBe('stuck');
  });

  test('one hung member does not hide the work of the others, and each is reported by name', () => {
    const root = mkdtempSync(join(tmpdir(), 'agent-teams-aoo-hung-'));
    try {
      const tasks = new TaskStore(id => join(root, id));
      tasks.create('t', { from: 'orchestrator', to: 'coder', message: 'one' });
      tasks.create('t', { from: 'orchestrator', to: 'reviewer', message: 'two' });
      const team = { id: 't', name: 'T', orchestrator: { agentId: 'ag' }, members: [{ label: 'coder', agentId: 'a-coder' }, { label: 'reviewer', agentId: 'a-rev' }] } as unknown as Team;
      const hungRecord = { label: 'coder', agentId: 'a-coder', turnStartedAt: 1000, toldAt: 2, line: 'coder has been in one turn for 2 h with no change.' };
      const signals = (hung: typeof hungRecord[]) => readAooSignals({ team, now: Date.now(), agents: new Map([['ag', 'idle'], ['a-coder', 'running'], ['a-rev', 'running']]), agentMoved: new Map([['a-coder', 500], ['a-rev', 500]]), unread: [], teamFolder: id => join(root, id), autostartLog: '', dailyBudget: 5, hung });
      const both = signals([hungRecord]);
      expect(both.active).toBe(1);
      expect(both.hung).toEqual([{ label: 'coder', line: hungRecord.line }]);
      const result = aooState(both);
      expect(result.state).toBe('working');
      expect(result.reason).toContain('1 task open and moving');
      expect(result.reason).toContain('coder has been in one turn for 2 h');
      expect(signals([]).active).toBe(2);
      // only the hung member has work: nothing else is going, so the orchestrator is stuck, and says who
      const alone = signals([hungRecord]);
      tasks.update('t', 'T-2', { by: 'reviewer', state: 'TASK_STATE_COMPLETED', message: 'done' });
      const stuck = aooState(signals([hungRecord]));
      expect(alone.active).toBe(1);
      expect(stuck.state).toBe('stuck');
      expect(stuck.reason).toContain('coder has been in one turn');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('aooState: one word, one fixed order (G7 C9)', () => {
  test('each state, forced', () => {
    expect(word({ paused: { by: 'user', at: '2026-12-17T09:00:00.000Z' } })).toBe('paused');
    expect(word({ paused: { by: 'budget', at: '2026-12-17T09:00:00.000Z', reason: '$5.20 of $5' } })).toBe('capped');
    expect(word({ agent: 'closed', watchdog: { lastRunAt: minutesAgo(1), repair: { kind: 'repairing', at: minutesAgo(1), detail: 'reopening' } } })).toBe('recovering');
    expect(word({ agent: 'error' })).toBe('recovering');
    expect(word({ agent: 'closed', watchdog: { lastRunAt: minutesAgo(1), repair: { kind: 'failed', at: minutesAgo(1), detail: 'the team tools did not show up' } } })).toBe('down');
    expect(word({ needsYou: [{ kind: 'permission', title: 'coder-1 asks to run rm' }] })).toBe('blocked');
    expect(word({ failed: [{ id: 'T-4', to: 'coder-1' }] })).toBe('stuck');
    expect(word({ agent: 'unknown' })).toBe('unknown');
    expect(word({ agent: 'running' })).toBe('working');
    expect(word({ active: 2 })).toBe('working');
    expect(word({})).toBe('idle');
    expect(new Set(AOO_STATES).size).toBe(AOO_STATES.length);
    expect(word({ fault: { kind: 'auth', message: 'x-api-key header is required', at: minutesAgo(5) } })).toBe('faulted');
  });

  test('every state is a single word and has a doc line with what the user does', () => {
    for (const s of AOO_STATES) {
      expect(s).toMatch(/^[a-z]+$/);
      expect(AOO_STATE_DOCS[s].meaning.length).toBeGreaterThan(5);
      expect(AOO_STATE_DOCS[s].todo.length).toBeGreaterThan(5);
    }
  });

  test('the order: paused > capped > down/recovering > working > blocked > stuck > unknown > idle', () => {
    const user = { by: 'user' as const, at: '2026-12-17T09:00:00.000Z' };
    const budget = { by: 'budget' as const, at: '2026-12-17T09:00:00.000Z' };
    const all = { needsYou: [{ kind: 'permission', title: 'x' }], failed: [{ id: 'T-1', to: 'a' }], agent: 'running' as const, active: 1 };
    expect(word({ ...all, paused: user })).toBe('paused');
    expect(word({ ...all, paused: budget })).toBe('capped');
    expect(word({ ...all, agent: 'closed' })).toBe('recovering');
    expect(word({ ...all })).toBe('working');
    expect(word({ ...all, agent: 'idle' })).toBe('working');
    expect(word({ ...all, agent: 'idle', active: 0 })).toBe('blocked');
    expect(word({ ...all, agent: 'idle', active: 0, needsYou: [] })).toBe('stuck');
    expect(word({ ...all, agent: 'unknown', needsYou: [], failed: [] })).toBe('unknown');
    expect(word({ ...all, agent: 'idle', active: 0, needsYou: [], failed: [] })).toBe('idle');
  });

  test('working is not blocked: an orchestrator doing work says so, and what also waits for the user', () => {
    const running = aooState(base({ agent: 'running', needsYou: [{ kind: 'permission', title: 'coder-1 asks to run rm' }] }));
    expect(running.state).toBe('working');
    expect(running.reason).toBe('its agent is running a turn; 1 unread inbox entry asks for you: [permission] coder-1 asks to run rm');
    expect(aooState(base({ active: 2, failed: [{ id: 'T-9', to: 'a' }] })).reason).toBe('2 tasks open and moving; task T-9 failed lately');
    expect(word({ agent: 'idle', needsYou: [{ kind: 'permission', title: 'x' }] })).toBe('blocked');
  });

  test('a task waiting for an answer is neither moving nor "no task open"', () => {
    const waiting = aooState(base({ waiting: [{ id: 'T-7', to: 'coder-2' }] }));
    expect(waiting.state).toBe('idle');
    expect(waiting.reason).toBe('its agent is up and nothing is moving; 1 task waits for its answer (T-7, to coder-2)');
    expect(aooState(base({ waiting: [{ id: 'T-7', to: 'a' }, { id: 'T-8', to: 'b' }] })).reason).toContain('2 tasks wait for its answer');
    expect(aooState(base()).reason).toBe('its agent is up and no task is open');
  });

  test('down: no session, no watchdog run at all, an old watchdog run, or a server the watchdog could not start', () => {
    expect(word({ agent: 'none' })).toBe('down');
    expect(aooState(base({ agent: 'closed', watchdog: {} })).reason).toContain('is it installed');
    expect(word({ agent: 'absent', watchdog: { lastRunAt: minutesAgo(60) } })).toBe('down');
    expect(word({ watchdog: { lastRunAt: minutesAgo(1), seenAt: minutesAgo(1), opencode: 'failed' } })).toBe('down');
    expect(word({ watchdog: { lastRunAt: minutesAgo(1), seenAt: minutesAgo(1), paseo: 'failed' } })).toBe('down');
    expect(word({ watchdog: { lastRunAt: minutesAgo(1), seenAt: minutesAgo(60), opencode: 'failed' } })).toBe('idle');
    expect(word({ watchdog: { lastRunAt: minutesAgo(60), seenAt: minutesAgo(60), opencode: 'failed' } })).toBe('idle');
  });

  test('each reason says which signal decided, and the to-do names the team', () => {
    const blocked = aooState(base({ needsYou: [{ kind: 'permission', title: 'coder-1 asks to run rm' }, { kind: 'blocked', title: 'x' }] }));
    expect(blocked.reason).toBe('2 unread inbox entries ask for you: [permission] coder-1 asks to run rm');
    expect(blocked.todo).toContain('aoo attach "PR watcher"');
    expect(aooState(base({ paused: { by: 'budget', at: '2026-12-17T09:00:00.000Z', reason: '$5.20 of $5' } })).reason).toContain('daily budget of $5 was reached ($5.20 of $5)');
    expect(aooState(base({ stalled: [{ id: 'T-2', to: 'coder-2', hours: 7 }] })).reason).toBe('task T-2 (to coder-2) has not moved for 7 hours');
    expect(aooState(base({ failed: [{ id: 'T-3', to: 'coder-3' }, { id: 'T-4', to: 'coder-1' }] })).reason).toContain('and 1 other');
  });
});

describe('the signals read from the log, the tasks and the inbox', () => {
  const id = '3110dd4c-2d4c';
  test('the last line about the team decides the repair', () => {
    const line = (time: string, text: string) => `2026-12-17T${time}Z always-on ${id}: ${text}`;
    expect(repairFromLog('', id)).toBeUndefined();
    expect(repairFromLog([line('09:00:00.000', 'the orchestrator is error; reopening abc (paseo agent reload, then team attach)')].join('\n'), id)).toMatchObject({ kind: 'repairing' });
    expect(repairFromLog([line('09:00:00.000', 'the orchestrator is error; reopening abc'), line('09:00:40.000', 'back, team tools verified')].join('\n'), id)).toMatchObject({ kind: 'verified' });
    expect(repairFromLog([line('09:00:00.000', 'reopening abc'), line('09:00:40.000', 'the team tools did not show up; tried again no sooner than 10 min from now')].join('\n'), id)).toMatchObject({ kind: 'failed' });
    expect(repairFromLog([line('09:00:00.000', 'reopening abc'), line('09:03:00.000', "Paseo's answer about abc could not be read; left alone")].join('\n'), id)).toMatchObject({ kind: 'repairing' });
    expect(repairFromLog(`2026-12-17T09:00:00.000Z always-on other: reopening abc`, id)).toBeUndefined();
  });

  test('the last run: when, and what it saw of Paseo and opencode', () => {
    const log = ['2026-12-17T09:00:00.000Z run start', '2026-12-17T09:00:30.000Z run done ok: paseo running, opencode failed, nothing started', '2026-12-17T09:02:00.000Z run start'].join('\n');
    expect(lastRunFromLog(log)).toEqual({ at: Date.parse('2026-12-17T09:02:00.000Z'), doneAt: Date.parse('2026-12-17T09:00:30.000Z'), paseo: 'running', opencode: 'failed' });
    expect(lastRunFromLog('2026-12-17T09:00:00.000Z run start')).toEqual({ at: Date.parse('2026-12-17T09:00:00.000Z') });
    expect(lastRunFromLog('')).toBeUndefined();
  });

  test('readAooSignals: agents, tasks failed or stalled or moving, and only the asking inbox kinds', () => {
    const root = mkdtempSync(join(tmpdir(), 'agent-teams-aoo-cmd-'));
    try {
      const folder = (t: string) => join(root, t);
      const tasks = new TaskStore(folder);
      tasks.create('t', { from: 'orchestrator', to: 'a', message: 'one' });
      tasks.create('t', { from: 'orchestrator', to: 'b', message: 'two' });
      tasks.update('t', 'T-2', { by: 'b', state: 'TASK_STATE_FAILED', message: 'no' });
      tasks.create('t', { from: 'orchestrator', to: 'c', message: 'three' });
      tasks.update('t', 'T-3', { by: 'c', state: 'TASK_STATE_INPUT_REQUIRED', message: 'which one?' });
      tasks.create('t', { from: 'orchestrator', to: 'd', message: 'four' });
      tasks.update('t', 'T-4', { by: 'd', state: 'TASK_STATE_AUTH_REQUIRED', message: 'needs a login' });
      const team = { id: 't', name: 'T', orchestrator: { agentId: 'ag' } } as unknown as Team;
      const inbox = new Inbox({ file: join(root, 'inbox.jsonl') });
      inbox.append({ team: 't', kind: 'permission', title: 'asks' });
      inbox.append({ team: 't', kind: 'pr', title: 'PR 1 ready' });
      const at = Date.now();
      const signals = readAooSignals({ team, now: at, agents: new Map([['ag', 'idle']]), unread: inbox.list({ team: 't', unread: true }), teamFolder: folder, autostartLog: '', dailyBudget: 5 });
      expect(signals).toMatchObject({ agent: 'idle', active: 1, waiting: [{ id: 'T-3', to: 'c' }], failed: [{ id: 'T-2', to: 'b' }], needsYou: [{ kind: 'permission', title: 'asks' }, { kind: 'auth', title: 'task T-4 (to d) needs a login' }] });
      const later = readAooSignals({ team, now: at + 4 * 3_600_000, agents: new Map(), unread: [], teamFolder: folder, autostartLog: '', dailyBudget: 5 });
      expect(later).toMatchObject({ agent: 'absent', active: 0, waiting: [], failed: [{ id: 'T-2' }] });
      expect(later.stalled.map(t => t.id).sort()).toEqual(['T-1', 'T-3', 'T-4']);
      expect(later.stalled.find(t => t.id === 'T-1')).toMatchObject({ to: 'a', hours: 4 });
      expect(readAooSignals({ team, now: at, agents: undefined, unread: [], teamFolder: folder, autostartLog: '', dailyBudget: 5 }).agent).toBe('unknown');
      expect(readAooSignals({ team: { id: 't', name: 'T' } as Team, now: at, agents: new Map(), unread: [], teamFolder: folder, autostartLog: '', dailyBudget: 5 }).agent).toBe('none');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('aoo list and status show the state (G7 C9), each one forced through the CLI', () => {
  let root: string;
  let store: TeamStore;
  let env: NodeJS.ProcessEnv;
  let inbox: Inbox;
  const now = new Date(NOW);
  const exec = (status: string | undefined): Exec => async () => ({ code: 0, stdout: JSON.stringify(status ? [{ id: 'agent-pr', status }] : []), stderr: '', timedOut: false });
  const ctx = (extra: Partial<AooContext> = {}): AooContext => ({ env, store, now: () => now, exec: exec('idle'), inbox, print: () => {}, openSession: async () => 0, ...extra });
  const log = (...lines: string[]) => { mkdirSync(join(root, 'logs'), { recursive: true }); writeFileSync(join(root, 'logs', 'autostart.log'), lines.join('\n') + '\n'); };
  const row = async (extra: Partial<AooContext> = {}) => ((await runAoo('list', { json: true }, ctx(extra))).json as Array<{ state: string }>)[0]!.state;
  const status = async (extra: Partial<AooContext> = {}) => (await runAoo('status', { name: 'pr' }, ctx(extra))).out!;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'agent-teams-aoo-cmd-'));
    env = { AGENT_TEAMS_HOME: root };
    store = new TeamStore(join(root, 'teams'), undefined);
    inbox = new Inbox({ file: join(root, 'inbox.jsonl'), now: () => NOW });
    store.save({ id: 'pr', name: 'PR watcher', directory: '/tmp/pr', workspaceId: 'w', serverId: 's', createdAt: '2026-12-01T00:00:00.000Z', members: [], charter: { template: 'full-team', approval: 'supervised', retire: 'auto', external: 'auto', externalTools: [], externalRead: [], members: [] }, orchestrator: { sessionId: 'ses_pr', agentId: 'agent-pr', serverId: 's', adoptedAt: '2026-12-01T00:00:00.000Z' } });
    markAlwaysOn(store, 'pr', { now });
    log('2026-12-17T09:58:00.000Z run start', '2026-12-17T09:58:20.000Z run done ok: paseo running, opencode running, nothing started, always-on: 1 healthy, 0 reopened');
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  describe('a hung member is read from the team folder and checked against Paseo, as the CLI sees it (G11 N1b)', () => {
    const TURN = NOW - 3 * 3_600_000;
    const agents = (rows: Array<{ id: string; status: string; updatedAt: string }>): Exec => async () => ({ code: 0, stdout: JSON.stringify([{ id: 'agent-pr', status: 'idle', updatedAt: new Date(NOW).toISOString() }, ...rows]), stderr: '', timedOut: false });
    const coder = (agentId = 'a-coder') => ({ label: 'coder', agentId });
    const report = (agentId = 'a-coder') => setHung(store.folder('pr'), { label: 'coder', agentId, turnStartedAt: TURN, toldAt: TURN + 1, line: 'coder has been in one turn for 3 h with no change. The oldest process under its worktree is gh (pid 7).' });
    beforeEach(() => { store.save({ ...store.get('pr')!, members: [coder() as never] }); });

    test('it makes an orchestrator with nothing else going stuck, while that turn is the one reported', async () => {
      report();
      const same = agents([{ id: 'a-coder', status: 'running', updatedAt: new Date(TURN).toISOString() }]);
      expect(await row({ exec: same })).toBe('stuck');
      expect(await status({ exec: same })).toContain('coder has been in one turn for 3 h');
    });

    test('not for a turn that began after it, a member that was replaced, or one that went idle', async () => {
      report();
      expect(await row({ exec: agents([{ id: 'a-coder', status: 'running', updatedAt: new Date(TURN + 60_000).toISOString() }]) })).toBe('idle');
      expect(await row({ exec: agents([{ id: 'a-coder', status: 'idle', updatedAt: new Date(TURN).toISOString() }]) })).toBe('idle');
      store.save({ ...store.get('pr')!, members: [coder('a-new') as never] });
      expect(await row({ exec: agents([{ id: 'a-coder', status: 'running', updatedAt: new Date(TURN).toISOString() }, { id: 'a-new', status: 'running', updatedAt: new Date(NOW).toISOString() }]) })).toBe('idle');
    });

    test('a running agent whose time of change Paseo did not give is not shown as hung: an unknown timestamp is not evidence', async () => {
      report();
      const noTime: Exec = async () => ({ code: 0, stdout: JSON.stringify([{ id: 'agent-pr', status: 'idle' }, { id: 'a-coder', status: 'running' }, { id: 'a-bad', status: 'running', updatedAt: 'soon' }]), stderr: '', timedOut: false });
      expect(await row({ exec: noTime })).toBe('idle');
      expect(await status({ exec: noTime })).not.toContain('coder has been in one turn');
      new TaskStore(id => store.folder(id)).create('pr', { from: 'orchestrator', to: 'coder', message: 'q' });
      expect(await status({ exec: noTime })).toContain('1 task open and moving');
    });

    test('another member\'s open task keeps the orchestrator working, with the hung member added to the reason', async () => {
      report();
      new TaskStore(id => store.folder(id)).create('pr', { from: 'orchestrator', to: 'reviewer', message: 'q' });
      const same = agents([{ id: 'a-coder', status: 'running', updatedAt: new Date(TURN).toISOString() }]);
      expect(await row({ exec: same })).toBe('working');
      expect(await status({ exec: same })).toContain('1 task open and moving; coder has been in one turn');
    });
  });

  test('G7: a fault the plugin recorded makes aoo list say faulted, with the error and the remedy in aoo status; a later completed turn (cleared record) brings idle back', async () => {
    new TaskStore(id => store.folder(id)).create('pr', { from: 'orchestrator', to: 'a', message: 'q' });
    inbox.append({ team: 'pr', kind: 'permission', title: 'an ask from six days ago' });
    expect(await row()).toBe('working');
    setFault(store.folder('pr'), { agentId: 'agent-pr', kind: 'auth', message: '[System Error] x-api-key header is required', at: NOW - 5 * 60_000 });
    expect(await row()).toBe('faulted');
    expect(await row({ exec: exec('error') })).toBe('faulted');
    const out = await status();
    expect(out).toContain('state: faulted: its model provider cannot answer since 2026-12-17 09:55Z: [System Error] x-api-key header is required');
    expect(out).toMatch(/openrouter/);
    clearFault(store.folder('pr'));
    expect(await row()).toBe('working');
  });

  test('idle, working, unknown', async () => {
    expect(await row()).toBe('idle');
    expect(await row({ exec: exec('running') })).toBe('working');
    new TaskStore(id => store.folder(id)).create('pr', { from: 'orchestrator', to: 'a', message: 'q' });
    expect(await row()).toBe('working');
    expect(await row({ exec: async () => ({ code: 1, stdout: '', stderr: 'down', timedOut: false }) })).toBe('unknown');
  });

  test('paused by the user, capped by the budget; a user pause wins over the budget', async () => {
    pauseAlwaysOn(store, 'pr', { by: 'budget', reason: 'spent $5.10 of $5', now });
    expect(await row()).toBe('capped');
    expect(await status()).toContain('state: capped: the daily budget of $5 was reached (spent $5.10 of $5)');
    pauseAlwaysOn(store, 'pr', { by: 'user', now });
    expect(await row()).toBe('paused');
    expect(await status()).toContain('state: paused: you paused it on 2026-12-17 10:00Z');
  });

  test('blocked: the status names the inbox item that blocks it', async () => {
    inbox.append({ team: 'pr', kind: 'pr', title: 'PR 12 is ready' });
    expect(await row()).toBe('idle');
    inbox.append({ team: 'pr', kind: 'permission', title: 'coder-1 asks to run npm publish' });
    expect(await row()).toBe('blocked');
    const text = await status();
    expect(text).toContain('state: blocked: 1 unread inbox entry asks for you: [permission] coder-1 asks to run npm publish');
    expect(text).toContain('to do: Open it with `ateam aoo attach "PR watcher"`');
    const json = (await runAoo('status', { name: 'pr', json: true }, ctx())).json as Record<string, string>;
    expect(json).toMatchObject({ state: 'blocked', reason: expect.stringContaining('coder-1 asks to run npm publish'), todo: expect.stringContaining('aoo attach') });
  });

  test('working while it also waits for you; blocked once nothing is going', async () => {
    inbox.append({ team: 'pr', kind: 'permission', title: 'coder-1 asks to run npm publish' });
    expect(await row({ exec: exec('running') })).toBe('working');
    expect(await status({ exec: exec('running') })).toContain('state: working: its agent is running a turn; 1 unread inbox entry asks for you: [permission] coder-1 asks to run npm publish');
    expect(await row({ exec: exec('idle') })).toBe('blocked');
  });

  test('a run that began after a failed one does not make the old failure fresh', async () => {
    log('2026-12-17T09:40:00.000Z run start', '2026-12-17T09:40:20.000Z run done failed: paseo running, opencode failed, nothing started', '2026-12-17T09:59:00.000Z run start');
    expect(await row()).toBe('idle');
    log('2026-12-17T09:55:00.000Z run start', '2026-12-17T09:55:20.000Z run done failed: paseo running, opencode failed, nothing started', '2026-12-17T09:59:00.000Z run start');
    expect(await row()).toBe('down');
  });

  test('stuck: a task that failed', async () => {
    const tasks = new TaskStore(id => store.folder(id));
    tasks.create('pr', { from: 'orchestrator', to: 'coder-1', message: 'q' });
    tasks.update('pr', 'T-1', { by: 'coder-1', state: 'TASK_STATE_FAILED', message: 'no' });
    const at = new Date();
    expect(await row({ now: () => at })).toBe('stuck');
    expect(await status({ now: () => at })).toContain('task T-1 (to coder-1) failed');
  });

  test('down and recovering, from the agent and the watchdog\'s log', async () => {
    expect(await row({ exec: exec('closed') })).toBe('recovering');
    log('2026-12-17T09:58:00.000Z run start', '2026-12-17T09:58:20.000Z run done ok: paseo running, opencode running, nothing started, always-on: 1 healthy, 0 reopened',
      '2026-12-17T09:59:00.000Z always-on pr: the orchestrator is closed; reopening agent-pr (paseo agent reload, then team attach)');
    expect(await status({ exec: exec('closed') })).toContain('state: recovering: its agent is closed; the watchdog began reopening it at 2026-12-17 09:59Z');
    log('2026-12-17T09:58:00.000Z run start', '2026-12-17T09:58:20.000Z run done failed: paseo running, opencode failed, nothing started, always-on: 0 healthy, 0 reopened, 1 failed');
    expect(await row()).toBe('down');
    expect(await status()).toContain('state: down: the opencode server is not running and the watchdog could not start it');
    log();
    expect(await status({ exec: exec('closed') })).toContain('the watchdog has not run at all (is it installed?)');
    expect(await row({ exec: exec(undefined) })).toBe('down');
  });
});

describe('permission asks that nobody can answer any more (G7)', () => {
  const team = { id: 't', name: 'T', orchestrator: { agentId: 'ag' }, members: [] } as unknown as Team;
  const entry = (kind: string, hoursAgo: number) => ({ at: new Date(NOW - hoursAgo * 3_600_000).toISOString(), team: 't', kind, title: `${kind} ${hoursAgo}h` });
  const needs = (unread: ReturnType<typeof entry>[], pendingAsks?: boolean) => readAooSignals({ team, now: NOW, agents: new Map([['ag', 'idle']]), unread, teamFolder: () => '/nonexistent', autostartLog: '', dailyBudget: 5, ...(pendingAsks === undefined ? {} : { pendingAsks }) }).needsYou.map(n => n.title);

  test('a permission ask more than a day old no longer counts when no member has a request open; a recent one and an old question do', () => {
    expect(needs([entry('permission', 30), entry('permission', 2), entry('question', 100)], false)).toEqual(['permission 2h', 'question 100h']);
    // a request still open keeps the old ask, and so does not knowing
    expect(needs([entry('permission', 30)], true)).toEqual(['permission 30h']);
    expect(needs([entry('permission', 30)])).toEqual(['permission 30h']);
    expect(aooState(base({ needsYou: needs([entry('permission', 6 * 24)], false).map(title => ({ kind: 'permission', title })) })).state).toBe('idle');
    expect(aooState(base({ needsYou: needs([entry('permission', 1)]).map(title => ({ kind: 'permission', title })) })).state).toBe('blocked');
  });
});

describe('a model provider that cannot answer (G7: the state word shows it)', () => {
  const fault = (kind: 'auth' | 'limit' | 'unavailable' | 'network' = 'auth') => ({ kind, message: '[System Error] x-api-key header is required', at: minutesAgo(5) });

  test('an idle or errored agent with a fault is faulted, whatever waits in the inbox or the task list; the reason and the remedy name it', () => {
    for (const agent of ['idle', 'error', 'unknown'] as const) {
      const result = aooState(base({ agent, fault: fault(), needsYou: [{ kind: 'permission', title: 'old ask' }], active: 1, failed: [{ id: 'T-1', to: 'a' }] }));
      expect(result.state).toBe('faulted');
      expect(result.reason).toContain('x-api-key header is required');
    }
    expect(aooState(base({ fault: fault('auth') })).todo).toMatch(/openrouter/);
    expect(aooState(base({ fault: fault('network') })).todo).toMatch(/connection/);
    expect(aooState(base({ fault: fault('limit') })).todo).toMatch(/budget or quota/);
    expect(aooState(base({ fault: fault('unavailable') })).todo).toMatch(/opencode models/);
  });

  test('the order: paused and capped win, a gone agent is down or recovering, a running turn is working; no fault is the old table', () => {
    expect(word({ fault: fault(), paused: { by: 'user', at: '2026-12-17T09:00:00.000Z' } })).toBe('paused');
    expect(word({ fault: fault(), paused: { by: 'budget', at: '2026-12-17T09:00:00.000Z' } })).toBe('capped');
    expect(word({ fault: fault(), agent: 'closed' })).toBe('recovering');
    expect(word({ fault: fault(), agent: 'none' })).toBe('down');
    expect(word({ fault: fault(), agent: 'running' })).toBe('working');
    expect(word({ agent: 'error' })).toBe('recovering');
  });

  test('readAooSignals shows a record only for the roster\'s agent and only while it is recent', () => {
    const team = { id: 't', name: 'T', orchestrator: { agentId: 'ag' }, members: [] } as unknown as Team;
    const src = { team, now: NOW, agents: new Map([['ag', 'idle']]), unread: [], teamFolder: () => '/nonexistent', autostartLog: '', dailyBudget: 5 };
    const record = { agentId: 'ag', kind: 'auth' as const, message: 'x-api-key header is required', at: minutesAgo(5) };
    expect(readAooSignals({ ...src, fault: record }).fault).toMatchObject({ kind: 'auth' });
    expect(readAooSignals({ ...src, fault: { ...record, agentId: 'other' } }).fault).toBeUndefined();
    expect(readAooSignals({ ...src, fault: { ...record, at: NOW - 7 * 3_600_000 } }).fault).toBeUndefined();
    expect(readAooSignals(src).fault).toBeUndefined();
  });
});
