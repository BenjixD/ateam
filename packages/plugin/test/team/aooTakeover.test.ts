// G21: a communicator that dies never strands an always-on orchestrator's task. The orchestrator is woken and takes the task over at once
// (it does not wait for the member), the member is brought back in the background without it, nobody is alarmed, and what the plugin
// has to tell the orchestrator wakes it instead of waiting for a tool call an idle daemon never makes. Fakes only: no live daemon.
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { Health } from '../../server/team/health';
import { recordMember } from '../../server/team/roster';
import { TaskService, TaskStore } from '../../server/tasks';
import { NoticeBox } from '../../server/tasks/NoticeBox';
import { WakeState } from '../../server/tasks/WakeState';
import type { WindowManager } from '../../server/team/windows';
import { toTaskStateName } from '../../server/protocol';
import { harness, member, type Harness } from '../helpers/tasks';

let h: Harness;
let health: Health;
let clock: { at: number };
let timers: Array<{ run: () => void; ms: number }>;
let launches: unknown[];
let told: unknown[];
let raised: Promise<void>[];

const windows = { close: async () => undefined, open: async () => undefined } as unknown as WindowManager;
const communicator = () => h.paseo.agents.get('a-communicator')!;
const toOrchestrator = () => h.paseo.sends.filter(s => s.agentId === 'a-orchestrator').map(s => s.text);
const toCommunicator = () => h.paseo.sends.filter(s => s.agentId === 'a-communicator').map(s => s.text);
const agent = (label: string) => ({ id: `a-${label}`, metadata: { team: { id: 'Guess', label } } });
/** Read from the store: task_get would mark the orchestrator's update read. */
const stateOf = async (taskId: string) => toTaskStateName(h.service.store.get('guess', taskId)!.status.state);
const sweep = async () => { health.watch(h.paseo.api, 'guess', 1); await (health as unknown as { sweep(id: string): Promise<void> }).sweep('guess'); };

function setup(options: { alwaysOn?: boolean } = {}) {
  clock = { at: 1_000_000 };
  timers = [];
  launches = [];
  told = [];
  raised = [];
  h = harness(['communicator', 'reviewer'], [member('communicator', { state: 'active' }), member('reviewer', { state: 'active', checks: ['communicator'] })], {
    service: {
      now: () => clock.at,
      notices: new NoticeBox(id => h.store.folder(id)),
      wake: { setTimer: (run, ms) => { timers.push({ run, ms }); return timers.length - 1; }, debounceMs: 20_000, minIdleMs: 30_000, minGapMs: 60_000 },
      onUnreachable: ({ paseo, team, from, to, taskId, reason }) => { raised.push(health.unreachable(paseo, team.id, to, { from, taskId, reason })); },
    },
  });
  h.store.update('guess', team => {
    team.orchestrator = { sessionId: 'ses_1', agentId: 'a-orchestrator', serverId: 'srv_1', adoptedAt: '2026-12-14T10:00:00Z', boundarySeq: 0 };
    if (options.alwaysOn !== false) team.alwaysOn = { dailyBudget: 5, since: '2026-12-14T10:00:00Z', budgetCounts: 'all' };
  });
  h.paseo.addAgent('a-orchestrator', { sessionId: 'ses_1' });
  h.paseo.addAgent('a-reviewer');
  h.paseo.addAgent('a-communicator', { provider: 'opencode/anthropic/claude-haiku-5-5' });
  // A reload brings the agent back, as it does for a member whose server answers again.
  communicator().onReload = () => { communicator().status = 'idle'; };
  health = new Health({
    store: h.store, tasks: h.service, windows,
    teller: { tell: async (note: unknown) => { told.push(note); } } as never,
    launch: async (_paseo: unknown, team: { id: string }, input: any) => {
      launches.push(input);
      const id = `a-new-${launches.length}`;
      h.paseo.addAgent(id);
      recordMember(h.store, team.id, { label: input.member, serverId: 'srv_1', agentId: id, provider: 'opencode', addedAt: 'now' });
      return { agentId: id, label: input.member, provider: 'opencode' };
    },
    now: () => clock.at,
    sleep: async () => {},
    aliveWithinMs: 3000,
    pickupWithinMs: 3000,
    schedule: () => () => {},
  } as never);
}

afterEach(() => h?.cleanup());

/** What the orchestrator is sent when the wake fires: the task updates and notices it has not read. */
async function wake() {
  const before = toOrchestrator().length;
  const result = await h.service.wakeNow('guess');
  return { result, prompts: toOrchestrator().slice(before) };
}

