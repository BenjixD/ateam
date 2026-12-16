import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { harness, member, type Harness } from '../helpers/tasks';

let h: Harness;
afterEach(() => h?.cleanup());

describe('task_send', () => {
  beforeEach(() => { h = harness(['p1', 'p2']); });

  test('creates a task per recipient and queues the text for each assignee, never interrupting', async () => {
    const result = await h.call('orchestrator', 'task_send', { to: ['p1', 'p2'], message: '[commit] pick a number' });
    expect(result.json).toEqual([{ taskId: 'T-1', to: 'p1' }, { taskId: 'T-2', to: 'p2' }]);
    expect(h.paseo.sends).toHaveLength(2);
    for (const send of h.paseo.sends) {
      expect(send.options).toMatchObject({ activeTurnBehavior: 'queue', sourceAgentId: 'a-orchestrator', sourceAgentServerId: 'srv_1' });
      expect(send.text).toContain('[commit] pick a number');
      expect(send.text).toContain('task_update');
    }
    expect(h.paseo.sends.map(s => s.agentId).sort()).toEqual(['a-p1', 'a-p2']);
  });

  test('messages gives each recipient its own text', async () => {
    await h.call('orchestrator', 'task_send', { messages: [{ to: 'p1', message: 'one' }, { to: 'p2', message: 'two' }] });
    expect(h.paseo.sends.find(s => s.agentId === 'a-p1')!.text).toContain('one');
    expect(h.paseo.sends.find(s => s.agentId === 'a-p2')!.text).toContain('two');
  });

  test('an unknown member, yourself and a member that is not launched are reported per recipient', async () => {
    const result = await h.call('orchestrator', 'task_send', { to: ['nobody', 'orchestrator'], message: 'x' });
    expect(result.json[0].error).toContain('not a member');
    expect(result.json[1].error).toContain('yourself');
    expect(h.paseo.sends).toHaveLength(0);
  });

  test('a delivery that fails keeps the task and warns', async () => {
    h.paseo.sendError = new Error('daemon gone');
    const result = await h.call('orchestrator', 'task_send', { to: 'p1', message: 'x' });
    expect(result.json[0]).toMatchObject({ taskId: 'T-1', to: 'p1' });
    expect(result.json[0].warning).toContain('daemon gone');
    expect((await h.call('p1', 'task_list')).json.tasks).toHaveLength(1);
  });

  test('tasks keep the Paseo agents of sender and assignee, and the team log gets a line', async () => {
    await h.call('orchestrator', 'task_send', { to: 'p1', message: 'hello' });
    const task = JSON.parse(readFileSync(join(h.store.folder('guess'), 'tasks', 'T-1.json'), 'utf8'));
    const meta = task.metadata['https://github.com/BenjixD/agent-teams/a2a/extensions/team/v1'];
    expect(meta).toMatchObject({ from: 'orchestrator', to: 'p1', fromRef: { agentId: 'a-orchestrator' }, toRef: { agentId: 'a-p1' } });
    expect(readFileSync(join(h.store.folder('guess'), 'a2a-log.md'), 'utf8')).toContain('orchestrator → p1');
  });
});

describe('link enforcement', () => {
  beforeEach(() => {
    h = harness(['coder', 'reviewer', 'tester', 'p9'], [
      member('coder'), member('reviewer', { checks: ['coder'] }), member('tester', { talksTo: ['coder'] }), member('p9'),
    ]);
  });

  test('a worker may send to the orchestrator and to its links, in both directions of checks and talks-to', async () => {
    expect((await h.call('coder', 'task_send', { to: 'orchestrator', message: 'q' })).json[0].taskId).toBeDefined();
    expect((await h.call('coder', 'task_send', { to: 'reviewer', message: 'review' })).json[0].taskId).toBeDefined();
    expect((await h.call('reviewer', 'task_send', { to: 'coder', message: 'fix' })).json[0].taskId).toBeDefined();
    expect((await h.call('tester', 'task_send', { to: 'coder', message: 'bug' })).json[0].taskId).toBeDefined();
    expect((await h.call('coder', 'task_send', { to: 'tester', message: 'retest' })).json[0].taskId).toBeDefined();
  });

  test('a worker is refused others, with the links it has and the way round', async () => {
    const result = await h.call('coder', 'task_send', { to: ['p9', 'tester', 'reviewer'], message: 'x' });
    expect(result.json[0].taskId).toBeUndefined();
    expect(result.json[0].error).toMatch(/only to .*orchestrator.*not to p9.*orchestrator/);
    expect(result.json[1].taskId).toBeDefined();
    expect(result.json[2].taskId).toBeDefined();
    const refused = await h.call('reviewer', 'task_send', { to: 'tester', message: 'x' });
    expect(refused.json[0].error).toContain('not to tester');
    expect(h.paseo.sends.every(s => s.agentId !== 'a-p9')).toBe(true);
  });

  test('the orchestrator may send to anyone', async () => {
    const result = await h.call('orchestrator', 'task_send', { to: ['coder', 'reviewer', 'tester', 'p9'], message: 'x' });
    expect(result.json.every((r: any) => r.taskId)).toBe(true);
  });

  test('a charter member that is not launched gets a clear error', async () => {
    h.store.update('guess', team => { team.charter!.members.push(member('later', { state: 'planned' })); });
    const result = await h.call('orchestrator', 'task_send', { to: 'later', message: 'x' });
    expect(result.json[0].error).toContain('launch_member');
  });
});

describe('who may do what', () => {
  beforeEach(async () => {
    h = harness(['p1', 'p2']);
    await h.call('orchestrator', 'task_send', { to: 'p1', message: 'ask' });
  });

  test('only the assignee updates; the orchestrator and the sender may read', async () => {
    expect((await h.call('p2', 'task_update', { taskId: 'T-1', state: 'completed', message: 'x' })).isError).toBe(true);
    expect((await h.call('orchestrator', 'task_update', { taskId: 'T-1', state: 'completed', message: 'x' })).text).toContain('only the assignee');
    expect((await h.call('p2', 'task_get', { taskId: 'T-1' })).text).toContain('Not allowed');
    expect((await h.call('p1', 'task_get', { taskId: 'T-1' })).json.state).toBe('submitted');
  });

  test('task_list shows a worker only its own tasks, the orchestrator all of them', async () => {
    await h.call('orchestrator', 'task_send', { to: 'p2', message: 'ask 2' });
    expect((await h.call('p1', 'task_list')).json.tasks.map((t: any) => t.id)).toEqual(['T-1']);
    expect((await h.call('orchestrator', 'task_list')).json.tasks).toHaveLength(2);
    expect((await h.call('orchestrator', 'task_list', { to: 'p2' })).json.tasks.map((t: any) => t.id)).toEqual(['T-2']);
  });

  test('a state that needs a message refuses to go without one; a finished task can not change', async () => {
    expect((await h.call('p1', 'task_update', { taskId: 'T-1', state: 'completed' })).text).toContain('needs a message');
    await h.call('p1', 'task_update', { taskId: 'T-1', state: 'completed', message: 'yes' });
    expect((await h.call('p1', 'task_update', { taskId: 'T-1', state: 'working' })).text).toContain('already completed');
  });

  test('a caller that is not on a team gets an error, and the team must be recorded', async () => {
    await expect(h.service.caller(h.paseo.api, { id: 'x', metadata: {} })).rejects.toThrow('not a member of a team');
    await expect(h.service.caller(h.paseo.api, { id: 'x', metadata: { team: { project: 'Other', label: 'p1' } } })).rejects.toThrow('not recorded');
  });
});
