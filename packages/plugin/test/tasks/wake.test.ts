// An orchestrator that is the user's own session is woken when its members finish: one batched prompt, only when it is idle,
// and nothing at all while nothing changed.
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { TaskService, TaskStore } from '../../server/tasks';
import { WakeState } from '../../server/tasks/WakeState';
import { harness, type Harness } from '../helpers/tasks';

let h: Harness;
afterEach(() => h?.cleanup());
const agent = (label: string) => ({ id: `a-${label}`, metadata: { team: { id: 'Guess', label } } });
const toOrchestrator = () => h.paseo.sends.filter(s => s.agentId === 'a-orchestrator');

interface Clock { at: number }

function adoptedHarness(labels: string[], extra: Partial<NonNullable<Parameters<typeof harness>[2]>['service']> = {}) {
  const clock: Clock = { at: 1_000_000 };
  const timers: Array<{ run: () => void; ms: number }> = [];
  h = harness(labels, undefined, {
    service: {
      now: () => clock.at,
      wake: { setTimer: (run, ms) => { timers.push({ run, ms }); return timers.length - 1; }, debounceMs: 20_000, minIdleMs: 30_000, minGapMs: 60_000 },
      ...extra,
    },
  });
  h.store.update('guess', team => { team.orchestrator = { sessionId: 'ses_1', agentId: 'a-orchestrator', serverId: 'srv_1', adoptedAt: '2026-12-14T10:00:00Z', boundarySeq: 0 }; });
  h.paseo.addAgent('a-orchestrator', { sessionId: 'ses_1' });
  return { clock, timers };
}

const finish = async (label: string, taskId: string, message = 'done') => h.call(label, 'task_update', { taskId, state: 'completed', message });
const sendTask = async (to: string) => h.call('orchestrator', 'task_send', { to, message: `work for ${to}` });

