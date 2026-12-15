import { afterEach, describe, expect, test } from 'vitest';
import { harness, type Harness } from '../helpers/tasks';

let h: Harness;
afterEach(() => h?.cleanup());
const tick = (ms = 15) => new Promise(resolve => setTimeout(resolve, ms));

describe('task_wait', () => {
  test('times out with pending tasks listed and a cursor to continue from', async () => {
    h = harness(['p1']);
    await h.call('orchestrator', 'task_send', { to: 'p1', message: 'a' });
    const result = await h.call('orchestrator', 'task_wait', { taskIds: ['T-1'], timeoutSeconds: 0 });
    expect(result.json).toMatchObject({ changed: [], timedOut: true, pending: ['T-1'] });
    expect(typeof result.json.cursor).toBe('string');
  });

  test('returns on the first change; the cursor skips what was seen', async () => {
    h = harness(['p1', 'p2']);
    await h.call('orchestrator', 'task_send', { to: ['p1', 'p2'], message: 'a' });
    const first = h.call('orchestrator', 'task_wait', { timeoutSeconds: 5 });
    await tick();
    await h.call('p1', 'task_update', { taskId: 'T-1', state: 'completed', message: 'one' });
    const one = (await first).json;
    expect(one.changed.map((t: any) => t.id)).toEqual(['T-1']);
    const second = h.call('orchestrator', 'task_wait', { cursor: one.cursor, timeoutSeconds: 5 });
    await tick();
    await h.call('p2', 'task_update', { taskId: 'T-2', state: 'completed', message: 'two' });
    expect((await second).json.changed.map((t: any) => t.id)).toEqual(['T-2']);
  });

  test('returnWhen all waits for every named task; an input-required one counts as settled', async () => {
    h = harness(['p1', 'p2']);
    await h.call('orchestrator', 'task_send', { to: ['p1', 'p2'], message: 'a' });
    const waiting = h.call('orchestrator', 'task_wait', { taskIds: ['T-1', 'T-2'], returnWhen: 'all', timeoutSeconds: 5 });
    await tick();
    await h.call('p1', 'task_update', { taskId: 'T-1', state: 'completed', message: 'one' });
    await tick(30);
    await h.call('p2', 'task_update', { taskId: 'T-2', state: 'input-required', message: 'q?' });
    expect((await waiting).json.changed.map((t: any) => t.state)).toEqual(['completed', 'input-required']);
  });

  test('a worker watches its own tasks only, and may not name a task of someone else', async () => {
    h = harness(['p1', 'p2']);
    await h.call('orchestrator', 'task_send', { to: 'p2', message: 'a' });
    expect((await h.call('p1', 'task_wait', { taskIds: ['T-1'], timeoutSeconds: 0 })).text).toContain('Not allowed');
    const quiet = await h.call('p1', 'task_wait', { timeoutSeconds: 0 });
    expect(quiet.json.timedOut).toBe(true);
  });

  test('a wait with no open tasks says so at once', async () => {
    h = harness(['p1']);
    const result = await h.call('orchestrator', 'task_wait', { returnWhen: 'all' });
    expect(result.json.message).toContain('No open tasks');
  });

  test('the timeout is capped at 60 seconds (the tool refuses more)', async () => {
    h = harness(['p1']);
    await expect(h.call('orchestrator', 'task_wait', { timeoutSeconds: 61 })).rejects.toThrow();
  });
});
