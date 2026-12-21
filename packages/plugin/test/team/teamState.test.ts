// The team's durable state: what the orchestrator records survives a restart, the members' tasks, worktrees, branches, PRs, activity
// and agent status are read live, and team_state shows it in a few lines.
import { spawn } from 'node:child_process';
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import type { AgentToolContext } from '@getpaseo/plugin/server';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { TaskService, TaskStore } from '../../server/tasks';
import { CursorStore } from '../../server/tasks/CursorStore';
import { setHung, type HungRecord } from '../../server/team/hungFile';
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
const orchestrator = hookAgent({ id: 'a-orchestrator', metadata: { team: { id: 'Guess', label: 'orchestrator' } } });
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

  test('a decision can be marked as waiting on the user and a follow-up can be for the user (who is not a member); both show in STATE.md, the others do not', async () => {
    expect(notes.apply('guess', { decisions: { add: ['a rule', { text: 'ship it?', needsUser: true }] }, followUps: { add: [{ text: 'answer me', for: 'user' }, { text: 'rebase', for: 'coder' }] } }))
      .toEqual(['D1 recorded', 'D2 recorded', 'F3 recorded', 'F4 recorded']);
    expect(notes.read('guess').decisions).toEqual([{ id: 'D1', text: 'a rule', at: expect.any(String) }, { id: 'D2', text: 'ship it?', at: expect.any(String), needsUser: true }]);
    expect(() => notes.apply('guess', { followUps: { add: [{ text: 'x', for: 'nobody' }] } }, () => false)).toThrow(/not a member/);
    expect(notes.followUpsFor('guess', 'coder').map(f => f.id)).toEqual(['F4']);
    const text = state.render(await snap());
    expect(text).toContain('- D1: a rule');
    expect(text).toContain('- D2 [needs the user]: ship it?');
    expect(text).toContain('- F3 [for user]: answer me');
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
    expect(notes.read('guess').members).toEqual({ coder: { prClearedAt: expect.any(String) } });
  });
});

