// G7 C12: a communicator that dies never strands an always-on orchestrator's task. The plugin waits for it (reload) or re-creates it and
// sends the task again, nobody is alarmed, and what the plugin has to tell the orchestrator (nothing could bring the member back, a turn
// that never ends) wakes it instead of waiting for a tool call an idle daemon never makes. Fakes only: no live daemon.
import { tidyWakeText } from '../../server/aoo/tidyCheck';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { Health } from '../../server/team/health';
import { recordMember } from '../../server/team/roster';
import { TaskService, TaskStore } from '../../server/tasks';
import { NoticeBox } from '../../server/tasks/NoticeBox';
import { WakeState } from '../../server/tasks/WakeState';
import type { WindowManager } from '../../server/team/windows';
import { toTaskStateName } from '../../server/protocol';
import { settingsSchema } from '../../shared/settings';
import { noticePrompt, PROGRESS_RULE } from '../../server/tasks/notices';
import { harness, member, type Harness } from '../helpers/tasks';

let h: Harness;
let health: Health;
let clock: { at: number };
let timers: Array<{ run: () => void; ms: number }>;
let launches: unknown[];
let launchFails = false;
/** The `hungAfterMinutes` setting, in ms; undefined: the default (20 min). */
let hungLimit: number | undefined;
/** Runs while the plugin reads the setting: progress recorded in that window. */
let duringSettingsRead: (() => Promise<void>) | undefined;
/** The agent id the next launch gets (the harness's tool callers are named a-<label>). */
let nextId: string | undefined;
let told: unknown[];
let raised: Promise<void>[];
let notified: Array<{ body: string }>;
let wakeMode: 'idle' | 'notify';

const windows = { close: async () => undefined, open: async () => undefined } as unknown as WindowManager;
const communicator = () => h.paseo.agents.get('a-communicator')!;
const toOrchestrator = () => h.paseo.sends.filter(s => s.agentId === 'a-orchestrator').map(s => s.text);
const toCommunicator = () => h.paseo.sends.filter(s => s.agentId === 'a-communicator').map(s => s.text);
const agent = (label: string) => ({ id: `a-${label}`, metadata: { team: { id: 'Guess', label } } });
/** Read from the store: task_get would mark the orchestrator's update read. */
const notes = () => h.service.drainNotes({ team: h.team(), label: 'orchestrator', agentId: 'a-orchestrator' } as never).join('\n');
const stateOf = async (taskId: string) => toTaskStateName(h.service.store.get('guess', taskId)!.status.state);
const sweep = async () => { health.watch(h.paseo.api, 'guess', 1); await (health as unknown as { sweep(id: string): Promise<void> }).sweep('guess'); };

