// G21 C2: task_wait with no cursor returns only tasks changed since the caller's last wait; a finished task the caller was already handed is not returned again.
import { afterEach, describe, expect, test } from 'vitest';
import { CursorStore } from '../../server/tasks/CursorStore';
import { harness, type Harness } from '../helpers/tasks';

let h: Harness;
afterEach(() => h?.cleanup());

const tick = (ms = 15) => new Promise(resolve => setTimeout(resolve, ms));
const ids = (result: { json: { changed: Array<{ id: string }> } }) => result.json.changed.map(task => task.id);
const wait = (label: string, args: Record<string, unknown> = {}) => h.call(label, 'task_wait', { timeoutSeconds: 0, ...args });
const finish = (label: string, taskId: string) => h.call(label, 'task_update', { taskId, state: 'completed', message: `${label} done` });

/** Thirty-five finished tasks to the orchestrator-watched team, as in a long session. */
async function longSession(count = 35) {
  for (let i = 1; i <= count; i++) {
    await h.call('orchestrator', 'task_send', { to: 'p1', message: `work ${i}` });
    await finish('p1', `T-${i}`);
  }
}

describe('task_wait with no cursor returns news only (G21 C2)', () => {
  test('a wait with no cursor, one after another, returns each task once; a task that changes again is news again', async () => {
    h = harness(['p1', 'p2'], undefined, { service: { cursors: new CursorStore() } });
    await wait('orchestrator');
    await longSession(5);
    expect(ids(await wait('orchestrator'))).toEqual(['T-1', 'T-2', 'T-3', 'T-4', 'T-5']);
    expect(ids(await wait('orchestrator'))).toEqual([]);
    await h.call('orchestrator', 'task_send', { to: 'p2', message: 'more' });
    await h.call('p2', 'task_update', { taskId: 'T-6', state: 'input-required', message: 'which one?' });
    expect(ids(await wait('orchestrator'))).toEqual(['T-6']);
    expect(ids(await wait('orchestrator'))).toEqual([]);
    await h.call('orchestrator', 'task_reply', { taskId: 'T-6', message: 'this one' });
    await finish('p2', 'T-6');
    expect(ids(await wait('orchestrator'))).toEqual(['T-6']);
    expect(ids(await wait('orchestrator'))).toEqual([]);
  });

  test('a named wait does not hand the old finished tasks to the next wait with no cursor, and does not hide the news about the others', async () => {
    h = harness(['p1', 'p2'], undefined, { service: { cursors: new CursorStore() } });
    await wait('orchestrator');
    await longSession(35);
    const named = await wait('orchestrator', { taskIds: ['T-1', 'T-2'] });
    expect(ids(named)).toEqual(['T-1', 'T-2']);
    // asked again for the same finished tasks, they are not news
    expect(ids(await wait('orchestrator', { taskIds: ['T-1', 'T-2'] }))).toEqual([]);
    expect(ids(await wait('orchestrator', { taskIds: ['T-1', 'T-2'], returnWhen: 'all' }))).toEqual([]);
    // the others are news to a wait that watches them all: T-1 and T-2 are not repeated
    const rest = await wait('orchestrator');
    expect(ids(rest)).toHaveLength(33);
    expect(ids(rest)).not.toContain('T-1');
    expect(ids(rest)).not.toContain('T-2');
    expect(ids(await wait('orchestrator'))).toEqual([]);
  });

  test('returnWhen all returns the tasks that finished, once; asked again with nothing new it says so at once', async () => {
    h = harness(['p1'], undefined, { service: { cursors: new CursorStore() } });
    await h.call('orchestrator', 'task_send', { to: 'p1', message: 'a' });
    await finish('p1', 'T-1');
    const first = await wait('orchestrator', { taskIds: ['T-1'], returnWhen: 'all' });
    expect(ids(first)).toEqual(['T-1']);
    const again = await wait('orchestrator', { taskIds: ['T-1'], returnWhen: 'all' });
    expect(again.json.changed).toEqual([]);
    expect(again.json.message).toContain('Nothing new');
  });

  test('a place kept from a log that was reset does not hand over the whole log', async () => {
    const cursors = new CursorStore();
    h = harness(['p1'], undefined, { service: { cursors } });
    await wait('orchestrator');
    await longSession(10);
    cursors.set('guess', 'orchestrator', 5000);
    const result = await wait('orchestrator');
    expect(result.json.truncated).toBeUndefined();
    expect(ids(result).length).toBeLessThan(10);
  });

  test('each caller has its own place: one caller being handed a task does not hide it from another', async () => {
    h = harness(['p1', 'p2'], undefined, { service: { cursors: new CursorStore() } });
    await h.call('orchestrator', 'task_send', { to: 'p1', message: 'a' });
    await h.call('p1', 'task_update', { taskId: 'T-1', state: 'input-required', message: 'q?' });
    await h.call('orchestrator', 'task_reply', { taskId: 'T-1', message: 'yes' });
    await h.call('p1', 'task_update', { taskId: 'T-1', state: 'completed', message: 'done' });
    expect(ids(await wait('orchestrator'))).toEqual(['T-1']);
    expect(ids(await wait('orchestrator'))).toEqual([]);
    await h.call('orchestrator', 'task_send', { to: 'p2', message: 'b' });
    await finish('p2', 'T-2');
    expect(ids(await wait('orchestrator'))).toEqual(['T-2']);
    // p1 did not see T-1's completion by itself: it made it. And p2 sees only its own task.
    expect(ids(await wait('p2'))).toEqual([]);
    expect(ids(await wait('p1', { taskIds: ['T-1'] }))).toEqual(['T-1']);
    expect(ids(await wait('orchestrator', { taskIds: ['T-1'] }))).toEqual([]);
  });

  test('a task handed over by another wait of the caller is not delivered again by one that was buffering it', async () => {
    h = harness(['p1', 'p2'], undefined, { service: { cursors: new CursorStore() } });
    await h.call('orchestrator', 'task_send', { to: ['p1', 'p2'], message: 'a' });
    const buffering = wait('orchestrator', { taskIds: ['T-1', 'T-2'], returnWhen: 'all', timeoutSeconds: 1 });
    await tick();
    await finish('p1', 'T-1');
    await tick(30);
    expect(ids(await wait('orchestrator', { taskIds: ['T-1'] }))).toEqual(['T-1']);
    const late = (await buffering).json;
    expect(late.timedOut).toBe(true);
    expect(ids({ json: late })).toEqual([]);
    expect(late.pending).toEqual(['T-2']);
  });

  test('a cursor the caller names is replayed: what happened after it is returned again, handed over or not', async () => {
    h = harness(['p1'], undefined, { service: { cursors: new CursorStore() } });
    await h.call('orchestrator', 'task_send', { to: 'p1', message: 'a' });
    const before = (await wait('orchestrator')).json.cursor;
    await finish('p1', 'T-1');
    expect(ids(await wait('orchestrator'))).toEqual(['T-1']);
    expect(ids(await wait('orchestrator', { cursor: before }))).toEqual(['T-1']);
    expect(ids(await wait('orchestrator', { cursor: before, taskIds: ['T-1'] }))).toEqual(['T-1']);
    expect(ids(await wait('orchestrator'))).toEqual([]);
  });
});