describe('the communicator dies before, during and after its hand-off (G21 C1, C2)', () => {
  beforeEach(() => setup());

  test('before: a task sent to a dead communicator goes to the orchestrator at once, the communicator is reloaded without it, nobody is alarmed', async () => {
    communicator().status = 'closed';
    h.paseo.sendError = new Error('agent is closed');
    const sent = await h.call('orchestrator', 'task_send', { to: 'communicator', message: 'Hourly sweep: Slack #epsilon-platform-team, then re-check the PR ledger.' });
    h.paseo.sendError = undefined;
    await Promise.all(raised);
    const id = sent.json[0].taskId as string;

    expect(await stateOf(id)).toBe('canceled');
    expect(h.paseo.calls.reload).toEqual(['a-communicator']);
    expect(toCommunicator()).toEqual([]);
    expect(communicator().status).toBe('idle');
    const { result, prompts } = await wake();
    expect(result).toBe('woken');
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain(`${id} canceled`);
    expect(prompts[0]).toContain(`You take ${id} over now`);
    expect(prompts[0]).toContain('Hourly sweep: Slack #epsilon-platform-team');
    expect(told).toEqual([]);
  });

  test('during: a communicator that dies in its turn loses the task to the orchestrator on the next sweep, not after hours', async () => {
    const id = (await h.call('orchestrator', 'task_send', { to: 'communicator', message: 'Review the ledger.' })).json[0].taskId as string;
    h.service.turnBefore(agent('communicator'));
    expect(await stateOf(id)).toBe('working');
    const delivered = toCommunicator().length;
    communicator().status = 'error';
    communicator().lastError = 'OpenCode server stopped accepting connections';
    clock.at += 61_000;
    await sweep();

    expect(await stateOf(id)).toBe('canceled');
    expect(h.paseo.calls.reload).toEqual(['a-communicator']);
    expect(toCommunicator().slice(delivered).filter(text => text.includes(`[task ${id}`))).toEqual([]);
    const { result, prompts } = await wake();
    expect(result).toBe('woken');
    expect(prompts[0]).toContain('OpenCode server stopped accepting connections');
    expect(prompts[0]).toContain('do not wait for communicator');
    expect(told).toEqual([]);
  });

  test('during, and the agent cannot be reloaded: the task is still the orchestrator\'s and the member is replaced without it', async () => {
    const id = (await h.call('orchestrator', 'task_send', { to: 'communicator', message: 'Review the ledger.' })).json[0].taskId as string;
    h.service.turnBefore(agent('communicator'));
    communicator().status = 'closed';
    communicator().reloadError = new Error('session cannot be loaded');
    clock.at += 61_000;
    await sweep();

    expect(await stateOf(id)).toBe('canceled');
    expect(launches).toHaveLength(1);
    expect(h.paseo.sends.filter(s => s.agentId === 'a-new-1').map(s => s.text).join('\n')).not.toContain(id);
    expect((await wake()).prompts.join('\n')).toContain(`${id} canceled`);
    expect(told).toEqual([]);
  });

  test('after: the result reported before the communicator died reaches the orchestrator, and the next task finds the member back', async () => {
    const first = (await h.call('orchestrator', 'task_send', { to: 'communicator', message: 'Sweep one.' })).json[0].taskId as string;
    await h.call('communicator', 'task_update', { taskId: first, state: 'completed', message: 'mono-go#12635 needs review' });
    communicator().status = 'closed';
    const { prompts } = await wake();
    expect(prompts[0]).toContain('mono-go#12635 needs review');
    expect(await stateOf(first)).toBe('completed');

    h.paseo.sendError = new Error('agent is closed');
    const second = (await h.call('orchestrator', 'task_send', { to: 'communicator', message: 'Sweep two.' })).json[0].taskId as string;
    h.paseo.sendError = undefined;
    await Promise.all(raised);
    expect(await stateOf(second)).toBe('canceled');
    expect(communicator().status).toBe('idle');
    expect(h.paseo.calls.reload).toEqual(['a-communicator']);
    expect(told).toEqual([]);
  });

  test('a peer\'s task stays with the member: only the orchestrator\'s are taken over', async () => {
    const mine = (await h.call('orchestrator', 'task_send', { to: 'communicator', message: 'Mine.' })).json[0].taskId as string;
    const peer = (await h.call('reviewer', 'task_send', { to: 'communicator', message: 'From the reviewer.' })).json[0].taskId as string;
    communicator().status = 'closed';
    clock.at += 6 * 60_000;
    await sweep();
    expect(await stateOf(mine)).toBe('canceled');
    expect(await stateOf(peer)).not.toBe('canceled');
  });

  test('a team that is not always-on keeps the old way: the task goes back to the revived member', async () => {
    h.cleanup();
    setup({ alwaysOn: false });
    const id = (await h.call('orchestrator', 'task_send', { to: 'communicator', message: 'Mine.' })).json[0].taskId as string;
    h.service.turnBefore(agent('communicator'));
    communicator().status = 'error';
    clock.at += 61_000;
    await sweep();
    expect(await stateOf(id)).not.toBe('canceled');
    expect(toCommunicator().join('\n')).toContain(id);
  });
});