describe('the snapshot', () => {
  test('a member shows its agent status, task and state, worktree, branch, PR from its task and last activity', async () => {
    const [{ taskId }] = (await h.call('orchestrator', 'task_send', { to: 'coder', message: 'Build the team state\nwith details' })).json;
    h.service.turnBefore({ id: 'a-coder', metadata: { team: { id: 'Guess', label: 'coder' } } });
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
    team.charter!.members.find(m => m.label === 'reviewer')!.state = 'retired';
    team.charter!.members.find(m => m.label === 'reviewer')!.checkout = { path: '/wt/rev', branch: 'rev/x', repo: '/repo' };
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
    h.service.turnBefore({ id: 'a-coder', metadata: { team: { id: 'Guess', label: 'coder' } } });
    await h.service.turnAfter(h.paseo.api, { id: 'a-coder', metadata: { team: { id: 'Guess', label: 'coder' } } }, 'completed');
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

describe('a member reported as hung (G11 N1b)', () => {
  const report = (extra: Partial<HungRecord> = {}) => setHung(h.store.folder('guess'), { label: 'coder', agentId: 'a-coder', turnStartedAt: Date.now() + 60_000, toldAt: 2, line: 'coder has been in one turn for 2 h with no change. The oldest process under its worktree is vitest (pid 9).', ...extra });

  test('team_state shows it while the agent runs, in the member line, and not after it went idle or was replaced', async () => {
    report();
    h.paseo.agents.get('a-coder')!.status = 'running';
    h.paseo.agents.get('a-coder')!.updatedAt = new Date(Date.now() - 60_000).toISOString();
    expect((await view('coder')).hung).toContain('The oldest process under its worktree is vitest');
    expect(state.render(await snap())).toContain('- coder [running]:');
    expect(state.render(await snap())).toContain('hung?: coder has been in one turn for 2 h');
    expect(state.render(await snap(), clock)).toContain('hung?:');
    h.paseo.agents.get('a-coder')!.status = 'idle';
    expect((await view('coder')).hung).toBeUndefined();
    expect(state.render(await snap())).not.toContain('hung?');
    h.paseo.agents.get('a-coder')!.status = 'running';
    report({ agentId: 'a-old' });
    expect((await view('coder')).hung).toBeUndefined();
  });

  test('a record of an earlier turn is not shown for a turn that began after it, or for the same agent before it', async () => {
    h.paseo.agents.get('a-coder')!.status = 'running';
    const turn = Date.now() - 3 * 3_600_000;
    h.paseo.agents.get('a-coder')!.updatedAt = new Date(turn).toISOString();
    report({ turnStartedAt: turn });
    expect((await view('coder')).hung).toContain('coder has been in one turn');
    h.paseo.agents.get('a-coder')!.updatedAt = new Date(turn + 60_000).toISOString();
    const fresh = await view('coder');
    expect(fresh.hung).toBeUndefined();
    expect(state.render(await snap())).not.toContain('hung?');
  });

  test('a member whose turn cannot be dated is not shown the report', async () => {
    report();
    h.paseo.agents.get('a-coder')!.status = 'running';
    h.paseo.agents.get('a-coder')!.updatedAt = undefined;
    expect((await view('coder')).hung).toBeUndefined();
    h.paseo.agents.get('a-coder')!.updatedAt = 'not a date';
    expect((await view('coder')).hung).toBeUndefined();
    h.paseo.agents.get('a-coder')!.updatedAt = new Date(Date.now() - 60_000).toISOString();
    expect((await view('coder')).hung).toContain('coder has been in one turn');
  });

  test('another member of the team is not shown it', async () => {
    report();
    h.paseo.agents.get('a-coder')!.status = 'running';
    h.paseo.agents.get('a-reviewer')!.status = 'running';
    expect((await view('reviewer')).hung).toBeUndefined();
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
    expect(recorded.text).toBe('Recorded: D1 recorded, merge order set. (The state is not echoed: call team_state with no input to read it.)');
    const again = await run({});
    expect(again.text).toContain('## Members');
    expect(again.text).toContain('1 note');
    expect(again.text).not.toContain('which model?');
    const withNotes = await run({ decisions: { add: ['second?'] }, notes: true });
    expect(withNotes.text).toMatch(/^Recorded: D2 recorded\.\n\n/);
    expect(withNotes.text).toContain('## Members');
    expect((await run({ notes: true })).text).toContain('- D1: which model?');
    expect(timers).toHaveLength(1);
    const refused = await run({}, hookAgent({ id: 'a-coder', metadata: { team: { id: 'Guess', label: 'coder' } } }));
    expect(refused).toMatchObject({ isError: true, text: expect.stringContaining('Only the orchestrator') });
    expect(await run({ decisions: { resolve: ['D7'] } })).toMatchObject({ isError: true, text: expect.stringContaining('No open decision D7') });
  });

  describe('the notes are written, and read only on request (T-755)', () => {
    const run = (input: object) => { const tool = teamStateTool(h.store, state, notes); return tool.execute(tool.input.parse(input), context(orchestrator)); };
    const fill = (count: number) => notes.apply('guess', { decisions: { add: Array.from({ length: count }, (_, i) => `standing note number ${i + 1}`) } });

    test('the default reply has the count and no note body; notes: true lists every one', async () => {
      fill(350);
      notes.apply('guess', { decisions: { add: [{ text: 'merge #50 first?', needsUser: true }] }, mergeOrder: ['#28'], followUps: { add: [{ text: 'rebase #27', for: 'coder' }] }, member: { label: 'coder', note: 'keep going' } });
      const text = (await run({})).text!;
      expect(text).not.toContain('standing note');
      expect(text).toContain('- 350 notes (the team\'s own record, not shown); pass notes: true to read them');
      expect(text).toContain('[needs the user]: merge #50 first?');
      expect(text).toContain('1. #28');
      expect(text).toContain('rebase #27');
      expect(text).toContain('note: keep going');
      expect(text.split('\n').length).toBeLessThan(40);
      const all = (await run({ notes: true })).text!;
      for (let i = 1; i <= 350; i++) expect(all).toContain(`: standing note number ${i}\n`);
    });

    test('a closed note\'s text is not shown either, in the reply to the close or after it; notes: true still lists it', async () => {
      fill(2);
      notes.apply('guess', { followUps: { add: [{ text: 'rebase the old branch' }] } });
      const closed = await run({ decisions: { resolve: ['D1'] }, followUps: { done: ['F3'] } });
      const after = await run({});
      expect(closed.text).not.toContain('Recently closed');
      for (const text of [closed.text!, after.text!]) {
        expect(text).not.toContain('standing note number 1');
        expect(text).not.toContain('rebase the old branch');
      }
      expect(after.text).toContain('Recently closed: D1, F3 (their text is not shown; pass notes: true to read it)');
      const all = (await run({ notes: true })).text!;
      expect(all).toContain('Recently closed: D1: standing note number 1 | F3: rebase the old branch');
      expect(state.render(await snap())).toContain('Recently closed: D1: standing note number 1');
    });

    test('the reply does not grow with the notes, and nothing is deleted from the state file', async () => {
      fill(5);
      const small = (await run({})).text!.length;
      fill(500);
      expect((await run({})).text!.length - small).toBeLessThan(10);
      expect(notes.read('guess').decisions).toHaveLength(505);
      expect(JSON.parse(readFileSync(join(h.store.folder('guess'), 'state.json'), 'utf8')).decisions).toHaveLength(505);
    });

    test('no notes and nothing waiting is "none"; a note alone is a singular count; STATE.md keeps the full record', async () => {
      expect((await run({})).text).toMatch(/## Open decisions and notes\n- none\n/);
      fill(1);
      expect((await run({})).text).toContain('- 1 note (the team\'s own record, not shown); pass notes: true to read it');
      expect(state.render(await snap())).toContain('- D1: standing note number 1');
    });

    test('closing a note that is not open names only the latest ids, not hundreds', async () => {
      fill(300);
      const error = await run({ decisions: { resolve: ['D999'] } });
      expect(error).toMatchObject({ isError: true, text: expect.stringContaining('(the latest 10 of 300)') });
      expect((error as { text: string }).text.length).toBeLessThan(200);
    });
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
    expect(new CursorStore(id => h.store.folder(id)).get('guess', 'orchestrator')).toBeGreaterThan(0);
  });

  test('a wait on named tasks does not move the cursor past task updates about the others', async () => {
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
    const folder = () => h.store.folder('guess');
    const store = () => new CursorStore(id => h.store.folder(id));

    test('a cursor only moves forward: an older or overlapping wait does not take it back', () => {
      const cursors = store();
      cursors.set('guess', 'orchestrator', 10);
      cursors.set('guess', 'orchestrator', 8);
      expect(cursors.get('guess', 'orchestrator')).toBe(10);
      cursors.set('guess', 'orchestrator', 12);
      expect(store().get('guess', 'orchestrator')).toBe(12);
    });

    test('two stores that interleave writes for different labels keep both places', () => {
      const a = store();
      const b = store();
      expect(a.get('guess', 'orchestrator')).toBeUndefined();
      expect(b.get('guess', 'watcher')).toBeUndefined();
      a.set('guess', 'orchestrator', 5);
      b.set('guess', 'watcher', 3);
      a.set('guess', 'orchestrator', 6);
      expect(store().get('guess', 'watcher')).toBe(3);
      expect(b.get('guess', 'orchestrator')).toBe(6);
    });

    test('a stale store, or an append from a process that does not know the others, cannot take back what was written', () => {
      const a = store();
      a.set('guess', 'orchestrator', 4);
      store().set('guess', 'orchestrator', 9);
      a.set('guess', 'orchestrator', 5);
      appendFileSync(join(folder(), 'cursors.0.log'), '\n' + JSON.stringify({ l: 'orchestrator', s: 2 }));
      expect(store().get('guess', 'orchestrator')).toBe(9);
    });

    test('writers in many processes at once: every append lands and the highest number wins', async () => {
      const script = `const fs=require('fs');const [dir,label,from]=process.argv.slice(1);for(let i=0;i<200;i++)fs.appendFileSync(dir+'/cursors.0.log',JSON.stringify({l:label,s:Number(from)+i})+'\\n');`;
      mkdirSync(folder(), { recursive: true });
      await Promise.all([['a', 0], ['b', 100], ['a', 50], ['c', 0]].map(([label, from]) => new Promise<void>((resolve, reject) => {
        const child = spawn(process.execPath, ['-e', script, folder(), String(label), String(from)]);
        child.on('exit', code => (code === 0 ? resolve() : reject(new Error(`writer exited ${code}`))));
      })));
      const lines = readFileSync(join(folder(), 'cursors.0.log'), 'utf8').split('\n').filter(Boolean);
      expect(lines).toHaveLength(800);
      expect(lines.every(line => JSON.parse(line).l)).toBe(true);
      const cursors = store();
      expect([cursors.get('guess', 'a'), cursors.get('guess', 'b'), cursors.get('guess', 'c')]).toEqual([249, 299, 199]);
    });

    test('a torn last line is skipped, and a cursors.json from the earlier version is a starting point', () => {
      mkdirSync(folder(), { recursive: true });
      writeFileSync(join(folder(), 'cursors.json'), JSON.stringify({ orchestrator: 7, watcher: 2 }));
      writeFileSync(join(folder(), 'cursors.0.log'), JSON.stringify({ l: 'watcher', s: 5 }) + '\n{"l":"orches');
      const cursors = store();
      expect(cursors.get('guess', 'orchestrator')).toBe(7);
      expect(cursors.get('guess', 'watcher')).toBe(5);
      cursors.set('guess', 'orchestrator', 8);
      expect(store().get('guess', 'orchestrator')).toBe(8);
    });

    describe('compaction', () => {
      vi.setConfig({ testTimeout: 30_000 });
      type Hooks = NonNullable<ConstructorParameters<typeof CursorStore>[1]>['hooks'];
      const small = (hooks?: Hooks) => new CursorStore(id => h.store.folder(id), { maxSegmentBytes: 300, hooks });
      const files = () => readdirSync(folder()).filter(name => name.startsWith('cursors.')).sort();
      const bytes = () => files().reduce((sum, name) => sum + statSync(join(folder(), name)).size, 0);
      const read = () => store();
      const labels = ['orchestrator', 'watcher', 'coder-1', 'coder-2'];

      test('the files stay a few and small however long the history, and no label loses its place', () => {
        const cursors = small();
        for (let i = 1; i <= 1000; i++) cursors.set('guess', labels[i % labels.length], i);
        expect(files().length).toBeLessThanOrEqual(7);
        expect(bytes()).toBeLessThan(2500);
        expect(labels.map(label => read().get('guess', label))).toEqual([1000, 997, 998, 999]);
      }, 30_000);

      test('a writer that appends while a compaction runs loses nothing, whichever point it lands on', () => {
        for (const point of ['afterRotate', 'beforeSnapshot', 'afterSnapshot'] as const) {
          rmSync(folder(), { recursive: true, force: true });
          const writer = store();
          let fired = false;
          const compactor = small({ [point]: () => { if (!fired) { fired = true; writer.set('guess', 'late', 500); writer.set('guess', 'orchestrator', 900); } } });
          for (let i = 1; i <= 30; i++) compactor.set('guess', 'orchestrator', i);
          expect(fired).toBe(true);
          expect(read().get('guess', 'late')).toBe(500);
          expect(read().get('guess', 'orchestrator')).toBe(900);
          // and still after the next compactions have reclaimed the old files
          for (let i = 1; i <= 100; i++) small().set('guess', 'coder-1', i);
          expect(read().get('guess', 'late')).toBe(500);
          expect(read().get('guess', 'orchestrator')).toBe(900);
        }
      });

      test('two compactors racing, one inside the other, leave every maximum', () => {
        const a = store();
        let inner = false;
        const racing = small({ beforeSnapshot: dir => { if (!inner) { inner = true; a.set('guess', 'x', 77); small().compact(dir); } } });
        for (let i = 1; i <= 30; i++) racing.set('guess', 'orchestrator', i);
        expect(inner).toBe(true);
        expect(read().get('guess', 'x')).toBe(77);
        expect(read().get('guess', 'orchestrator')).toBe(30);
        for (let i = 31; i <= 300; i++) small().set('guess', 'orchestrator', i);
        expect(read().get('guess', 'x')).toBe(77);
        expect(read().get('guess', 'orchestrator')).toBe(300);
      });

      test('a crash after the rotation, or after the snapshot and before the reclaiming, loses nothing and the next compaction finishes it', () => {
        for (const point of ['afterRotate', 'beforeSnapshot', 'afterSnapshot'] as const) {
          rmSync(folder(), { recursive: true, force: true });
          let crashed = false;
          const crashing = small({ [point]: () => { if (!crashed) { crashed = true; throw new Error('crash'); } } });
          for (let i = 1; i <= 40; i++) crashing.set('guess', 'orchestrator', i);
          expect(crashed).toBe(true);
          expect(read().get('guess', 'orchestrator')).toBe(40);
          for (let i = 41; i <= 300; i++) small().set('guess', 'orchestrator', i);
          expect(read().get('guess', 'orchestrator')).toBe(300);
          expect(files().length).toBeLessThanOrEqual(7);
        }
      });

      test('a crash while the snapshot is being written leaves a temporary file that is neither read nor kept', () => {
        mkdirSync(folder(), { recursive: true });
        writeFileSync(join(folder(), 'cursors.9.snap.123.abc.tmp'), '{"orchestrator": 9999');
        utimesSync(join(folder(), 'cursors.9.snap.123.abc.tmp'), new Date(Date.now() - 120_000), new Date(Date.now() - 120_000));
        const cursors = small();
        for (let i = 1; i <= 40; i++) cursors.set('guess', 'orchestrator', i);
        expect(read().get('guess', 'orchestrator')).toBe(40);
        expect(files().filter(name => name.endsWith('.tmp'))).toEqual([]);
      });

      test('a torn last record followed by a compaction: the torn line is not in the snapshot and later appends still count', () => {
        const cursors = small();
        cursors.set('guess', 'orchestrator', 3);
        appendFileSync(join(folder(), 'cursors.0.log'), '\n{"l":"orchestrator","s":99');
        for (let i = 4; i <= 40; i++) cursors.set('guess', 'orchestrator', i);
        expect(read().get('guess', 'orchestrator')).toBe(40);
        expect(files().some(name => name.endsWith('.snap'))).toBe(true);
      });

      test('cursors.json and the earlier journal, with records from the new one, are folded into a snapshot and then not needed', () => {
        mkdirSync(folder(), { recursive: true });
        writeFileSync(join(folder(), 'cursors.json'), JSON.stringify({ orchestrator: 7, watcher: 2 }));
        writeFileSync(join(folder(), 'cursors.log'), '\n' + JSON.stringify({ l: 'watcher', s: 5 }) + '\n' + JSON.stringify({ l: 'old', s: 4 }));
        const cursors = small();
        for (let i = 1; i <= 60; i++) cursors.set('guess', 'coder-1', i);
        expect(files()).not.toContain('cursors.log');
        rmSync(join(folder(), 'cursors.json'));
        for (let i = 61; i <= 300; i++) small().set('guess', 'coder-1', i);
        expect([read().get('guess', 'orchestrator'), read().get('guess', 'watcher'), read().get('guess', 'old'), read().get('guess', 'coder-1')]).toEqual([7, 5, 4, 300]);
      });

      describe('an append that was confirmed is never lost', () => {
        /** A writer that picked epoch 0 long ago and appends only now. */
        const stale = (hooks: Hooks = {}) => new CursorStore(id => h.store.folder(id), { maxSegmentBytes: 300, hooks: { ...hooks, epoch: () => 0 } });
        const advanceTo = (epoch: number) => {
          const cursors = store();
          let dir = '';
          cursors.set('guess', 'orchestrator', 1);
          dir = folder();
          for (let i = 0; i < epoch; i++) cursors.compact(dir);
          return { cursors, dir };
        };

        test('the compactor read its state before the late append, the writer confirms it, and the compactor reclaims the old segment', () => {
          const { cursors, dir } = advanceTo(1);
          expect(files()).toContain('cursors.0.log');
          let confirmed: number | undefined;
          const compactor = new CursorStore(id => h.store.folder(id), { hooks: { beforeSnapshot: () => {
            stale().set('guess', 'late', 999);
            confirmed = read().get('guess', 'late');
          } } });
          compactor.compact(dir);
          expect(confirmed).toBe(999);
          expect(files()).not.toContain('cursors.0.log');
          expect(read().get('guess', 'late')).toBe(999);
          cursors.compact(dir);
          cursors.compact(dir);
          expect(read().get('guess', 'late')).toBe(999);
          expect(read().get('guess', 'orchestrator')).toBe(1);
        });

        test('a late writer does not bring back a segment that was reclaimed: it appends on the newest epoch', () => {
          const { cursors, dir } = advanceTo(3);
          expect(files()).not.toContain('cursors.0.log');
          stale().set('guess', 'late', 999);
          expect(files()).not.toContain('cursors.0.log');
          expect(read().get('guess', 'late')).toBe(999);
          cursors.compact(dir);
          cursors.compact(dir);
          expect(read().get('guess', 'late')).toBe(999);
          expect(files().length).toBeLessThanOrEqual(7);
        });

        test('an append that lands in the segment after it was renamed away is read by the compactor; a raw write after that is gone with the file (a writer\'s own read-back never counts it)', () => {
          const { cursors, dir } = advanceTo(1);
          const held = openSync(join(dir, 'cursors.0.log'), 'a');
          const compactor = new CursorStore(id => h.store.folder(id), { hooks: {
            afterRename: () => { writeSync(held, '\n' + JSON.stringify({ l: 'between', s: 41 })); },
            beforeDelete: () => {
              writeSync(held, '\n' + JSON.stringify({ l: 'after', s: 42 }));
            },
          } });
          compactor.compact(dir);
          closeSync(held);
          expect(read().get('guess', 'between')).toBe(41);
          expect(read().get('guess', 'after')).toBeUndefined();
          cursors.compact(dir);
          expect(read().get('guess', 'between')).toBe(41);
        });

        const POINTS = ['afterRotate', 'beforeSnapshot', 'afterTemporary', 'afterSnapshot', 'afterRename', 'beforeDelete'] as const;

        test.each(POINTS)('a compactor that dies at %s: a number confirmed before, or between the snapshot and the rename, is visible at once to a fresh store, and recovered for good', point => {
          rmSync(folder(), { recursive: true, force: true });
          const { cursors, dir } = advanceTo(1);
          stale().set('guess', 'early', 700);
          let crashed = false;
          let confirmed: number | undefined;
          const crash = (at: (typeof POINTS)[number]) => () => {
            if (at === 'afterSnapshot') { stale().set('guess', 'late', 999); confirmed = read().get('guess', 'late'); }
            if (at === point && !crashed) { crashed = true; throw new Error('crash'); }
          };
          const hooks = Object.fromEntries(POINTS.map(at => [at, crash(at)]));
          expect(() => new CursorStore(id => h.store.folder(id), { hooks }).compact(dir)).toThrow('crash');
          const wrote = point === 'afterSnapshot' || point === 'afterRename' || point === 'beforeDelete';
          if (wrote) expect(confirmed).toBe(999);
          // a fresh store, at once: no compact(), no clock
          const fresh = read();
          expect(fresh.get('guess', 'early')).toBe(700);
          expect(fresh.get('guess', 'orchestrator')).toBe(1);
          if (wrote) expect(fresh.get('guess', 'late')).toBe(999);
          // and for good: the clock passes, compactions run, the leftovers are reclaimed
          let clock = Date.now() + 120_000;
          const later = new CursorStore(id => h.store.folder(id), { now: () => clock });
          later.compact(dir);
          clock += 120_000;
          later.compact(dir);
          cursors.compact(dir);
          cursors.compact(dir);
          expect(files().some(name => name.endsWith('.dead') || name.endsWith('.tmp'))).toBe(false);
          expect(read().get('guess', 'early')).toBe(700);
          expect(read().get('guess', 'orchestrator')).toBe(1);
          if (wrote) expect(read().get('guess', 'late')).toBe(999);
        });

        test('a number written into a renamed-away file never counts for the writer, though readers see it until the file is gone', () => {
          const { dir } = advanceTo(1);
          const compactor = new CursorStore(id => h.store.folder(id), { hooks: { afterRename: () => {
            const held = readdirSync(dir).find(name => name.endsWith('.dead'))!;
            appendFileSync(join(dir, held), '\n' + JSON.stringify({ l: 'raw', s: 5 }));
            expect(read().get('guess', 'raw')).toBe(5);
            // a writer wanting 5 for 'raw' does not take that as written: it appends on the live segment
            store().set('guess', 'raw', 5);
          } } });
          compactor.compact(dir);
          expect(read().get('guess', 'raw')).toBe(5);
        });

        test('a compactor that dies between the rename and the delete: what the file holds comes back when its leftover is a minute old', () => {
          const { cursors, dir } = advanceTo(1);
          stale().set('guess', 'late', 999);
          let crashed = false;
          const dying = new CursorStore(id => h.store.folder(id), { hooks: { afterRename: () => { if (!crashed) { crashed = true; throw new Error('crash'); } } } });
          expect(() => dying.compact(dir)).toThrow('crash');
          expect(files().some(name => name.endsWith('.dead'))).toBe(true);
          let clock = Date.now();
          const later = new CursorStore(id => h.store.folder(id), { now: () => clock });
          later.compact(dir);
          expect(files().some(name => name.endsWith('.dead'))).toBe(true);
          clock += 120_000;
          later.compact(dir);
          expect(files().some(name => name.endsWith('.dead'))).toBe(false);
          expect(read().get('guess', 'late')).toBe(999);
          cursors.compact(dir);
          expect(read().get('guess', 'late')).toBe(999);
        });
      });

      test('a writer whose segment was reclaimed under it appends again, so its number can be read back', () => {
        let reclaimed = false;
        const cursors = small({ afterAppend: dir => { if (!reclaimed) { reclaimed = true; for (const name of readdirSync(dir)) if (name.endsWith('.log')) rmSync(join(dir, name)); } } });
        cursors.set('guess', 'orchestrator', 5);
        expect(reclaimed).toBe(true);
        expect(read().get('guess', 'orchestrator')).toBe(5);
      });
    });

    test('in memory only, it also only moves forward', () => {
      const cursors = new CursorStore();
      cursors.set('guess', 'orchestrator', 7);
      cursors.set('guess', 'orchestrator', 3);
      expect(cursors.get('guess', 'orchestrator')).toBe(7);
    });
  });
});

describe('a member\'s current PR (T-910)', () => {
  const NEW = 'https://github.com/o/r/pull/130';
  let open: Set<string>;
  let asked: string[];
  const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

  beforeEach(() => {
    open = new Set();
    asked = [];
    state = new TeamState({ store: h.store, tasks: h.service, notes, now: () => clock, prStates: { isOpen: url => open.has(url), refresh: async urls => { asked.push(...urls); } }, schedule: () => () => {} });
  });

  const report = async (url: string) => {
    const [{ taskId }] = (await h.call('orchestrator', 'task_send', { to: 'coder', message: 'Build it' })).json;
    h.service.turnBefore({ id: 'a-coder', metadata: { team: { id: 'Guess', label: 'coder' } } });
    await h.call('coder', 'task_update', { taskId, state: 'working', message: 'on it', artifacts: [{ name: 'pr', url }] });
    return taskId as string;
  };
  const listed = async () => state.fileOf(h.team(), await snap()).trackedPRs.map(pr => pr.url);

  test('a merged or closed PR is not shown as the member\'s, in team_state, STATE.md or the snapshot file; an open one is', async () => {
    await report(PR);
    expect((await view('coder')).pr).toBeUndefined();
    expect(state.render(await snap())).not.toContain('PR https');
    expect(await listed()).toEqual([]);
    open.add(PR);
    expect((await view('coder')).pr).toBe(PR);
    expect(state.render(await snap())).toContain(`PR ${PR}`);
    expect(await listed()).toEqual([PR]);
    open.delete(PR);
    expect((await view('coder')).pr).toBeUndefined();
  });

  test('a PR the orchestrator recorded is hidden once it is merged, and a state that is not known hides it too', async () => {
    notes.apply('guess', { member: { label: 'coder', pr: 'https://github.com/o/r/pull/99' } });
    expect((await view('coder')).pr).toBeUndefined();
    open.add('https://github.com/o/r/pull/99');
    expect((await view('coder')).pr).toBe('https://github.com/o/r/pull/99');
    open.clear();
    expect((await view('coder')).pr).toBeUndefined();
  });

  test('every PR the records name is asked for in one refresh, before anything is shown', async () => {
    await report(PR);
    notes.apply('guess', { member: { label: 'reviewer', pr: 'https://github.com/o/r/pull/7' } });
    await snap();
    expect(asked.sort()).toEqual([PR, 'https://github.com/o/r/pull/7'].sort());
  });

  test('pr: null sticks: the PR named in the member\'s earlier tasks does not come back, after a restart either; a PR a task names later shows', async () => {
    open.add(PR);
    open.add(NEW);
    await report(PR);
    expect((await view('coder')).pr).toBe(PR);
    await sleep(5);
    clock = Date.now();
    notes.apply('guess', { member: { label: 'coder', pr: null } });
    expect((await view('coder')).pr).toBeUndefined();
    expect(await listed()).toEqual([]);
    expect(state.render(await snap())).not.toContain('PR https');
    notes = new TeamNotes(id => h.store.folder(id), () => new Date(clock).toISOString());
    state = new TeamState({ store: h.store, tasks: h.service, notes, now: () => clock, prStates: { isOpen: url => open.has(url), refresh: async () => {} }, schedule: () => () => {} });
    expect((await view('coder')).pr).toBeUndefined();
    await sleep(5);
    await report(NEW);
    expect((await view('coder')).pr).toBe(NEW);
    expect(await listed()).toEqual([NEW]);
  });

  describe('a later update to a task that named the cleared PR', () => {
    const touch = async (taskId: string, args: Record<string, unknown>) => {
      await h.call('coder', 'task_update', { taskId, state: 'working', ...args });
    };
    const cleared = async () => {
      open.add(PR);
      open.add(NEW);
      const taskId = await report(PR);
      expect((await view('coder')).pr).toBe(PR);
      await sleep(5);
      clock = Date.now();
      notes.apply('guess', { member: { label: 'coder', pr: null } });
      await sleep(5);
      return taskId;
    };

    test('one that names no PR does not bring it back', async () => {
      const taskId = await cleared();
      await touch(taskId, { message: 'still on it' });
      expect((await view('coder')).pr).toBeUndefined();
      expect(await listed()).toEqual([]);
    });

    test('one that names a new PR shows only the new one', async () => {
      const taskId = await cleared();
      await touch(taskId, { message: 'moved on', artifacts: [{ name: 'pr', url: NEW }] });
      expect((await view('coder')).pr).toBe(NEW);
      expect(await listed()).toEqual([NEW]);
    });
  });

  test('recording a PR again ends the clearing', async () => {
    open.add(PR);
    await report(PR);
    await sleep(5);
    clock = Date.now();
    notes.apply('guess', { member: { label: 'coder', pr: null } });
    expect((await view('coder')).pr).toBeUndefined();
    notes.apply('guess', { member: { label: 'coder', pr: PR } });
    expect((await view('coder')).pr).toBe(PR);
    expect(notes.read('guess').members.coder).toEqual({ pr: PR });
  });
});