describe('the wake', () => {
  test('a finished task arms one timer and sends nothing yet; nothing is armed while nothing changed', async () => {
    const { timers } = adoptedHarness(['p1']);
    await sendTask('p1');
    await h.call('p1', 'task_update', { taskId: 'T-1', state: 'working', message: 'on it' });
    expect(h.service.hasWakeTimer('guess')).toBe(false);
    expect(timers).toHaveLength(0);
    await finish('p1', 'T-1');
    expect(toOrchestrator()).toHaveLength(0);
    expect(timers).toEqual([{ run: expect.any(Function), ms: 20_000 }]);
  });

  test('when it fires and the orchestrator is idle it gets one prompt that cannot be taken for the user, and the task updates are read', async () => {
    const { timers } = adoptedHarness(['p1']);
    await sendTask('p1');
    await finish('p1', 'T-1', 'PR 12 opened');
    timers[0].run();
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(toOrchestrator()).toHaveLength(1);
    const [{ text, options }] = toOrchestrator();
    expect(text.startsWith('[task T-1 completed by p1] PR 12 opened')).toBe(true);
    expect(text).toBe('[task T-1 completed by p1] PR 12 opened');
    expect(options).toMatchObject({ activeTurnBehavior: 'queue', sourceAgentId: 'a-p1' });
    expect(await h.service.wakeNow('guess')).toBe('none');
    expect(toOrchestrator()).toHaveLength(1);
  });

  test('G7: a wake queued before the team was paused is held at delivery, and goes out once it is resumed', async () => {
    const { timers } = adoptedHarness(['p1']);
    h.store.update('guess', team => { (team as { alwaysOn?: unknown }).alwaysOn = { dailyBudget: 5, since: '2026-12-01T00:00:00.000Z' }; });
    await sendTask('p1');
    await finish('p1', 'T-1', 'PR 12 opened');
    expect(timers).toHaveLength(1);
    h.store.update('guess', team => { (team.alwaysOn as { pausedAt?: string; pausedBy?: string }).pausedAt = '2026-12-29T23:00:00.000Z'; (team.alwaysOn as { pausedBy?: string }).pausedBy = 'budget'; });
    expect(await h.service.wakeNow('guess')).toBe('off');
    expect(toOrchestrator()).toHaveLength(0);
    h.store.update('guess', team => { delete (team.alwaysOn as { pausedAt?: string }).pausedAt; });
    expect(await h.service.wakeNow('guess')).toBe('woken');
    expect(toOrchestrator()).toHaveLength(1);
  });

  test('two finishes in the debounce window make one prompt with both', async () => {
    const { timers } = adoptedHarness(['p1', 'p2']);
    await sendTask('p1');
    await sendTask('p2');
    await finish('p1', 'T-1', 'first');
    await finish('p2', 'T-2', 'second');
    expect(timers).toHaveLength(1);
    expect(await h.service.wakeNow('guess')).toBe('woken');
    expect(toOrchestrator()).toHaveLength(1);
    expect(toOrchestrator()[0].text).toContain('first');
    expect(toOrchestrator()[0].text).toContain('second');
  });

  test('a question and a new task from a member count as task updates too', async () => {
    adoptedHarness(['p1']);
    await sendTask('p1');
    await h.call('p1', 'task_update', { taskId: 'T-1', state: 'input-required', message: 'which range?' });
    await h.call('p1', 'task_send', { to: 'orchestrator', message: 'please look at this' });
    expect(await h.service.wakeNow('guess')).toBe('woken');
    expect(toOrchestrator()[0].text).toContain('which range?');
    expect(toOrchestrator()[0].text).toContain('please look at this');
  });

  test('a running orchestrator is not prompted; the end of its turn arms the wake again', async () => {
    const { timers } = adoptedHarness(['p1']);
    await sendTask('p1');
    h.service.turnBefore(agent('orchestrator'));
    await finish('p1', 'T-1');
    timers.shift()!.run();
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(toOrchestrator()).toHaveLength(0);
    expect(h.service.hasWakeTimer('guess')).toBe(false);
    expect(timers).toHaveLength(0);
    await h.service.turnAfter(h.paseo.api, agent('orchestrator'), 'completed');
    expect(toOrchestrator()).toHaveLength(0);
    expect(timers).toHaveLength(1);
  });

  test('the wake persists: three completions in a row each wake the orchestrator with no user input between, and it stops when nothing is open', async () => {
    const { clock, timers } = adoptedHarness(['p1', 'p2', 'p3']);
    for (const label of ['p1', 'p2', 'p3']) await sendTask(label);
    const woken: string[] = [];
    for (const [i, label] of ['p1', 'p2', 'p3'].entries()) {
      await finish(label, `T-${i + 1}`, `result ${i + 1}`);
      expect(timers).toHaveLength(1);
      clock.at += 90_000;
      timers.shift()!.run();
      await new Promise(resolve => setTimeout(resolve, 10));
      expect(toOrchestrator()).toHaveLength(i + 1);
      woken.push(toOrchestrator()[i].text);
      // the orchestrator handles the prompt (a plugin-asked turn, never the user's) and its turn ends; nobody types anything
      h.service.turnBefore(agent('orchestrator'));
      await h.service.turnAfter(h.paseo.api, agent('orchestrator'), 'completed');
      expect(h.service.openTasksOf('guess', label)).toEqual([]);
    }
    expect(woken.map((text, i) => text.includes(`result ${i + 1}`) && !text.includes(`result ${i + 2}`))).toEqual([true, true, true]);
    expect(await h.service.wakeNow('guess')).toBe('none');
    expect(timers).toHaveLength(0);
    expect(h.service.hasWakeTimer('guess')).toBe(false);
    expect(toOrchestrator().some(m => m.text.includes('steering'))).toBe(false);
  });

  test('a watcher in task_wait (a subagent looping it) gets the task updates first: no prompt while it waits, none after it read it', async () => {
    const { timers } = adoptedHarness(['p1']);
    await sendTask('p1');
    const watching = h.call('orchestrator', 'task_wait', { timeoutSeconds: 5 });
    await new Promise(resolve => setTimeout(resolve, 20));
    await finish('p1', 'T-1', 'done');
    expect((await watching).json.changed).toMatchObject([{ id: 'T-1', state: 'completed' }]);
    if (timers.length) timers.shift()!.run();
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(await h.service.wakeNow('guess')).toBe('none');
    expect(toOrchestrator()).toHaveLength(0);
  });

  test('task updates read in the orchestrator\'s own tool call is not sent again', async () => {
    adoptedHarness(['p1']);
    await sendTask('p1');
    await finish('p1', 'T-1');
    await h.call('orchestrator', 'task_get', { taskId: 'T-1' });
    expect(await h.service.wakeNow('guess')).toBe('none');
    expect(toOrchestrator()).toHaveLength(0);
  });

  test('a turn that just ended is left alone until it has been idle, and wakes are spaced', async () => {
    const { clock } = adoptedHarness(['p1', 'p2']);
    await sendTask('p1');
    await sendTask('p2');
    h.service.turnBefore(agent('orchestrator'));
    await h.service.turnAfter(h.paseo.api, agent('orchestrator'), 'completed');
    await finish('p1', 'T-1', 'first');
    expect(await h.service.wakeNow('guess')).toBe('later');
    clock.at += 31_000;
    expect(await h.service.wakeNow('guess')).toBe('woken');
    await finish('p2', 'T-2', 'second');
    clock.at += 10_000;
    expect(await h.service.wakeNow('guess')).toBe('later');
    expect(toOrchestrator()).toHaveLength(1);
    clock.at += 60_000;
    expect(await h.service.wakeNow('guess')).toBe('woken');
    expect(toOrchestrator()).toHaveLength(2);
  });

  test('with the setting off nothing is sent, and the task updates stay for the next task call', async () => {
    adoptedHarness(['p1'], { wake: { mode: () => 'off', setTimer: () => 0 } });
    await sendTask('p1');
    await finish('p1', 'T-1');
    expect(await h.service.wakeNow('guess')).toBe('off');
    expect(toOrchestrator()).toHaveLength(0);
    const waited = await h.call('orchestrator', 'task_wait', { timeoutSeconds: 0 });
    expect(waited.json.changed).toMatchObject([{ id: 'T-1', state: 'completed' }]);
  });

  test('notify mode: the user is notified once, nothing is sent to the chat, and the task updates stay unread for the orchestrator', async () => {
    const notes: Array<{ title: string; body: string; agentId: string }> = [];
    adoptedHarness(['p1'], { wake: { mode: () => 'notify', setTimer: () => 0, notify: async note => { notes.push(note); } } });
    await sendTask('p1');
    await finish('p1', 'T-1', 'PR 12 opened');
    h.service.turnBefore(agent('orchestrator'));
    expect(await h.service.wakeNow('guess')).toBe('woken');
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatchObject({ agentId: 'a-orchestrator', title: expect.stringContaining('Guess') });
    expect(notes[0].body).toContain('PR 12 opened');
    expect(toOrchestrator()).toHaveLength(0);
    expect(await h.service.wakeNow('guess')).toBe('none');
    expect(notes).toHaveLength(1);
    const waited = await h.call('orchestrator', 'task_wait', { timeoutSeconds: 0 });
    expect(waited.json.changed).toMatchObject([{ id: 'T-1', state: 'completed' }]);
  });

  test('notify mode with a notification that fails never falls back to a prompt, and does not loop', async () => {
    const { timers } = adoptedHarness(['p1'], { wake: { mode: () => 'notify', setTimer: () => 0, notify: async () => { throw new Error('no client'); } } });
    await sendTask('p1');
    await finish('p1', 'T-1');
    expect(await h.service.wakeNow('guess')).toBe('failed');
    expect(toOrchestrator()).toHaveLength(0);
    expect(timers).toHaveLength(0);
  });

  test('an ended team and a spawned orchestrator are never woken', async () => {
    adoptedHarness(['p1']);
    await sendTask('p1');
    await finish('p1', 'T-1');
    h.store.update('guess', team => { team.endedAt = '2026-12-14T11:00:00Z'; });
    expect(await h.service.wakeNow('guess')).toBe('none');
    expect(toOrchestrator()).toHaveLength(0);
  });

  test('a prompt that cannot be queued is tried again later, and given up after a few failures', async () => {
    const { timers } = adoptedHarness(['p1'], { deliver: async () => { throw new Error('daemon down'); } });
    await sendTask('p1');
    await finish('p1', 'T-1');
    for (let i = 0; i < 5; i++) {
      expect(timers).toHaveLength(1);
      timers.shift()!.run();
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    expect(timers).toHaveLength(0);
    expect(h.service.hasWakeTimer('guess')).toBe(false);
  });
});

describe('after a restart of the daemon', () => {
  test('unread task updates are still pending on disk and the wake is armed again by the first hook', async () => {
    const root = mkdtempSync(join(tmpdir(), 'agent-teams-wake-'));
    try {
      const folder = (id: string) => join(root, id);
      const { timers } = adoptedHarness(['p1'], { wakeState: new WakeState(folder) });
      await sendTask('p1');
      await finish('p1', 'T-1', 'PR 12 opened');
      const saved = JSON.parse(readFileSync(join(folder('guess'), 'wake.json'), 'utf8'));
      expect(saved.pending).toEqual(['T-1']);
      // a new process: same team and tasks on disk, nothing in memory
      const reborn = new TaskService({
        store: new TaskStore(id => h.store.folder(id)), teams: h.store, wakeState: new WakeState(folder), now: () => 1_000_000,
        wake: { setTimer: (run, ms) => { timers.push({ run, ms }); return 0; } },
      });
      timers.length = 0;
      reborn.resumeWakes(h.paseo.api);
      reborn.resumeWakes(h.paseo.api);
      expect(timers).toHaveLength(1);
      expect(await reborn.wakeNow('guess')).toBe('woken');
      expect(h.paseo.sends.filter(s => s.agentId === 'a-orchestrator')[0].text).toContain('PR 12 opened');
      expect(JSON.parse(readFileSync(join(folder('guess'), 'wake.json'), 'utf8')).pending).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