function setup(options: { alwaysOn?: boolean; hungAfterMs?: number } = {}) {
  clock = { at: Date.now() };
  timers = [];
  launches = [];
  launchFails = false;
  hungLimit = options.hungAfterMs;
  duringSettingsRead = undefined;
  nextId = undefined;
  told = [];
  raised = [];
  notified = [];
  wakeMode = 'idle';
  h = harness(['communicator', 'reviewer'], [member('communicator', { state: 'active' }), member('reviewer', { state: 'active', checks: ['communicator'] })], {
    service: {
      now: () => clock.at,
      notices: new NoticeBox(id => h.store.folder(id)),
      wake: { mode: () => wakeMode, notify: async note => { notified.push(note); }, setTimer: (run, ms) => { timers.push({ run, ms }); return timers.length - 1; }, debounceMs: 20_000, minIdleMs: 30_000, minGapMs: 60_000 },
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
      if (launchFails) throw new Error('no model is available');
      launches.push(input);
      const id = nextId ?? `a-new-${launches.length}`;
      if (!h.paseo.agents.has(id)) h.paseo.addAgent(id);
      recordMember(h.store, team.id, { label: input.member, serverId: 'srv_1', agentId: id, provider: 'opencode', addedAt: 'now' });
      return { agentId: id, label: input.member, provider: 'opencode' };
    },
    noSignOfLifeMs: async () => { await duringSettingsRead?.(); return hungLimit ?? 20 * 60_000; },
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

describe('the communicator dies before, during and after its hand-off (G7 C12)', () => {
  beforeEach(() => setup());
  const promptsWith = (id: string, to = toCommunicator()) => to.filter(text => text.includes(`[task ${id}`));

  test('before: a task sent to a dead communicator is waited out: the communicator is reloaded and gets the task, nobody is alarmed, nobody takes it over', async () => {
    communicator().status = 'closed';
    h.paseo.sendError = new Error('agent is closed');
    // Back from the reload it takes up the task it is sent again.
    communicator().onReload = () => { communicator().status = 'running'; h.paseo.sendError = undefined; };
    const sent = await h.call('orchestrator', 'task_send', { to: 'communicator', message: 'Hourly sweep: Slack #epsilon-platform-team, then re-check the PR ledger.' });
    h.paseo.sendError = undefined;
    await Promise.all(raised);
    const id = sent.json[0].taskId as string;

    expect(h.paseo.calls.reload).toEqual(['a-communicator']);
    expect(promptsWith(id)).toHaveLength(1);
    expect(await stateOf(id)).not.toBe('canceled');
    expect(launches).toEqual([]);
    expect((await wake()).result).toBe('none');
    expect(told).toEqual([]);
  });

  test('during: a communicator that dies in its turn is reloaded on the next sweep and sent the task again, once', async () => {
    const id = (await h.call('orchestrator', 'task_send', { to: 'communicator', message: 'Review the ledger.' })).json[0].taskId as string;
    h.service.turnBefore(agent('communicator'));
    expect(await stateOf(id)).toBe('working');
    const delivered = toCommunicator().length;
    communicator().status = 'error';
    communicator().lastError = 'OpenCode server at http://127.0.0.1:49374 stopped accepting connections';
    clock.at += 61_000;
    await sweep();

    expect(h.paseo.calls.reload).toEqual(['a-communicator']);
    expect(promptsWith(id, toCommunicator().slice(delivered))).toHaveLength(1);
    expect(await stateOf(id)).not.toBe('canceled');
    expect((await wake()).result).toBe('none');
    expect(told).toEqual([]);
  });

  test('during, and its agent cannot be reloaded: a new communicator is created and gets the task', async () => {
    const id = (await h.call('orchestrator', 'task_send', { to: 'communicator', message: 'Review the ledger.' })).json[0].taskId as string;
    h.service.turnBefore(agent('communicator'));
    communicator().status = 'closed';
    communicator().reloadError = new Error('session cannot be loaded');
    clock.at += 61_000;
    await sweep();

    expect(launches).toHaveLength(1);
    expect(promptsWith(id, h.paseo.sends.filter(s => s.agentId === 'a-new-1').map(s => s.text))).toHaveLength(1);
    expect(await stateOf(id)).not.toBe('canceled');
    expect(told).toEqual([]);
    // A routine replacement is quiet, in both wake modes: nobody is woken, no notification, no note asking the orchestrator to tell the user.
    expect((await wake()).result).toBe('none');
    wakeMode = 'notify';
    expect(await h.service.wakeNow('guess')).toBe('none');
    expect(notified).toEqual([]);
    expect(notes()).not.toContain('Tell the user');
  });

  test('during, and the turn is lost without the agent failing (idle with the task still working): it is sent again, not left for hours', async () => {
    const id = (await h.call('orchestrator', 'task_send', { to: 'communicator', message: 'Hourly sweep.' })).json[0].taskId as string;
    h.service.turnBefore(agent('communicator'));
    communicator().status = 'idle';
    const delivered = toCommunicator().length;
    clock.at += 2 * 60_000;
    await sweep();
    expect(promptsWith(id, toCommunicator().slice(delivered))).toEqual([]);
    clock.at += 6 * 60_000;
    await sweep();
    expect(h.paseo.calls.reload).toEqual(['a-communicator']);
    expect(promptsWith(id, toCommunicator().slice(delivered))).toHaveLength(1);
    expect(told).toEqual([]);
  });

  test('after: the result reported before the communicator died reaches the orchestrator, and the next task finds the communicator back', async () => {
    const first = (await h.call('orchestrator', 'task_send', { to: 'communicator', message: 'Sweep one.' })).json[0].taskId as string;
    await h.call('communicator', 'task_update', { taskId: first, state: 'completed', message: 'mono-go#12635 needs review' });
    communicator().status = 'closed';
    const { prompts } = await wake();
    expect(prompts[0]).toContain('mono-go#12635 needs review');
    expect(await stateOf(first)).toBe('completed');

    h.paseo.sendError = new Error('agent is closed');
    communicator().onReload = () => { communicator().status = 'running'; h.paseo.sendError = undefined; };
    const second = (await h.call('orchestrator', 'task_send', { to: 'communicator', message: 'Sweep two.' })).json[0].taskId as string;
    h.paseo.sendError = undefined;
    await Promise.all(raised);
    expect(launches).toEqual([]);
    expect(promptsWith(second)).toHaveLength(1);
    expect(told).toEqual([]);
  });

  test('nothing can bring it back: the task is held, the orchestrator is woken, re-creates the communicator, and the same task is finished by it', async () => {
    const id = (await h.call('orchestrator', 'task_send', { to: 'communicator', message: 'Review the ledger.' })).json[0].taskId as string;
    h.service.turnBefore(agent('communicator'));
    communicator().status = 'closed';
    communicator().reloadError = new Error('session cannot be loaded');
    launchFails = true;
    clock.at += 61_000;
    await sweep();
    expect(await stateOf(id)).toBe('input-required');
    const { result, prompts } = await wake();
    expect(result).toBe('woken');
    const prompt = prompts.join('\n');
    expect(prompt).toContain('no new worker could be started');
    expect(prompt).toContain('launch_member communicator again, then task_reply each');
    expect(notes()).toBe('');

    // The orchestrator does what it was told: launch_member (no task), then task_reply the held task.
    launchFails = false;
    nextId = 'a-communicator';
    communicator().status = 'idle';
    communicator().reloadError = undefined;
    const started = await (health as unknown as { deps: { launch: (...a: unknown[]) => Promise<{ agentId: string }> } }).deps.launch(h.paseo.api, h.team(), { member: 'communicator' });
    expect(h.team().members.some(m => m.label === 'communicator' && m.agentId === started.agentId)).toBe(true);
    await h.call('orchestrator', 'task_reply', { taskId: id, message: 'Carry on.' });
    expect(await stateOf(id)).toBe('working');
    const sentToNew = h.paseo.sends.filter(s => s.agentId === started.agentId).map(s => s.text).join('\n');
    expect(sentToNew).toContain(`[task ${id} from orchestrator] Review the ledger.`);
    expect(sentToNew).toContain('Carry on.');
    await h.call('communicator', 'task_update', { taskId: id, state: 'completed', message: 'ledger checked' });
    expect(await stateOf(id)).toBe('completed');
    clock.at += 61_000;
    expect((await wake()).prompts.join('\n')).toContain('ledger checked');
  });

  test('a correction sent after the brief reaches the replacement, in a held task and in an automatic replay, whatever the member reported in between', async () => {
    const id = (await h.call('orchestrator', 'task_send', { to: 'communicator', message: 'Review PR A.' })).json[0].taskId as string;
    h.service.turnBefore(agent('communicator'));
    await h.call('orchestrator', 'task_reply', { taskId: id, message: 'Correction: review PR B, not A.' });
    await h.call('communicator', 'task_update', { taskId: id, state: 'working', message: 'Progress: 3 of 8 files read.' });
    communicator().status = 'closed';
    communicator().reloadError = new Error('session cannot be loaded');
    launchFails = true;
    clock.at += 61_000;
    await sweep();
    expect(await stateOf(id)).toBe('input-required');
    await wake();

    launchFails = false;
    nextId = 'a-communicator';
    communicator().status = 'idle';
    communicator().reloadError = undefined;
    const delivered = toCommunicator().length;
    await (health as unknown as { deps: { launch: (...a: unknown[]) => Promise<unknown> } }).deps.launch(h.paseo.api, h.team(), { member: 'communicator' });
    await h.call('orchestrator', 'task_reply', { taskId: id, message: 'Carry on.' });
    const held = toCommunicator().slice(delivered).join('\n');
    expect(held).toContain('Review PR A.');
    expect(held).toContain('Correction: review PR B, not A.');
    expect(held).toContain('Carry on.');
    expect(held.indexOf('Correction: review PR B')).toBeLessThan(held.indexOf('Carry on.'));
    expect(held).not.toContain('Progress: 3 of 8 files read.');
    expect(held).toContain(`task_get ${id}`);

    // The same task replayed by the plugin to a reloaded agent.
    communicator().status = 'closed';
    communicator().onReload = () => { communicator().status = 'running'; };
    clock.at += 61_000;
    const before = toCommunicator().length;
    await sweep();
    const replayed = toCommunicator().slice(before).join('\n');
    expect(replayed).toContain('Correction: review PR B, not A.');
    expect(replayed).toContain('Carry on.');
  });

  test('a team that is not always-on recovers the same way', async () => {
    h.cleanup();
    setup({ alwaysOn: false });
    const id = (await h.call('orchestrator', 'task_send', { to: 'communicator', message: 'Mine.' })).json[0].taskId as string;
    h.service.turnBefore(agent('communicator'));
    const delivered = toCommunicator().length;
    communicator().status = 'error';
    clock.at += 61_000;
    await sweep();
    expect(await stateOf(id)).not.toBe('canceled');
    expect(promptsWith(id, toCommunicator().slice(delivered))).toHaveLength(1);
  });
});

describe('what the plugin has to tell an always-on orchestrator wakes it (G7 C12)', () => {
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

  test('the weekly tidy check\'s notice wakes an idle always-on orchestrator through the same path, with no other pending work, and an [agent-teams] one would not', async () => {
    await h.service.notifyOrchestrator(h.paseo.api, h.team(), tidyWakeText(['reports/ holds 101 files, 40.0 KB (over 100 files or 1953.1 KB)', '5 reports of no active goal']));
    const { result, prompts } = await wake();
    expect(result).toBe('woken');
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toMatch(/^\[team tidy\] Weekly tidy check.*ateam project tidy/s);
    await h.service.notifyOrchestrator(h.paseo.api, h.team(), '[agent-teams] Weekly tidy check: nothing');
    expect((await wake()).result).toBe('none');
  });

  test('where the user chose to be notified rather than prompted, the weekly tidy check notifies nobody, and another team notice still does', async () => {
    wakeMode = 'notify';
    await h.service.notifyOrchestrator(h.paseo.api, h.team(), tidyWakeText(['reports/ holds 101 files']));
    expect(await h.service.wakeNow('guess')).toBe('none');
    expect(notified).toEqual([]);
    await h.service.notifyOrchestrator(h.paseo.api, h.team(), '[team] communicator may be hung.');
    expect(await h.service.wakeNow('guess')).toBe('woken');
    expect(notified).toHaveLength(1);
    expect(notified[0]!.body).toContain('communicator may be hung');
    expect(notified[0]!.body).not.toContain('tidy');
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

  test('a communicator with no sign of life for 20 minutes with the orchestrator\'s task open is reloaded and sent the task again with its brief, quietly, once', async () => {
    const id = (await h.call('orchestrator', 'task_send', { to: 'communicator', message: 'Hourly sweep.' })).json[0].taskId as string;
    await h.call('orchestrator', 'task_reply', { taskId: id, message: 'Also check mono-go#1.' });
    h.service.turnBefore(agent('communicator'));
    communicator().status = 'running';
    await h.call('communicator', 'task_update', { taskId: id, state: 'working', message: 'On it.' });
    // Back from the reload it takes up the task it is sent again.
    communicator().onReload = () => { communicator().status = 'running'; };
    clock.at += 19 * 60_000;
    await sweep();
    expect(h.paseo.calls.reload).toEqual([]);
    clock.at += 2 * 60_000;
    const delivered = toCommunicator().length;
    await sweep();
    await sweep();
    expect(h.paseo.calls.reload).toEqual(['a-communicator']);
    const again = toCommunicator().slice(delivered).join('\n');
    expect(again).toContain(`[task ${id} from orchestrator] Hourly sweep.`);
    expect(again).toContain('Also check mono-go#1.');
    expect(await stateOf(id)).not.toBe('canceled');
    expect(launches).toEqual([]);
    expect((await wake()).result).toBe('none');
    expect(told).toEqual([]);
    expect(notified).toEqual([]);
  });

  test('a turn that reports every 10 minutes for two hours is never healed, and one silent for 20 minutes then is', async () => {
    const id = (await h.call('orchestrator', 'task_send', { to: 'communicator', message: 'Hourly sweep.' })).json[0].taskId as string;
    h.service.turnBefore(agent('communicator'));
    communicator().status = 'running';
    communicator().onReload = () => { communicator().status = 'running'; };
    for (let minute = 10; minute <= 120; minute += 10) {
      clock.at += 10 * 60_000;
      await h.call('communicator', 'task_update', { taskId: id, state: 'working', message: `Progress at ${minute} min.` });
      await sweep();
    }
    expect(h.paseo.calls.reload).toEqual([]);
    expect(await stateOf(id)).toBe('working');
    // Any plugin tool counts as a sign of life, not only task_update.
    clock.at += 15 * 60_000;
    await h.call('communicator', 'task_list', {});
    clock.at += 15 * 60_000;
    await sweep();
    expect(h.paseo.calls.reload).toEqual([]);
    // Silent for 20 minutes after its last call: stuck.
    clock.at += 6 * 60_000;
    await sweep();
    expect(h.paseo.calls.reload).toEqual(['a-communicator']);
    expect(told).toEqual([]);
  });

  test('a progress update just before the limit restarts the clock', async () => {
    const id = (await h.call('orchestrator', 'task_send', { to: 'communicator', message: 'Hourly sweep.' })).json[0].taskId as string;
    h.service.turnBefore(agent('communicator'));
    communicator().status = 'running';
    clock.at += 19 * 60_000;
    await h.call('communicator', 'task_update', { taskId: id, state: 'working', message: 'Progress: 5 of 9 channels read.' });
    clock.at += 15 * 60_000;
    await sweep();
    expect(h.paseo.calls.reload).toEqual([]);
  });

  test('progress recorded while the plugin reads the setting still counts', async () => {
    const id = (await h.call('orchestrator', 'task_send', { to: 'communicator', message: 'Hourly sweep.' })).json[0].taskId as string;
    h.service.turnBefore(agent('communicator'));
    communicator().status = 'running';
    await h.call('communicator', 'task_update', { taskId: id, state: 'working', message: 'On it.' });
    clock.at += 25 * 60_000;
    duringSettingsRead = async () => { await h.call('communicator', 'task_update', { taskId: id, state: 'working', message: 'Progress: 7 of 9 channels read.' }); };
    await sweep();
    expect(h.paseo.calls.reload).toEqual([]);
    expect(await stateOf(id)).toBe('working');
    duringSettingsRead = undefined;
    clock.at += 21 * 60_000;
    await sweep();
    expect(h.paseo.calls.reload).toEqual(['a-communicator']);
  });

  test('every task the orchestrator gives an always-on member carries the 10-minute progress rule: at first, when sent again, when freed from a hold; not in a team that is not always-on, not from a peer', async () => {
    const first = (await h.call('orchestrator', 'task_send', { to: 'reviewer', message: 'Review PR 7.' })).json[0].taskId as string;
    expect(h.paseo.sends.filter(s => s.agentId === 'a-reviewer').map(s => s.text).join('\n')).toContain(`[task ${first} from orchestrator] Review PR 7.\n${PROGRESS_RULE}`);
    await h.call('orchestrator', 'task_reply', { taskId: first, message: 'Also PR 8.' });
    const reply = h.paseo.sends.filter(s => s.agentId === 'a-reviewer').map(s => s.text).pop()!;
    expect(reply).toContain('Also PR 8.');
    expect(reply).not.toContain(PROGRESS_RULE);
    // Sent again after a reload: the whole brief with the rule.
    const open = h.service.store.get('guess', first)!;
    expect(noticePrompt('reviewer', [open], { whole: true, report: true })).toContain(PROGRESS_RULE);
    expect(noticePrompt('reviewer', [open], { whole: true })).not.toContain(PROGRESS_RULE);
    // A task from a peer is not on the orchestrator's schedule.
    const peer = (await h.call('reviewer', 'task_send', { to: 'communicator', message: 'Hold on PR 7.' })).json[0].taskId as string;
    expect(toCommunicator().join('\n')).toContain(`[task ${peer} from reviewer] Hold on PR 7.`);
    expect(toCommunicator().join('\n')).not.toContain(PROGRESS_RULE);

    h.cleanup();
    setup({ alwaysOn: false });
    await h.call('orchestrator', 'task_send', { to: 'communicator', message: 'Hourly sweep.' });
    expect(toCommunicator().join('\n')).not.toContain(PROGRESS_RULE);
  });

  test('a task sent before the progress rule existed is not watched; once it is sent again with the rule and acknowledged it is', async () => {
    const id = h.service.store.create('guess', { from: 'orchestrator', to: 'reviewer', fromRef: { label: 'orchestrator', agentId: 'a-orchestrator' } as never, message: 'Review PR 7 (sent before the upgrade).' }).id;
    h.service.turnBefore(agent('reviewer'));
    h.paseo.agents.get('a-reviewer')!.status = 'running';
    h.paseo.agents.get('a-reviewer')!.onReload = () => { h.paseo.agents.get('a-reviewer')!.status = 'running'; };
    await h.call('reviewer', 'task_update', { taskId: id, state: 'working', message: 'On it.' });
    clock.at += 25 * 60_000;
    await sweep();
    expect(h.paseo.calls.reload).toEqual([]);
    await h.service.welcomeBack(h.paseo.api, h.team(), 'reviewer', 'Back.');
    await h.call('reviewer', 'task_update', { taskId: id, state: 'working', message: 'On it again.' });
    clock.at += 19 * 60_000;
    await sweep();
    expect(h.paseo.calls.reload).toEqual([]);
    clock.at += 2 * 60_000;
    await sweep();
    expect(h.paseo.calls.reload).toEqual(['a-reviewer']);
  });

  test('a task queued behind a long turn is never healed before the member acknowledges it; the clock starts at the acknowledgement', async () => {
    h.service.turnBefore(agent('communicator'));
    communicator().status = 'running';
    communicator().onReload = () => { communicator().status = 'running'; };
    clock.at += 30 * 60_000;
    const id = (await h.call('orchestrator', 'task_send', { to: 'communicator', message: 'Hourly sweep.' })).json[0].taskId as string;
    // Its running turn goes on for two hours without the task reaching it.
    clock.at += 2 * 3_600_000;
    await sweep();
    expect(h.paseo.calls.reload).toEqual([]);
    expect(await stateOf(id)).toBe('submitted');
    // The turn ends, the task is picked up and acknowledged: now it is watched, from that moment.
    await h.call('communicator', 'task_update', { taskId: id, state: 'working', message: 'On it.' });
    clock.at += 19 * 60_000;
    await sweep();
    expect(h.paseo.calls.reload).toEqual([]);
    clock.at += 2 * 60_000;
    await sweep();
    expect(h.paseo.calls.reload).toEqual(['a-communicator']);
  });

  test('the limit is the hungAfterMinutes setting', async () => {
    h.cleanup();
    setup({ hungAfterMs: 45 * 60_000 });
    const id = (await h.call('orchestrator', 'task_send', { to: 'communicator', message: 'Hourly sweep.' })).json[0].taskId as string;
    h.service.turnBefore(agent('communicator'));
    communicator().status = 'running';
    await h.call('communicator', 'task_update', { taskId: id, state: 'working', message: 'On it.' });
    communicator().onReload = () => { communicator().status = 'running'; };
    clock.at += 40 * 60_000;
    await sweep();
    expect(h.paseo.calls.reload).toEqual([]);
    clock.at += 6 * 60_000;
    await sweep();
    expect(h.paseo.calls.reload).toEqual(['a-communicator']);
    expect(settingsSchema.parse({}).hungAfterMinutes).toBe(20);
    expect(settingsSchema.safeParse({ hungAfterMinutes: 1 }).success).toBe(false);
    expect(settingsSchema.safeParse({ hungAfterMinutes: 19 }).success).toBe(false);
  });

  test('a communicator that stays silent and cannot be reloaded keeps its task: held, the orchestrator is woken, and its launch and task_reply carry the brief', async () => {
    const id = (await h.call('orchestrator', 'task_send', { to: 'communicator', message: 'Hourly sweep.' })).json[0].taskId as string;
    h.service.turnBefore(agent('communicator'));
    communicator().status = 'running';
    await h.call('communicator', 'task_update', { taskId: id, state: 'working', message: 'On it.' });
    communicator().reloadError = new Error('session cannot be loaded');
    launchFails = true;
    clock.at += 25 * 60_000;
    await sweep();
    expect(await stateOf(id)).toBe('input-required');
    const { result, prompts } = await wake();
    expect(result).toBe('woken');
    expect(prompts.join('\n')).toContain('launch_member communicator again, then task_reply each');

    launchFails = false;
    nextId = 'a-communicator';
    communicator().status = 'idle';
    communicator().reloadError = undefined;
    await (health as unknown as { deps: { launch: (...a: unknown[]) => Promise<unknown> } }).deps.launch(h.paseo.api, h.team(), { member: 'communicator' });
    await h.call('orchestrator', 'task_reply', { taskId: id, message: 'Carry on.' });
    expect(await stateOf(id)).toBe('working');
    expect(toCommunicator().join('\n')).toContain(`[task ${id} from orchestrator] Hourly sweep.`);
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
