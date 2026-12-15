import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { harness, type Harness } from '../helpers/tasks';

let h: Harness;
afterEach(() => h?.cleanup());
const agent = (label: string) => ({ id: `a-${label}`, metadata: { team: { project: 'Guess', label } } });
const sendsTo = (label: string) => h.paseo.sends.filter(s => s.agentId === `a-${label}`);

describe('completion reaches the sender', () => {
  beforeEach(async () => {
    h = harness(['p1']);
    await h.call('orchestrator', 'task_send', { to: 'p1', message: '[q1] is it big?' });
    h.paseo.sends.length = 0;
  });

  test('an idle sender is told at once, with the result, by a queued prompt from the assignee', async () => {
    const result = await h.call('p1', 'task_update', { taskId: 'T-1', state: 'completed', message: '[q1] yes' });
    expect(result.json).toEqual({ taskId: 'T-1', state: 'completed' });
    expect(sendsTo('orchestrator')).toHaveLength(1);
    expect(sendsTo('orchestrator')[0].text).toContain('[task T-1 completed by p1] [q1] yes');
    expect(sendsTo('orchestrator')[0].options).toMatchObject({ activeTurnBehavior: 'queue', sourceAgentId: 'a-p1' });
  });

  test('a sender in the middle of a turn is told when the turn ends, once', async () => {
    h.service.turnBefore(agent('orchestrator'));
    await h.call('p1', 'task_update', { taskId: 'T-1', state: 'completed', message: '[q1] yes' });
    expect(sendsTo('orchestrator')).toHaveLength(0);
    await h.service.turnAfter(h.paseo.api, agent('orchestrator'), 'completed');
    expect(sendsTo('orchestrator')).toHaveLength(1);
    expect(sendsTo('orchestrator')[0].text).toContain('[q1] yes');
    await h.service.turnAfter(h.paseo.api, agent('orchestrator'), 'completed');
    expect(sendsTo('orchestrator')).toHaveLength(1);
  });

  test('a sender blocked in task_wait gets the news in the result and no prompt', async () => {
    const waiting = h.call('orchestrator', 'task_wait', { timeoutSeconds: 5 });
    await new Promise(resolve => setTimeout(resolve, 20));
    await h.call('p1', 'task_update', { taskId: 'T-1', state: 'completed', message: '[q1] yes' });
    const result = await waiting;
    expect(result.json.changed).toMatchObject([{ id: 'T-1', from: 'orchestrator', to: 'p1', state: 'completed', lastMessage: '[q1] yes' }]);
    expect(sendsTo('orchestrator')).toHaveLength(0);
    // read through task_wait: nothing is left to point at after the turn
    await h.service.turnAfter(h.paseo.api, agent('orchestrator'), 'completed');
    expect(sendsTo('orchestrator')).toHaveLength(0);
  });

  test('a working update is not news for the sender; input-required is', async () => {
    await h.call('p1', 'task_update', { taskId: 'T-1', state: 'working', message: 'on it' });
    expect(sendsTo('orchestrator')).toHaveLength(0);
    await h.call('p1', 'task_update', { taskId: 'T-1', state: 'input-required', message: 'which range?' });
    expect(sendsTo('orchestrator')[0].text).toContain('needs an answer');
    expect(sendsTo('orchestrator')[0].text).toContain('task_reply');
  });

  test('task_reply answers an input-required task and puts it back to working, queued for the assignee', async () => {
    await h.call('p1', 'task_update', { taskId: 'T-1', state: 'input-required', message: 'which range?' });
    h.paseo.sends.length = 0;
    const result = await h.call('orchestrator', 'task_reply', { taskId: 'T-1', message: '1 to 10' });
    expect(result.json.state).toBe('working');
    expect(sendsTo('p1')[0].text).toContain('1 to 10');
    expect(sendsTo('p1')[0].options).toMatchObject({ activeTurnBehavior: 'queue' });
  });

  test('task_cancel tells the assignee to stop', async () => {
    const result = await h.call('orchestrator', 'task_cancel', { taskId: 'T-1', reason: 'not needed' });
    expect(result.json.state).toBe('canceled');
    expect(sendsTo('p1')[0].text).toContain('canceled by orchestrator');
    expect((await h.call('p1', 'task_update', { taskId: 'T-1', state: 'completed', message: 'x' })).isError).toBe(true);
  });
});

describe('merged queued messages', () => {
  test('several tasks queued for one member are all open and all answered by one turn', async () => {
    h = harness(['p1']);
    await h.call('orchestrator', 'task_send', { to: 'p1', message: '[q1] a' });
    await h.call('orchestrator', 'task_send', { to: 'p1', message: '[q2] b' });
    expect(sendsTo('p1')).toHaveLength(2);
    await h.call('p1', 'task_update', { taskId: 'T-1', state: 'completed', message: '[q1] yes' });
    await h.call('p1', 'task_update', { taskId: 'T-2', state: 'completed', message: '[q2] no' });
    expect(sendsTo('orchestrator').map(s => s.text)).toEqual(expect.arrayContaining([expect.stringContaining('[q1] yes'), expect.stringContaining('[q2] no')]));
    const all = await h.call('orchestrator', 'task_wait', { taskIds: ['T-1', 'T-2'], returnWhen: 'all', timeoutSeconds: 1 });
    expect(all.json.changed.map((t: any) => t.state)).toEqual(['completed', 'completed']);
  });

  test('a task the member already had when its turn began is reminded about, once', async () => {
    h = harness(['p1']);
    await h.call('orchestrator', 'task_send', { to: 'p1', message: 'work' });
    await new Promise(resolve => setTimeout(resolve, 5));
    h.paseo.sends.length = 0;
    h.service.turnBefore(agent('p1'));
    await h.service.turnAfter(h.paseo.api, agent('p1'), 'completed');
    expect(sendsTo('p1')).toHaveLength(1);
    expect(sendsTo('p1')[0].text).toContain('T-1');
    expect(sendsTo('p1')[0].options).toMatchObject({ activeTurnBehavior: 'queue' });
    h.service.turnBefore(agent('p1'));
    await h.service.turnAfter(h.paseo.api, agent('p1'), 'completed');
    expect(sendsTo('p1')).toHaveLength(1);
  });
});

describe('the user steering a worker', () => {
  test('a turn nobody asked for is noted for the orchestrator, a turn the plugin asked for is not', async () => {
    h = harness(['p1']);
    await h.call('orchestrator', 'task_send', { to: 'p1', message: 'work' });
    h.paseo.sends.length = 0;
    h.service.turnBefore(agent('p1'));
    await h.call('p1', 'task_update', { taskId: 'T-1', state: 'completed', message: 'done' });
    await h.service.turnAfter(h.paseo.api, agent('p1'), 'completed');
    expect(sendsTo('orchestrator').filter(s => s.text.includes('steering'))).toHaveLength(0);
    h.service.turnBefore(agent('p1'));
    await h.service.turnAfter(h.paseo.api, agent('p1'), 'completed');
    expect(sendsTo('orchestrator').map(s => s.text).join('\n')).toContain('The user is steering p1');
  });
});
