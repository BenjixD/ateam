import { mkdtempSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { TaskStore } from '../../server/tasks/TaskStore';
import { UpdateBox, updatesText } from '../../server/tasks/UpdateBox';
import { decodeCursor, encodeCursor } from '../../server/tasks/EventLog';
import { teamMeta } from '../../server/protocol';

let root: string;
let store: TaskStore;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'agent-teams-store-')); store = new TaskStore(id => join(root, id)); });
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('TaskStore', () => {
  test('numbers tasks T-1, T-2, ... and keeps them across a new store (restart)', () => {
    store.create('t', { from: 'orchestrator', to: 'a', message: 'one' });
    store.create('t', { from: 'orchestrator', to: 'b', message: 'two' });
    const again = new TaskStore(id => join(root, id));
    expect(again.get('t', 'T-2')?.history?.[0].parts[0].text).toBe('two');
    expect(again.create('t', { from: 'orchestrator', to: 'a', message: 'three' }).id).toBe('T-3');
  });

  test('an update sets the state and message; a message from the assignee is ROLE_AGENT', () => {
    store.create('t', { from: 'orchestrator', to: 'a', message: 'q' });
    const task = store.update('t', 'T-1', { by: 'a', state: 'TASK_STATE_COMPLETED', message: 'yes' });
    expect(task.status).toMatchObject({ state: 'TASK_STATE_COMPLETED' });
    expect(task.history!.map(m => m.role)).toEqual(['ROLE_USER', 'ROLE_AGENT']);
  });

  test('a task file written before the rename, with projectId, still reads and updates', () => {
    store.create('t', { from: 'orchestrator', to: 'a', message: 'q' });
    const file = join(root, 't', 'tasks', 'T-1.json');
    const raw = JSON.parse(readFileSync(file, 'utf8'));
    const uri = Object.keys(raw.metadata)[0];
    const { teamId, ...rest } = raw.metadata[uri];
    raw.metadata[uri] = { ...rest, projectId: teamId };
    writeFileSync(file, JSON.stringify(raw));
    const task = store.update('t', 'T-1', { by: 'a', state: 'TASK_STATE_COMPLETED', message: 'yes' });
    expect(teamMeta(task)).toMatchObject({ teamId: 't', from: 'orchestrator', to: 'a' });
    expect(store.list('t', { to: 'a' }).map(t => t.id)).toEqual(['T-1']);
  });

  test('a finished task refuses changes; an unknown task and unsafe ids are errors or absent', () => {
    store.create('t', { from: 'orchestrator', to: 'a', message: 'q' });
    store.update('t', 'T-1', { by: 'a', state: 'TASK_STATE_FAILED', message: 'no' });
    expect(() => store.update('t', 'T-1', { by: 'a', message: 'more' })).toThrow('can\'t be changed');
    expect(() => store.update('t', 'T-9', { by: 'a', message: 'x' })).toThrow('TaskNotFoundError');
    expect(store.get('t', '../team')).toBeUndefined();
    expect(() => store.create('../x', { from: 'a', to: 'b', message: 'x' })).toThrow('Invalid team id');
  });

  test('list filters by sender, assignee and state, newest change first', async () => {
    store.create('t', { from: 'orchestrator', to: 'a', message: '1' });
    store.create('t', { from: 'orchestrator', to: 'b', message: '2' });
    await new Promise(resolve => setTimeout(resolve, 10));
    store.update('t', 'T-1', { by: 'a', state: 'TASK_STATE_COMPLETED', message: 'done' });
    expect(store.list('t').map(t => t.id)).toEqual(['T-1', 'T-2']);
    expect(store.list('t', { to: 'b' }).map(t => t.id)).toEqual(['T-2']);
    expect(store.list('t', { states: ['TASK_STATE_COMPLETED'] }).map(t => t.id)).toEqual(['T-1']);
  });

  test('every change writes a log line and a task.updated event with growing sequence numbers', () => {
    store.create('t', { from: 'orchestrator', to: 'a', message: 'hello there' });
    store.update('t', 'T-1', { by: 'a', state: 'TASK_STATE_COMPLETED', message: 'ok' });
    const log = readFileSync(store.logPath('t'), 'utf8').trim().split('\n');
    expect(log).toHaveLength(2);
    expect(log[0]).toContain('orchestrator → a');
    expect(log[1]).toContain('completed');
    const events = store.events('t').entries();
    expect(events.map(e => [e.seq, e.name])).toEqual([[1, 'task.updated'], [2, 'task.updated']]);
    expect(new TaskStore(id => join(root, id)).events('t').lastSeq()).toBe(2);
  });

  test('artifacts are added with ids, and a repeated id is refused', () => {
    store.create('t', { from: 'orchestrator', to: 'a', message: 'q' });
    const task = store.update('t', 'T-1', { by: 'a', artifacts: [{ name: 'branch', parts: [{ text: 'feat/x' }], artifactId: 'x1' }] });
    expect(task.artifacts).toHaveLength(1);
    expect(() => store.update('t', 'T-1', { by: 'a', artifacts: [{ name: 'again', parts: [{ text: 'y' }], artifactId: 'x1' }] })).toThrow('already exists');
  });
});