describe('what the plugin has to tell an always-on orchestrator wakes it (G21 C5)', () => {
  beforeEach(() => setup());

  test('a notice arms the wake and is delivered as one prompt, then it is gone', async () => {
    await h.service.notifyOrchestrator(h.paseo.api, h.team(), '[team] communicator stopped and no new worker could be started: no model.');
    expect(timers).toEqual([{ run: expect.any(Function), ms: 20_000 }]);
    const { result, prompts } = await wake();
    expect(result).toBe('woken');
    expect(prompts).toEqual(['[team] communicator stopped and no new worker could be started: no model.']);
    expect(h.service.drainNotes({ team: h.team(), label: 'orchestrator', agentId: 'a-orchestrator' } as never)).toEqual([]);
    expect((await wake()).result).toBe('none');
  });

  test('a notice that could not be queued is kept and tried again', async () => {
    await h.service.notifyOrchestrator(h.paseo.api, h.team(), '[team] communicator may be hung.');
    h.paseo.sendError = new Error('socket closed');
    expect((await wake()).result).toBe('failed');
    h.paseo.sendError = undefined;
    clock.at += 61_000;
    expect((await wake()).prompts).toEqual(['[team] communicator may be hung.']);
  });

  test('a notice left on disk when the daemon stopped wakes the orchestrator after the restart', async () => {
    await h.service.notifyOrchestrator(h.paseo.api, h.team(), '[team] communicator stopped.');
    timers.length = 0;
    const restarted = new TaskService({
      store: new TaskStore(id => h.store.folder(id)), teams: h.store, notices: new NoticeBox(id => h.store.folder(id)), wakeState: new WakeState(id => h.store.folder(id)),
      wake: { setTimer: (run, ms) => { timers.push({ run, ms }); return 0; }, minIdleMs: 0, minGapMs: 0 },
      deliver: async (_paseo, _member, text) => { h.paseo.sends.push({ agentId: 'a-orchestrator', text, options: undefined }); },
    });
    restarted.resumeWakes(h.paseo.api);
    expect(timers).toHaveLength(1);
    expect(await restarted.wakeNow('guess')).toBe('woken');
    expect(toOrchestrator()).toEqual(['[team] communicator stopped.']);
  });

  test('a communicator in one turn for two hours with the orchestrator\'s task open is told once, and nothing is stopped', async () => {
    const id = (await h.call('orchestrator', 'task_send', { to: 'communicator', message: 'Hourly sweep.' })).json[0].taskId as string;
    h.service.turnBefore(agent('communicator'));
    communicator().status = 'running';
    clock.at += 30 * 60_000;
    await sweep();
    expect((await wake()).result).toBe('none');
    clock.at += 90 * 60_000;
    await sweep();
    await sweep();
    const { prompts } = await wake();
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain('communicator has been in one turn for 2 h');
    expect(prompts[0]).toContain(id);
    expect(h.paseo.calls.reload).toEqual([]);
    expect(launches).toEqual([]);
    expect(await stateOf(id)).toBe('working');
  });

  test('a team that is not always-on is not prompted for a notice: it keeps it for its next tool call', async () => {
    h.cleanup();
    setup({ alwaysOn: false });
    await h.service.notifyOrchestrator(h.paseo.api, h.team(), '[team] communicator stopped.');
    expect(timers).toEqual([]);
    expect(toOrchestrator()).toEqual([]);
    expect(h.service.drainNotes({ team: h.team(), label: 'orchestrator', agentId: 'a-orchestrator' } as never)).toEqual(['[team] communicator stopped.']);
  });
});
