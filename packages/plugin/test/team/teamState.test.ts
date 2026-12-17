// The team's durable state: what the orchestrator records survives a restart, the members' tasks, worktrees, branches, PRs, activity
// and agent status are read live, and team_state shows it in a few lines.
import { existsSync, mkdirSync, readFileSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import type { AgentToolContext } from '@getpaseo/plugin/server';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { TaskService, TaskStore } from '../../server/tasks';
import { CursorStore } from '../../server/tasks/CursorStore';
import { TEAM_STATE_TOOL, TeamNotes, TeamState } from '../../server/team/teamState';
import { teamStateTool } from '../../server/team/teamStateTool';
import { hookAgent } from '../helpers/fakes';
import { harness, member, type Harness } from '../helpers/tasks';

let h: Harness;
let notes: TeamNotes;
let state: TeamState;
let timers: Array<{ fn: () => void; ms: number }>;
let clock: number;

const PR = 'https://github.com/o/r/pull/28';

beforeEach(() => {
  clock = Date.now();
  timers = [];
  h = harness(['coder', 'reviewer'], [member('coder', { worktree: true }), member('reviewer', { checks: ['coder'] }), member('communicator', { state: 'planned', start: 'on-demand' })], { service: { now: () => clock } });
  h.paseo.addAgent('a-coder');
  h.paseo.addAgent('a-reviewer');
  const team = h.team();
  team.members.find(m => m.label === 'coder')!.worktree = { path: '/wt/coder', branch: 'coder/state', repo: '/repo' };
  h.store.save(team);
  notes = new TeamNotes(id => h.store.folder(id), () => new Date(clock).toISOString());
  state = new TeamState({ store: h.store, tasks: h.service, notes, now: () => clock, schedule: (fn, ms) => { const timer = { fn, ms }; timers.push(timer); return () => { timers = timers.filter(t => t !== timer); }; } });
});
afterEach(() => h?.cleanup());

const snap = async () => state.snapshot(h.paseo.api, h.team());
const view = async (label: string) => (await snap()).members.find(m => m.label === label)!;
const orchestrator = hookAgent({ id: 'a-orchestrator', metadata: { team: { project: 'Guess', label: 'orchestrator' } } });
const context = (agent = orchestrator): AgentToolContext => ({ agent, paseo: h.paseo.api, signal: new AbortController().signal });

describe('what the orchestrator records', () => {
  test('decisions, merge order, follow-ups and member notes are kept, closed by id or text, and read again after a restart', () => {
    expect(notes.apply('guess', { decisions: { add: ['model for reviewer-gpt', 'iterm-mcp rebuild'] }, mergeOrder: ['#28', '#27'], followUps: { add: [{ text: 'rebase #27', for: 'coder' }] }, member: { label: 'coder', pr: PR, keepOpen: true, note: 'waiting for #28' } }))
      .toEqual(['D1 recorded', 'D2 recorded', 'merge order set', 'F3 recorded', 'coder updated']);
    expect(notes.apply('guess', { decisions: { resolve: ['D1'] }, followUps: { done: ['rebase #27'] } })).toEqual(['D1 closed', 'F3 closed']);
    const again = new TeamNotes(id => h.store.folder(id));
    expect(again.read('guess')).toMatchObject({
      decisions: [{ id: 'D2', text: 'iterm-mcp rebuild' }],
      mergeOrder: ['#28', '#27'],
      followUps: [],
      resolved: ['D1: model for reviewer-gpt', 'F3: rebase #27'],
      members: { coder: { pr: PR, keepOpen: true, note: 'waiting for #28' } },
    });
    expect(again.keepOpen('guess', 'coder')).toBe(true);
  });

  test('a decision that is not open, or a member that does not exist, is refused and nothing is recorded', () => {
    notes.apply('guess', { decisions: { add: ['one'] } });
    expect(() => notes.apply('guess', { decisions: { resolve: ['D9'] }, mergeOrder: ['x'] })).toThrow(/No open decision D9. Open: D1/);
    expect(() => notes.apply('guess', { member: { label: 'ghost', keepOpen: true } }, label => label === 'coder')).toThrow(/ghost is not a member/);
    expect(notes.read('guess').mergeOrder).toEqual([]);
    expect(notes.apply('guess', {})).toEqual([]);
  });

  test('keepOpen false and null clear what was set', () => {
    notes.apply('guess', { member: { label: 'coder', pr: PR, keepOpen: true, note: 'x' } });
    notes.apply('guess', { member: { label: 'coder', pr: null, keepOpen: false, note: null } });
    expect(notes.read('guess').members).toEqual({});
  });
});

describe('the snapshot', () => {
  test('a member shows its agent status, task and state, worktree, branch, PR from its task and last activity', async () => {
    const [{ taskId }] = (await h.call('orchestrator', 'task_send', { to: 'coder', message: 'Build the team state\nwith details' })).json;
    h.service.turnBefore({ id: 'a-coder', metadata: { team: { project: 'Guess', label: 'coder' } } });
    await h.call('coder', 'task_update', { taskId, state: 'working', message: 'on it', artifacts: [{ name: 'pr', url: PR }] });
    h.paseo.agents.get('a-coder')!.status = 'running';
    expect(await view('coder')).toMatchObject({
      label: 'coder', state: 'active', agent: 'running', openTasks: 1,
      task: { id: taskId, state: 'working', summary: 'Build the team state' },
      worktree: '/wt/coder', branch: 'coder/state', pr: PR,
      lastActivityAt: expect.stringMatching(/^20\d\d-/),
    });
    h.paseo.agents.get('a-coder')!.status = 'closed';
    expect((await view('coder')).agent).toBe('closed');
  });

  test('a recorded PR wins over one found in a task; a member that is retired or not started comes from the charter', async () => {
    await h.call('orchestrator', 'task_send', { to: 'coder', message: `see ${PR}` });
    expect((await view('coder')).pr).toBe(PR);
    notes.apply('guess', { member: { label: 'coder', pr: 'https://github.com/o/r/pull/99' } });
    expect((await view('coder')).pr).toBe('https://github.com/o/r/pull/99');
    const team = h.team();
    team.members = team.members.filter(m => m.label !== 'reviewer');
    team.charter!.members.find(m => m.id === 'reviewer')!.state = 'retired';
    team.charter!.members.find(m => m.id === 'reviewer')!.checkout = { path: '/wt/rev', branch: 'rev/x', repo: '/repo' };
    h.store.save(team);
    expect(await view('reviewer')).toMatchObject({ state: 'retired', branch: 'rev/x', openTasks: 0 });
    expect(await view('communicator')).toMatchObject({ state: 'planned' });
  });

  test('an agent that cannot be reached is unknown, not an error', async () => {
    h.paseo.api.agents.ref = (() => { throw new Error('socket closed'); }) as never;
    expect((await view('coder')).agent).toBe('unknown');
  });

  test('the text is a few lines: members, decisions, merge order and follow-ups, with times relative only when asked', async () => {
    await h.call('orchestrator', 'task_send', { to: 'coder', message: 'Build it' });
    h.service.turnBefore({ id: 'a-coder', metadata: { team: { project: 'Guess', label: 'coder' } } });
    await h.service.turnAfter(h.paseo.api, { id: 'a-coder', metadata: { team: { project: 'Guess', label: 'coder' } } }, 'completed');
    notes.apply('guess', { decisions: { add: ['model for the replacement'] }, mergeOrder: ['#28', '#27'], followUps: { add: [{ text: 'rebase', for: 'coder' }] }, member: { label: 'coder', keepOpen: true } });
    const snapshot = await snap();
    const plain = state.render(snapshot);
    expect(plain).toContain('- coder [idle]: T-1 working "Build it" · branch coder/state · wt /wt/coder');
    expect(plain).toContain('keep-open');
    expect(plain).toContain('- reviewer [idle]: no task');
    expect(plain).toContain('- communicator (planned: launch_member to start it): no task');
    expect(plain).toContain('- D1: model for the replacement');
    expect(plain).toContain('1. #28  2. #27');
    expect(plain).toContain('- F2 [for coder]: rebase');
    expect(plain).not.toContain('ago');
    clock += 5 * 60_000;
    expect(state.render(snapshot, clock)).toMatch(/active \d{4}-\d\d-\d\d \d\d:\d\dZ \((5|6)m ago\)/);
    expect(plain.split('\n').length).toBeLessThan(25);
  });
});

describe('STATE.md', () => {
  test('is written a moment after a change, once for a burst, and again only when its text changed', async () => {
    state.touch(h.paseo.api, 'guess');
    state.touch(h.paseo.api, 'guess');
    expect(timers).toHaveLength(1);
    expect(existsSync(state.statePath('guess'))).toBe(false);
    timers.shift()!.fn();
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(readFileSync(state.statePath('guess'), 'utf8')).toContain('# Team state: Guess');
    notes.apply('guess', { decisions: { add: ['pick a model'] } });
    state.touch(undefined, 'guess');
    expect(timers).toHaveLength(1);
    timers[0].fn();
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(readFileSync(state.statePath('guess'), 'utf8')).toContain('D1: pick a model');
  });

  test('nothing is armed while nothing changes, and an ended team is not written', async () => {
    expect(timers).toHaveLength(0);
    h.store.update('guess', team => { team.endedAt = 'now'; });
    state.touch(h.paseo.api, 'guess');
    timers[0].fn();
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(existsSync(state.statePath('guess'))).toBe(false);
  });
});

describe('team_state', () => {
  test('reads with no input, records and reads back, and only the orchestrator may call it', async () => {
    const tool = teamStateTool(h.store, state, notes);
    expect(tool.name).toBe(TEAM_STATE_TOOL);
    const run = (input: object, agent = orchestrator) => tool.execute(tool.input.parse(input), context(agent));
    const first = await run({});
    expect(first.text).toContain('## Members');
    expect(first.text).not.toContain('Recorded');
    const recorded = await run({ decisions: { add: ['which model?'] }, mergeOrder: ['#28'] });
    expect(recorded.text).toMatch(/^Recorded: D1 recorded, merge order set\./);
    expect(recorded.text).toContain('- D1: which model?');
    expect(timers).toHaveLength(1);
    const refused = await run({}, hookAgent({ id: 'a-coder', metadata: { team: { project: 'Guess', label: 'coder' } } }));
    expect(refused).toMatchObject({ isError: true, text: expect.stringContaining('Only the orchestrator') });
    expect(await run({ decisions: { resolve: ['D7'] } })).toMatchObject({ isError: true, text: expect.stringContaining('No open decision D7') });
  });

  test('a restart of the daemon loses nothing: a new state reads the same records', async () => {
    notes.apply('guess', { decisions: { add: ['kept'] }, member: { label: 'coder', pr: PR } });
    const restarted = new TeamState({ store: h.store, tasks: h.service, notes: new TeamNotes(id => h.store.folder(id)), now: () => clock });
    const text = restarted.render(await restarted.snapshot(h.paseo.api, h.team()));
    expect(text).toContain('D1: kept');
    expect(text).toContain(`PR ${PR}`);
  });
});

describe('the wait cursor', () => {
  const asOrchestrator = (service: TaskService) => service.caller(h.paseo.api, orchestrator);

  test('a task_wait with no cursor resumes where the last one ended, also after a restart, and misses nothing the orchestrator\'s own sends moved past', async () => {
    const cursors = new CursorStore(id => h.store.folder(id));
    const service = new TaskService({ store: new TaskStore(id => h.store.folder(id)), teams: h.store, pollMs: 5, cursors });
    const sendAs = async (to: string) => (await service.sendMany(h.paseo.api, await asOrchestrator(service), { to, message: 'work' }))[0].taskId!;
    const done = async (label: string, taskId: string) => service.update(h.paseo.api, { team: h.team(), label, agentId: `a-${label}` }, { taskId, state: 'completed', message: `${label} done` });

    const first = await sendAs('coder');
    await done('coder', first);
    const one = await service.wait(await asOrchestrator(service), { timeoutSeconds: 0 });
    expect(one.changed.map(t => t.id)).toEqual([first]);

    const second = await sendAs('reviewer');
    await done('reviewer', second);
    // the orchestrator's own send moves the old baseline past the reviewer's completion
    const third = await sendAs('coder');

    const restarted = new TaskService({ store: new TaskStore(id => h.store.folder(id)), teams: h.store, pollMs: 5, cursors: new CursorStore(id => h.store.folder(id)) });
    const next = await restarted.wait(await asOrchestrator(restarted), { timeoutSeconds: 0 });
    expect(next.changed.map(t => t.id)).toEqual([second]);
    expect(next.changed.map(t => t.id)).not.toContain(third);
    const nothing = await restarted.wait(await asOrchestrator(restarted), { timeoutSeconds: 0 });
    expect(nothing.changed).toEqual([]);
    expect(JSON.parse(readFileSync(join(h.store.folder('guess'), 'cursors.json'), 'utf8')).orchestrator).toBeGreaterThan(0);
  });

  test('a wait on named tasks does not move the cursor past news about the others', async () => {
    const cursors = new CursorStore();
    const service = new TaskService({ store: new TaskStore(id => h.store.folder(id)), teams: h.store, pollMs: 5, cursors });
    const caller = await asOrchestrator(service);
    const [a] = await service.sendMany(h.paseo.api, caller, { to: 'coder', message: 'a' });
    const [b] = await service.sendMany(h.paseo.api, caller, { to: 'reviewer', message: 'b' });
    await service.update(h.paseo.api, { team: h.team(), label: 'reviewer', agentId: 'a-reviewer' }, { taskId: b.taskId!, state: 'completed', message: 'done' });
    await service.wait(caller, { taskIds: [a.taskId!], timeoutSeconds: 0 });
    expect(cursors.get('guess', 'orchestrator')).toBeUndefined();
    const all = await service.wait(caller, { timeoutSeconds: 0 });
    expect(all.changed.map(t => t.id)).toEqual([b.taskId]);
  });

  describe('the persisted cursors', () => {
    const file = () => join(h.store.folder('guess'), 'cursors.json');
    const kept = () => JSON.parse(readFileSync(file(), 'utf8')) as Record<string, number>;

    test('a cursor only moves forward: an older or overlapping wait does not take it back', () => {
      const cursors = new CursorStore(id => h.store.folder(id));
      cursors.set('guess', 'orchestrator', 10);
      cursors.set('guess', 'orchestrator', 8);
      expect(cursors.get('guess', 'orchestrator')).toBe(10);
      expect(kept()).toEqual({ orchestrator: 10 });
      cursors.set('guess', 'orchestrator', 12);
      expect(kept()).toEqual({ orchestrator: 12 });
      expect(new CursorStore(id => h.store.folder(id)).get('guess', 'orchestrator')).toBe(12);
    });

    test('two stores that interleave writes for different labels keep both places', () => {
      const a = new CursorStore(id => h.store.folder(id));
      const b = new CursorStore(id => h.store.folder(id));
      expect(a.get('guess', 'orchestrator')).toBeUndefined();
      expect(b.get('guess', 'watcher')).toBeUndefined();
      a.set('guess', 'orchestrator', 5);
      b.set('guess', 'watcher', 3);
      a.set('guess', 'orchestrator', 6);
      expect(kept()).toEqual({ orchestrator: 6, watcher: 3 });
      expect(b.get('guess', 'orchestrator')).toBe(6);
    });

    test('a stale store cannot take back what another one wrote', () => {
      const a = new CursorStore(id => h.store.folder(id));
      const b = new CursorStore(id => h.store.folder(id));
      a.set('guess', 'orchestrator', 4);
      b.set('guess', 'orchestrator', 9);
      a.set('guess', 'orchestrator', 5);
      expect(kept()).toEqual({ orchestrator: 9 });
    });

    test('a lock left by a process that died is taken over, and none is left behind', () => {
      const cursors = new CursorStore(id => h.store.folder(id));
      cursors.set('guess', 'orchestrator', 1);
      mkdirSync(join(h.store.folder('guess'), 'cursors.lock'));
      utimesSync(join(h.store.folder('guess'), 'cursors.lock'), new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));
      cursors.set('guess', 'orchestrator', 2);
      expect(kept()).toEqual({ orchestrator: 2 });
      expect(existsSync(join(h.store.folder('guess'), 'cursors.lock'))).toBe(false);
    });

    test('in memory only, it also only moves forward', () => {
      const cursors = new CursorStore();
      cursors.set('guess', 'orchestrator', 7);
      cursors.set('guess', 'orchestrator', 3);
      expect(cursors.get('guess', 'orchestrator')).toBe(7);
    });
  });
});