describe('cursors', () => {
  test('round trip, and a foreign cursor is not accepted', () => {
    expect(decodeCursor(encodeCursor(7))).toBe(7);
    expect(decodeCursor('nonsense')).toBeUndefined();
  });
});

describe('TaskStore.list cache', () => {
  const tasksDir = () => join(root, 't', 'tasks');
  /** Makes the folder look old, as it is when nothing has been written for a while (a recent folder is checked file by file). */
  const age = () => utimesSync(tasksDir(), new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));
  const states = (filter = {}) => store.list('t', filter).map(task => `${task.id}:${task.status.state.replace('TASK_STATE_', '')}`).sort();

  test('a write by another process shows on the next list, in a folder just written and in an old one', () => {
    store.create('t', { from: 'orchestrator', to: 'a', message: 'one' });
    expect(states({ to: 'a' })).toEqual(['T-1:SUBMITTED']);
    const other = new TaskStore(id => join(root, id));
    other.update('t', 'T-1', { by: 'a', state: 'TASK_STATE_COMPLETED', message: 'done' });
    other.create('t', { from: 'orchestrator', to: 'a', message: 'two' });
    expect(states({ to: 'a' })).toEqual(['T-1:COMPLETED', 'T-2:SUBMITTED']);
    age();
    expect(states({ to: 'a' })).toEqual(['T-1:COMPLETED', 'T-2:SUBMITTED']);
    other.update('t', 'T-2', { by: 'a', state: 'TASK_STATE_WORKING' });
    expect(states({ to: 'a' })).toEqual(['T-1:COMPLETED', 'T-2:WORKING']);
    age();
    expect(states({ to: 'a' })).toEqual(['T-1:COMPLETED', 'T-2:WORKING']);
    rmSync(join(tasksDir(), 'T-1.json'));
    expect(states({ to: 'a' })).toEqual(['T-2:WORKING']);
  });

  test('a file with the same inode, size and mtime is not parsed again', () => {
    store.create('t', { from: 'orchestrator', to: 'a', message: 'one' });
    age();
    expect(states()).toEqual(['T-1:SUBMITTED']);
    // Other content of the same size and mtime, written in place: nothing says it changed, so the answer comes from memory.
    const file = join(tasksDir(), 'T-1.json');
    const before = statSync(file);
    const original = readFileSync(file, 'utf8');
    writeFileSync(file, original.replace('TASK_STATE_SUBMITTED', 'TASK_STATE_COMPLETED'));
    utimesSync(file, before.atime, before.mtime);
    expect(states()).toEqual(['T-1:SUBMITTED']);
    // An atomic write (a new file renamed over it) is seen.
    writeFileSync(`${file}.tmp`, original);
    renameSync(`${file}.tmp`, file);
    expect(states()).toEqual(['T-1:SUBMITTED']);
  });

  test('what list returns is the caller\'s: changing it does not change the next list', () => {
    store.create('t', { from: 'orchestrator', to: 'a', message: 'one' });
    age();
    store.list('t')[0].status.state = 'TASK_STATE_COMPLETED';
    store.list('t', { unordered: true })[0].history!.length = 0;
    expect(store.list('t')[0]).toMatchObject({ status: { state: 'TASK_STATE_SUBMITTED' }, history: [expect.anything()] });
  });

  test('order is most recently written first, filters as before, and a missing team has no tasks', () => {
    for (const to of ['a', 'b', 'a']) store.create('t', { from: 'orchestrator', to, message: to });
    store.update('t', 'T-1', { by: 'a', state: 'TASK_STATE_WORKING' });
    expect(store.list('t').map(task => task.id)).toEqual(['T-1', 'T-3', 'T-2']);
    expect(store.list('t', { to: 'a', states: ['TASK_STATE_SUBMITTED'] }).map(task => task.id)).toEqual(['T-3']);
    expect(store.list('t', { from: 'a' })).toEqual([]);
    expect(store.list('nobody')).toEqual([]);
  });
});

describe('UpdateBox', () => {
  test('a change is unread until read; a new change makes it unread again', () => {
    const updates = new UpdateBox();
    updates.notify('t', 'a', 'T-1');
    expect(updates.unread('t', 'a').map(i => i.taskId)).toEqual(['T-1']);
    updates.markRead('t', 'a', ['T-1']);
    expect(updates.unread('t', 'a')).toEqual([]);
    updates.notify('t', 'a', 'T-1');
    expect(updates.unread('t', 'a')).toHaveLength(1);
    expect(updates.unread('t', 'b')).toEqual([]);
  });

  test('updatesText names the tasks, shortening long lists', () => {
    expect(updatesText(['T-1'])).toBe('[agent-teams] 1 task needs you (T-1): task_list');
    expect(updatesText(['T-1', 'T-2', 'T-3', 'T-4', 'T-5', 'T-6'])).toContain('T-1, T-2, T-3, T-4, T-5 +1 more');
    expect(updatesText([], ['T-2'])).toContain('T-2 is open and you stopped');
  });
});
