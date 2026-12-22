import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import type { Team } from '../../server/model';
import { lastGoals, resetDecision, resetMemberTool, type ResetFacts } from '../../server/team/reset';
import { hookAgent } from '../helpers/fakes';
import { harness, member, type Harness } from '../helpers/tasks';

const facts = (over: Partial<ResetFacts> = {}): ResetFacts => ({ label: 'coder', received: 1, openTasks: [], lastGoals: ['G11'], goal: 'G12', ...over });

describe('resetDecision (G18)', () => {
  test('C1: work of a different goal starts the member over', () => {
    expect(resetDecision(facts())).toEqual({ reset: true });
    expect(resetDecision(facts({ goal: undefined }))).toEqual({ reset: true });
  });

  test('C2: work of the goal the member just did (a follow-up, an attached directive) keeps its conversation', () => {
    expect(resetDecision(facts({ goal: 'G11' }))).toMatchObject({ reset: false, reason: expect.stringContaining('keeps its conversation') });
    expect(resetDecision(facts({ lastGoals: ['G10', 'G11'], goal: 'G10' }))).toMatchObject({ reset: false });
  });

  test('C4: an open task or an unpushed worktree is never reset, whatever the goal', () => {
    expect(resetDecision(facts({ openTasks: ['T-4'] }))).toMatchObject({ reset: false, reason: expect.stringContaining('T-4') });
    expect(resetDecision(facts({ blocker: 'branch feat/x is not on origin: push it' }))).toMatchObject({ reset: false, reason: expect.stringContaining('not on origin') });
    expect(resetDecision(facts({ openTasks: ['T-4'], goal: 'G11' }))).toMatchObject({ reason: expect.stringContaining('open tasks') });
  });

  test('a member that never worked has nothing to reset', () => {
    expect(resetDecision(facts({ received: 0, lastGoals: [] }))).toMatchObject({ reset: false, reason: expect.stringContaining('nothing to reset') });
  });
});

let h: Harness;
let replaced: Array<{ label: string; why: string; origin: string }>;
let blocker: string | undefined;

beforeEach(() => {
  h = harness(['coder'], [member('coder', { state: 'active' })]);
  h.paseo.addAgent('a-orchestrator');
  h.paseo.addAgent('a-coder');
  replaced = [];
  blocker = undefined;
});
afterEach(() => h.cleanup());

const send = async (message: string) => (await h.call('orchestrator', 'task_send', { to: 'coder', message })).json[0].taskId as string;
const finish = (taskId: string) => h.call('coder', 'task_update', { taskId, state: 'completed', message: 'done' });
const agentOf = (label: string) => hookAgent({ id: `a-${label}`, metadata: { team: { id: 'Guess', label } } });
const reset = (as: string, input: Record<string, unknown>) => {
  const tool = resetMemberTool(h.store, {
    replace: async (_paseo, _team: Team, label, why, origin) => { replaced.push({ label, why, origin }); return { agentId: 'a-new', message: `${label} was replaced` }; },
    tasks: h.service,
    blocker: async () => blocker,
  });
  return tool.execute(tool.input.parse(input), { agent: agentOf(as), paseo: h.paseo.api, signal: new AbortController().signal });
};
const answer = async (as: string, input: Record<string, unknown>) => JSON.parse((await reset(as, input)).text!);

describe('lastGoals', () => {
  test('are the goal ids of the latest task the member received', async () => {
    const first = await send('G10: the old thing');
    await finish(first);
    await send('G11: spec goals/G11.md, and mind G16');
    expect(lastGoals(h.service.store.list('guess'), 'coder').sort()).toEqual(['G11', 'G16']);
    expect(lastGoals(h.service.store.list('guess'), 'reviewer')).toEqual([]);
  });
});

describe('reset_member', () => {
  test('C1, C3: after a finished goal, work of another goal replaces the member with origin "reset" (its label, via the replacement that keeps worktree and model)', async () => {
    await finish(await send('G11: the playbook'));
    expect(await answer('orchestrator', { member: 'coder', goal: 'g12' })).toMatchObject({ member: 'coder', reset: true });
    expect(replaced).toEqual([{ label: 'coder', why: 'reset for G12', origin: 'reset' }]);
  });

  test('C2: the same goal is not reset, and nothing is replaced', async () => {
    await finish(await send('G11: the playbook'));
    expect(await answer('orchestrator', { member: 'coder', goal: 'G11' })).toMatchObject({ reset: false });
    expect(replaced).toEqual([]);
  });

  test('C4: a member with an open task, or an unpushed worktree, is not reset', async () => {
    const open = await send('G11: the playbook');
    expect(await answer('orchestrator', { member: 'coder', goal: 'G12' })).toMatchObject({ reset: false, reason: expect.stringContaining(open) });
    await finish(open);
    blocker = 'branch feat/coder is not on origin: push it';
    expect(await answer('orchestrator', { member: 'coder', goal: 'G12' })).toMatchObject({ reset: false, reason: expect.stringContaining('push it') });
    expect(replaced).toEqual([]);
  });

  test('a member that never got a task has nothing to reset; the orchestrator is not reset', async () => {
    expect(await answer('orchestrator', { member: 'coder', goal: 'G12' })).toMatchObject({ reset: false });
    expect(await reset('orchestrator', { member: 'orchestrator' })).toMatchObject({ isError: true });
    expect(replaced).toEqual([]);
  });

  test('only the orchestrator may call it', async () => {
    await finish(await send('G11: the playbook'));
    expect(await reset('coder', { member: 'coder', goal: 'G12' })).toMatchObject({ isError: true, text: expect.stringContaining('Only the orchestrator') });
    expect(replaced).toEqual([]);
  });

  test('C5: it asks the user nothing and tells them nothing: no prompt to the orchestrator session either', async () => {
    await finish(await send('G11: the playbook'));
    const before = h.paseo.sends.length;
    await reset('orchestrator', { member: 'coder', goal: 'G12' });
    expect(h.paseo.sends.length).toBe(before);
  });
});

describe('C4: a send that is in flight while the member is reset', () => {
  test('is refused when the roster entry is gone, and goes to the new agent when it is back', async () => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    h.cleanup();
    h = harness(['coder'], [member('coder', { state: 'active' })], { service: { originOf: async () => { await gate; return undefined; } } });
    h.paseo.addAgent('a-orchestrator');
    h.paseo.addAgent('a-coder');
    const gone = h.call('orchestrator', 'task_send', { to: 'coder', message: 'late work' });
    const team = h.team();
    const entry = team.members.find(m => m.label === 'coder')!;
    team.members = team.members.filter(m => m.label !== 'coder');
    h.store.save(team);
    release();
    expect((await gone).json[0]).toMatchObject({ to: 'coder', error: expect.stringContaining('not started') });
    expect(h.service.store.list('guess')).toEqual([]);
    const back = h.team();
    back.members.push({ ...entry, agentId: 'a-new' });
    h.store.save(back);
    h.paseo.addAgent('a-new');
    const task = (await h.call('orchestrator', 'task_send', { to: 'coder', message: 'work' })).json[0].taskId;
    expect(h.service.store.get('guess', task)!.metadata).toBeDefined();
    expect(h.paseo.sends.some(send => send.agentId === 'a-new')).toBe(true);
  });
});
