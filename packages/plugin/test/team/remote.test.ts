// Members on a connected host (design 6.5): launch, completion from the host's timeline, retire, resume and the end of the team,
// and what is refused. Both daemons are fakes; the second one is reached through `hosts.client`.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { messageText } from '../../server/protocol';
import { type Deliver, queueDelivery } from '../../server/tasks';
import { launchMember, launchMemberTool } from '../../server/team/launch';
import { PermissionPolicy } from '../../server/team/permissions';
import { RemoteHosts, RemoteWatcher } from '../../server/team/remote';
import { Retirer } from '../../server/team/retire';
import { resumeMemberTool } from '../../server/team/retireTools';
import { fakePaseo, hookAgent, type FakePaseo } from '../helpers/fakes';
import { harness, member, type Harness } from '../helpers/tasks';

let h: Harness;
let b: FakePaseo;
let retirer: Retirer;
let watcher: RemoteWatcher;
let hosts: RemoteHosts;
let logs: string[];
let turnEvents: string[];

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
/** The watcher handles events in a chain of promises: let it run. */
const settle = () => sleep(40);

interface Options {
  retire?: 'auto' | 'keep';
  members?: Array<ReturnType<typeof member>>;
  hostStatus?: string;
}

function setup(options: Options = {}): void {
  logs = [];
  const members = options.members ?? [
    member('r-open', { role: 'codes on B', host: 'b', cwd: '/b/dir', state: 'planned', provider: 'opencode' }),
    member('r-codex', { role: 'reviews on B', host: 'b', cwd: '/b/dir', state: 'planned', provider: 'codex' }),
    member('local', { role: 'codes here', state: 'planned' }),
  ];
  hosts = new RemoteHosts();
  turnEvents = [];
  const deliver: Deliver = async (paseo, target, text, source) => queueDelivery(await hosts.apiFor(paseo, target.serverId), target, text, source);
  h = harness([], members, { service: { deliver, onCompleted: ({ team, label, message }) => retirer.noteCompleted(team, label, message) } });
  b = fakePaseo('srv_b');
  h.paseo.peers.set('srv_b', { label: 'b', status: options.hostStatus ?? 'online', fake: b });
  h.paseo.workspaces.set('wks_1', { id: 'wks_1', name: 'Guess', directory: '/repo', metadata: {} });
  h.store.update('guess', team => { team.charter!.retire = options.retire ?? 'auto'; });
  const permissions = new PermissionPolicy({ store: h.store, log: m => logs.push(m) });
  watcher = new RemoteWatcher({ store: h.store, tasks: h.service, hosts, permissions, turns: { began: agent => turnEvents.push(`began ${agent.id}`), ended: agent => turnEvents.push(`ended ${agent.id}`) }, onTurnEnd: (paseo, agent) => retirer.onTurnEnd(paseo, agent), log: m => logs.push(m) });
  const remote = { hosts, watch: (...args: Parameters<RemoteWatcher['watch']>) => watcher.watch(...args), stop: (agentId: string) => watcher.stop(agentId) };
  retirer = new Retirer({ store: h.store, tasks: h.service, windows: { close: async () => { throw new Error('a remote member has no pane'); }, open: async () => { throw new Error('a remote member has no pane'); } } as never, remote, now: () => new Date('2026-12-14T10:00:00Z') });
  launchDeps = { store: h.store, tasks: h.service, remote, templatesDir: async () => '/templates', recordedWithinMs: 20, sleep: async () => {} };
}

let launchDeps: Parameters<typeof launchMember>[1];
afterEach(() => h?.cleanup());

const launch = (input: Record<string, unknown>) => launchMember(h.paseo.api, launchDeps, h.store.get('guess')!, input as never);
const launchTool = (input: Record<string, unknown>) => {
  const tool = launchMemberTool(launchDeps);
  const agent = hookAgent({ id: 'a-orchestrator', metadata: { team: { id: 'Guess', label: 'orchestrator' } } });
  return tool.execute(tool.input.parse(input), { agent, paseo: h.paseo.api, signal: new AbortController().signal });
};
const rosterOf = (label: string) => h.store.get('guess')!.members.find(m => m.label === label);
const charterOf = (label: string) => h.store.get('guess')!.charter!.members.find(m => m.label === label)!;
const tasksTo = (label: string) => h.service.store.list('guess', { to: label });
const toOrchestrator = () => h.paseo.sends.filter(s => s.agentId === 'a-orchestrator').map(s => s.text).join('\n---\n');
const history = () => readFileSync(join(h.store.folder('guess'), 'HISTORY.md'), 'utf8');

/** What host B streams for one turn: a start, some assistant text in pieces around a tool call, and the end. */
async function turn(agentId: string, texts: string[], end: Record<string, unknown> = { type: 'turn_completed' }): Promise<void> {
  b.emit(agentId, { type: 'turn_started', turnId: 't1' });
  b.emit(agentId, { type: 'timeline', item: { type: 'assistant_message', text: 'I will look at it. ' } });
  b.emit(agentId, { type: 'timeline', item: { type: 'tool_call', name: 'read' } });
  for (const text of texts) b.emit(agentId, { type: 'timeline', item: { type: 'assistant_message', text } });
  b.emit(agentId, end);
  await settle();
}

const sendTask = async (to: string, message = 'do it'): Promise<string> => {
  const [{ taskId }] = (await h.call('orchestrator', 'task_send', { to, message })).json;
  await sleep(5);
  return taskId;
};

describe('launching a member on a connected host', () => {
  test('the agent is made on host B with its team provider, in the given directory, without a prompt; A makes nothing', async () => {
    setup();
    const out = await launch({ member: 'r-open' });
    expect(out).toMatchObject({ label: 'r-open', serverId: 'srv_b', host: 'b', cwd: '/b/dir' });
    expect(b.created).toHaveLength(1);
    expect(b.created[0]).toMatchObject({ cwd: '/b/dir', title: 'r-open: codes on B', config: { provider: 'opencode-team/anthropic/claude-sonnet-5-5' } });
    expect(b.created[0].prompt).toBeUndefined();
    expect(Object.keys(b.created[0].metadata)).toEqual(['agent-teams-remote']);
    expect(h.paseo.created).toEqual([]);
    expect(h.paseo.calls.agentCreate).toEqual([]);
    expect(Object.keys(b.config.providers)).toEqual(expect.arrayContaining(['opencode-team']));
  });

  test('it is on the roster and the charter with the host\'s server id, no pane, and followed', async () => {
    setup();
    const out = await launch({ member: 'r-open' });
    expect(rosterOf('r-open')).toMatchObject({ serverId: 'srv_b', agentId: out.agentId, host: 'b', cwd: '/b/dir', provider: 'opencode' });
    expect(rosterOf('r-open')?.paneSessionId).toBeUndefined();
    expect(charterOf('r-open')).toMatchObject({ state: 'active', serverId: 'srv_b', agentId: out.agentId });
    expect(b.subscriptions.get(out.agentId)).toBe(1);
    expect(readFileSync(h.store.teamFilePath('guess'), 'utf8')).toContain('r-open: runs on the host b in /b/dir');
  });

  test('the charter reaches it as its first prompt: the rules inline, no team file, no task tools, and the brief', async () => {
    setup();
    const out = await launch({ member: 'r-open', brief: 'Look at the parser.' });
    const [sent] = b.sends.filter(s => s.agentId === out.agentId);
    expect(sent.options).toMatchObject({ activeTurnBehavior: 'queue' });
    expect(sent.text).toContain('You are r-open on the team "Guess"');
    expect(sent.text).toContain('You run on b');
    expect(sent.text).toContain('final message');
    expect(sent.text).not.toContain('task_update');
    expect(sent.text).not.toContain('You may message directly');
    expect(sent.text).not.toContain(h.store.teamFilePath('guess'));
    expect(sent.text).toContain('Look at the parser.');
    expect(sent.text).toContain('Reply with one line when you are ready');
  });

  test('the tool takes host and cwd too: a member the charter keeps here can be sent to B', async () => {
    setup();
    const result = await launchTool({ member: 'local', host: 'srv_b', cwd: '/b/other' });
    expect(result.isError).toBeUndefined();
    expect(JSON.parse(result.text!)).toMatchObject({ label: 'local', serverId: 'srv_b', cwd: '/b/other' });
    expect(b.created[0].cwd).toBe('/b/other');
  });

  test('G9 C6: a member launched before (a replacement of it failed) is retried on the model its old agent ran on, on the host too; the record is cleared once it starts', async () => {
    setup();
    h.store.update('guess', team => { charterOf('r-open'); team.charter!.members.find(m => m.label === 'r-open')!.kept = { provider: 'opencode/openai/old-model' }; });
    await launch({ member: 'r-open' });
    expect(b.created[0].config.provider).toBe('opencode-team/openai/old-model');
    expect(rosterOf('r-open')).toMatchObject({ launchedAs: 'opencode/openai/old-model' });
    expect(charterOf('r-open').kept).toBeUndefined();
  });

  test('a member launched on a host records the provider string it started on', async () => {
    setup();
    await launch({ member: 'r-open' });
    expect(rosterOf('r-open')).toMatchObject({ launchedAs: 'opencode/anthropic/claude-sonnet-5-5' });
  });

  test('a member with no host is launched here, as before', async () => {
    setup();
    const out = await launch({ member: 'local' });
    expect(out.serverId).toBeUndefined();
    expect(h.paseo.calls.agentCreate).toHaveLength(1);
    expect(b.created).toEqual([]);
  });
});

describe('what is refused when a member runs on another host', () => {
  const refuses = async (input: Record<string, unknown>, message: RegExp) => {
    const result = await launchTool(input);
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(message);
    // Nothing was made on either daemon, and nothing was recorded.
    expect(b.created).toEqual([]);
    expect(h.paseo.calls.agentCreate).toEqual([]);
    expect(rosterOf(String(input.member))).toBeUndefined();
  };

  test('a host that is not connected: the error lists the connected ones', async () => {
    setup();
    await refuses({ member: 'r-open', host: 'nowhere' }, /No connected host "nowhere"\. Connected: b \(srv_b\)/);
  });

  test('a host that is not online', async () => {
    setup({ hostStatus: 'offline' });
    await refuses({ member: 'r-open' }, /Host b is offline, not online/);
  });

  test('a worktree: it is made and checked on this machine only, so the member is not launched', async () => {
    setup();
    await refuses({ member: 'r-open', worktree: true }, /worktree.*only makes and checks on this machine.*worktree: false/);
    setup({ members: [member('r-open', { host: 'b', cwd: '/b/dir', worktree: true, state: 'planned' })] });
    await refuses({ member: 'r-open' }, /own git worktree/);
  });

  test('no directory on the host', async () => {
    setup({ members: [member('r-open', { host: 'b', state: 'planned' })] });
    await refuses({ member: 'r-open' }, /needs cwd: the directory on b/);
  });

  test('the host\'s own daemon is not a remote host', async () => {
    setup();
    h.paseo.peers.set('srv_1', { label: 'self', status: 'online', fake: h.paseo });
    await refuses({ member: 'r-open', host: 'self' }, /this machine's own daemon/);
  });

  test('a team provider that cannot be set up on the host: the member is not started', async () => {
    setup();
    b.config.patchError = new Error('config is read-only');
    await refuses({ member: 'r-open' }, /could not set up its team providers on b: config is read-only/);
  });

  test('a provider that has no team provider', async () => {
    setup({ members: [member('r-odd', { host: 'b', cwd: '/b/dir', state: 'planned', provider: 'gemini' as never })] });
    const result = await launchTool({ member: 'r-odd' });
    expect(result.isError).toBe(true);
    expect(b.created).toEqual([]);
  });

  test('a host that cannot create the agent', async () => {
    setup();
    b.createError = new Error('no such directory');
    const result = await launchTool({ member: 'r-open' });
    expect(result.text).toMatch(/could not be started on b: no such directory/);
    expect(rosterOf('r-open')).toBeUndefined();
  });

  test('a subscription that cannot be made: the agent is archived again and nothing is recorded', async () => {
    setup();
    b.subscribeError = new Error('socket closed');
    const result = await launchTool({ member: 'r-open' });
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/could not follow r-open on b: socket closed/);
    expect(b.calls.archive).toEqual([b.created.length ? 'srv_b-agent-1' : '']);
    expect(rosterOf('r-open')).toBeUndefined();
    expect(b.sends).toEqual([]);
  });

  test('a brief that cannot be sent: archived, forgotten, and the error says so', async () => {
    setup();
    b.sendError = new Error('agent is gone');
    const result = await launchTool({ member: 'r-open' });
    expect(result.text).toMatch(/could not be sent its brief: agent is gone/);
    expect(rosterOf('r-open')).toBeUndefined();
    expect(b.calls.archive).toHaveLength(1);
    expect(watcher.isWatching('srv_b-agent-1')).toBe(false);
  });
});

describe('a task for a member on another host', () => {
  test('the prompt goes to host B as the notice alone, without a source agent and without task_update (the final-message rule is in its launch brief)', async () => {
    setup({ retire: 'keep' });
    const { agentId } = await launch({ member: 'r-open' });
    const taskId = await sendTask('r-open', 'Count the files.');
    const sent = b.sends.filter(s => s.agentId === agentId).at(-1)!;
    expect(sent.text).toBe(`[task ${taskId} from orchestrator] Count the files.`);
    expect(sent.options).toEqual({ activeTurnBehavior: 'queue' });
    expect(h.paseo.sends.filter(s => s.agentId === agentId)).toEqual([]);
  });

  test('the end of its turn completes the task with its final message; the orchestrator is told', async () => {
    setup({ retire: 'keep' });
    const { agentId } = await launch({ member: 'r-open' });
    const taskId = await sendTask('r-open');
    await turn(agentId, ['There are ', '12 files.']);
    const [task] = tasksTo('r-open');
    expect(task).toMatchObject({ id: taskId, status: { state: 'TASK_STATE_COMPLETED' } });
    expect(messageText(task.status.message)).toBe('There are 12 files.');
    expect(toOrchestrator()).toContain('12 files.');
    expect(logs.filter(l => l.includes('could not'))).toEqual([]);
  });

  test('the first turn (the brief) completes nothing, and is not taken for the user steering the member', async () => {
    setup({ retire: 'keep' });
    const { agentId } = await launch({ member: 'r-open' });
    await turn(agentId, ['ready']);
    expect(tasksTo('r-open')).toEqual([]);
    const taskId = await sendTask('r-open');
    await turn(agentId, ['done']);
    expect(tasksTo('r-open').find(t => t.id === taskId)?.status.state).toBe('TASK_STATE_COMPLETED');
    expect(toOrchestrator()).not.toContain('steering');
  });

  test('a failed turn fails the task with the error; a canceled one leaves it open', async () => {
    setup({ retire: 'keep' });
    const { agentId } = await launch({ member: 'r-open' });
    await sendTask('r-open', 'first');
    await turn(agentId, ['half'], { type: 'turn_failed', error: 'the model overloaded' });
    expect(tasksTo('r-open')[0]).toMatchObject({ status: { state: 'TASK_STATE_FAILED' } });
    expect(messageText(tasksTo('r-open')[0].status.message)).toContain('the model overloaded');
    const second = await sendTask('r-open', 'second');
    await turn(agentId, ['stopped'], { type: 'turn_canceled' });
    expect(tasksTo('r-open').find(t => t.id === second)?.status.state).toBe('TASK_STATE_WORKING');
  });

  test('a turn on the host is reported as begun when it starts (also one that starts with no task or is joined midway) and as ended when it ends, once each', async () => {
    setup({ retire: 'keep' });
    const { agentId } = await launch({ member: 'r-open' });
    b.emit(agentId, { type: 'turn_started' });
    b.emit(agentId, { type: 'timeline', item: { type: 'assistant_message', text: 'a' } });
    await settle();
    expect(turnEvents).toEqual([`began ${agentId}`]);
    b.emit(agentId, { type: 'turn_completed' });
    await settle();
    expect(turnEvents).toEqual([`began ${agentId}`, `ended ${agentId}`]);
    b.emit(agentId, { type: 'timeline', item: { type: 'assistant_message', text: 'a turn we joined after its start' } });
    await settle();
    expect(turnEvents).toEqual([`began ${agentId}`, `ended ${agentId}`, `began ${agentId}`]);
  });

  test('a task that arrives during a turn waits for the next one', async () => {
    setup({ retire: 'keep' });
    const { agentId } = await launch({ member: 'r-open' });
    const first = await sendTask('r-open', 'first');
    b.emit(agentId, { type: 'turn_started' });
    await settle();
    await sleep(5);
    const second = await sendTask('r-open', 'second');
    b.emit(agentId, { type: 'timeline', item: { type: 'assistant_message', text: 'answer to first' } });
    b.emit(agentId, { type: 'turn_completed' });
    await settle();
    const state = (id: string) => tasksTo('r-open').find(t => t.id === id)!.status.state;
    expect(state(first)).toBe('TASK_STATE_COMPLETED');
    expect(state(second)).toBe('TASK_STATE_SUBMITTED');
    await turn(agentId, ['answer to second']);
    expect(state(second)).toBe('TASK_STATE_COMPLETED');
    expect(messageText(tasksTo('r-open').find(t => t.id === second)!.status.message)).toBe('answer to second');
  });

  test('a turn whose messages were missed reads the last message from the timeline; a long one is clipped', async () => {
    setup({ retire: 'keep' });
    const { agentId } = await launch({ member: 'r-open' });
    b.agents.get(agentId)!.timeline = [{ type: 'user_message', text: 'x' }, { type: 'assistant_message', text: 'from the ' }, { type: 'assistant_message', text: 'timeline' }];
    const taskId = await sendTask('r-open');
    b.emit(agentId, { type: 'turn_completed' });
    await settle();
    expect(messageText(tasksTo('r-open').find(t => t.id === taskId)!.status.message)).toBe('from the timeline');
    const second = await sendTask('r-open', 'again');
    await turn(agentId, ['y'.repeat(9000)]);
    const message = messageText(tasksTo('r-open').find(t => t.id === second)!.status.message);
    expect(message.length).toBeLessThan(6100);
    expect(message).toContain('[cut:');
  });

  test('a member that is not retiring is not reminded of open tasks at the end of a turn', async () => {
    setup({ retire: 'keep' });
    const { agentId } = await launch({ member: 'r-open' });
    await sendTask('r-open', 'one');
    b.emit(agentId, { type: 'turn_started' });
    b.emit(agentId, { type: 'turn_canceled' });
    await settle();
    expect(b.sends.filter(s => s.agentId === agentId && /reminder|still open/i.test(s.text))).toEqual([]);
  });
});

describe('approvals for a member whose hooks run on the host', () => {
  const request = (command: string, id = 'req_1') => ({ id, provider: 'opencode', name: 'bash', kind: 'tool', input: { command } });

  test('the policy answers a request the host streams: allow and deny go to host B', async () => {
    setup({ members: [member('r-claude', { host: 'b', cwd: '/b/dir', state: 'planned', provider: 'opencode' })] });
    h.store.update('guess', team => { team.charter!.approval = 'approve-all'; });
    const { agentId } = await launch({ member: 'r-claude' });
    b.emit(agentId, { type: 'permission_requested', request: request('npm test') });
    await settle();
    expect(b.permissionResponses).toEqual([{ agentId, requestId: 'req_1', response: { behavior: 'allow' } }]);
    b.emit(agentId, { type: 'permission_requested', request: request('gh pr comment 1 --body hi', 'req_2') });
    await settle();
    expect(b.permissionResponses[1]).toMatchObject({ requestId: 'req_2', response: { behavior: 'deny' } });
    expect(h.paseo.permissionResponses).toEqual([]);
  });

  test('a request left to the user is not answered; the orchestrator is told to ask the user through team_permission, which reaches that host', async () => {
    setup({ members: [member('r-claude', { host: 'b', cwd: '/b/dir', state: 'planned', provider: 'opencode' })] });
    h.store.update('guess', team => { team.charter!.approval = 'everywhere'; });
    const { agentId } = await launch({ member: 'r-claude' });
    b.emit(agentId, { type: 'permission_requested', request: request('npm test') });
    await settle();
    expect(b.permissionResponses).toEqual([]);
    expect(toOrchestrator()).toContain('[permission] r-claude is waiting');
    expect(toOrchestrator()).toContain('the user does not have to open r-claude\'s pane or Paseo on b');
    expect(toOrchestrator()).toContain('team_permission');
  });
});

describe('G10 C8: an allow the user gives on the member\'s own host is kept', () => {
  const request = (command: string, id: string) => ({ id, provider: 'opencode', name: 'bash', kind: 'tool', input: { command } });

  test('a resolved event of host B with an allow once saves the command for the member; a deny saves nothing', async () => {
    setup({ members: [member('r-claude', { host: 'b', cwd: '/b/dir', state: 'planned', provider: 'opencode' })] });
    h.store.update('guess', team => { team.charter!.approval = 'everywhere'; });
    const { agentId } = await launch({ member: 'r-claude' });
    b.emit(agentId, { type: 'permission_requested', request: request('npm test', 'q1') });
    b.emit(agentId, { type: 'permission_requested', request: request('make clean', 'q2') });
    await settle();
    b.emit(agentId, { type: 'permission_resolved', requestId: 'q1', resolution: { behavior: 'allow', selectedActionId: 'once' } });
    b.emit(agentId, { type: 'permission_resolved', requestId: 'q2', resolution: { behavior: 'deny', message: 'no' } });
    await settle();
    expect((h.store.get('guess')!.actionGrants ?? []).map(g => `${g.label}:${g.key}`)).toEqual(['r-claude:npm test']);
  });
});

describe('retire, resume and the end of the team for a member on another host', () => {
  test('a finished member retires on its own: archived on host B, no pane involved, the way back recorded', async () => {
    setup();
    const { agentId } = await launch({ member: 'r-open' });
    await sendTask('r-open');
    await turn(agentId, ['done: 3 files']);
    expect(b.calls.archive).toEqual([agentId]);
    expect(h.paseo.calls.archive).toEqual([]);
    expect(rosterOf('r-open')).toBeUndefined();
    expect(charterOf('r-open')).toMatchObject({ state: 'retired', resume: { serverId: 'srv_b', agentId, summary: 'done: 3 files' } });
    expect(watcher.isWatching(agentId)).toBe(false);
    expect(b.subscriptions.get(agentId)).toBe(0);
    expect(toOrchestrator()).not.toContain('finished');
    expect(history()).toContain('r-open');
  });

  test('retire_member by the orchestrator does the same', async () => {
    setup({ retire: 'keep' });
    const { agentId } = await launch({ member: 'r-open' });
    const outcome = await retirer.retire(h.paseo.api, 'guess', 'r-open', { cause: 'asked' as never });
    expect(outcome.retired).toBe(true);
    expect(b.calls.archive).toEqual([agentId]);
  });

  test('a host that cannot archive it: the member stays active and the reason names the host', async () => {
    setup({ retire: 'keep' });
    await launch({ member: 'r-open' });
    b.archiveError = new Error('host is busy');
    const outcome = await retirer.retire(h.paseo.api, 'guess', 'r-open', { cause: 'asked' as never });
    expect(outcome).toMatchObject({ retired: false });
    expect(outcome.reason).toContain('could not be archived on b (host is busy)');
    expect(rosterOf('r-open')).toBeDefined();
    expect(charterOf('r-open').state).toBe('active');
  });

  test('resume brings the same agent back on host B: unarchived by the message, followed again, its tasks done again', async () => {
    setup();
    const { agentId } = await launch({ member: 'r-open' });
    await sendTask('r-open');
    await turn(agentId, ['first result']);
    expect(charterOf('r-open').state).toBe('retired');

    const outcome = await retirer.resume(h.paseo.api, 'guess', 'r-open', 'more work');
    expect(outcome).toMatchObject({ label: 'r-open', agentId });
    expect(b.calls.unarchive).toEqual([agentId]);
    expect(rosterOf('r-open')).toMatchObject({ serverId: 'srv_b', agentId, host: 'b' });
    expect(rosterOf('r-open')?.paneSessionId).toBeUndefined();
    const welcome = b.sends.filter(s => s.agentId === agentId).at(-1)!;
    expect(welcome.text).toContain('You are back on the team "Guess"');
    expect(welcome.text).toContain('Your earlier instructions still hold');
    expect(welcome.text).not.toContain('Read ');
    expect(watcher.isWatching(agentId)).toBe(true);

    await sendTask('r-open', 'second job');
    await turn(agentId, ['second result']);
    const done = tasksTo('r-open').filter(t => t.status.state === 'TASK_STATE_COMPLETED');
    expect(done.map(t => messageText(t.status.message)).sort()).toEqual(['first result', 'second result']);
    expect(charterOf('r-open').state).toBe('retired');
  });

  test('resume_member as a tool, for a member on host B', async () => {
    setup({ retire: 'keep' });
    const { agentId } = await launch({ member: 'r-open' });
    await retirer.retire(h.paseo.api, 'guess', 'r-open', { cause: 'asked' as never });
    const tool = resumeMemberTool(h.store, retirer);
    const orchestrator = hookAgent({ id: 'a-orchestrator', metadata: { team: { id: 'Guess', label: 'orchestrator' } } });
    const result = await tool.execute(tool.input.parse({ member: 'r-open', reason: 'more' }), { agent: orchestrator, paseo: h.paseo.api, signal: new AbortController().signal });
    expect(result.isError).toBeUndefined();
    expect(result.text).toContain(`agent ${agentId}`);
    expect(result.text).toContain('on b');
  });

  test('a message that cannot be delivered on resume: it is retired again and no longer followed', async () => {
    setup({ retire: 'keep' });
    const { agentId } = await launch({ member: 'r-open' });
    await retirer.retire(h.paseo.api, 'guess', 'r-open', { cause: 'asked' as never });
    b.sendError = new Error('host is gone');
    await expect(retirer.resume(h.paseo.api, 'guess', 'r-open')).rejects.toThrow(/Could not bring r-open back: host is gone/);
    expect(charterOf('r-open').state).toBe('retired');
    expect(watcher.isWatching(agentId)).toBe(false);
  });

  test('ending the team retires the local and remote members; only the team workspace is archived on A', async () => {
    setup({ retire: 'keep', members: [member('r-open', { host: 'b', cwd: '/b/dir', state: 'planned', provider: 'opencode' }), member('r-codex', { host: 'b', cwd: '/b/dir', state: 'planned', provider: 'codex' })] });
    const one = await launch({ member: 'r-open' });
    const two = await launch({ member: 'r-codex' });
    const taskId = await sendTask('r-codex', 'unfinished');
    const outcome = await retirer.endTeam(h.paseo.api, 'guess');
    expect(outcome.closed).toEqual(expect.arrayContaining(['r-open', 'r-codex']));
    expect(outcome.kept).toEqual([]);
    expect(b.calls.archive.sort()).toEqual([one.agentId, two.agentId].sort());
    expect(h.paseo.calls.workspaceArchive).toEqual(['wks_1']);
    expect(b.calls.workspaceArchive).toEqual([]);
    expect(h.store.get('guess')?.endedAt).toBeDefined();
    expect(tasksTo('r-codex').find(t => t.id === taskId)?.status.state).toBe('TASK_STATE_CANCELED');
    expect(watcher.isWatching(one.agentId) || watcher.isWatching(two.agentId)).toBe(false);
  });
});

describe('following members again', () => {
  test('after a restart, ensure() follows the remote members of live teams, once', async () => {
    setup({ retire: 'keep' });
    const { agentId } = await launch({ member: 'r-open' });
    const fresh = new RemoteWatcher({ store: h.store, tasks: h.service, hosts, permissions: new PermissionPolicy({ store: h.store }), log: m => logs.push(m) });
    await fresh.ensure(h.paseo.api);
    await fresh.ensure(h.paseo.api);
    expect(fresh.isWatching(agentId)).toBe(true);
    expect(b.subscriptions.get(agentId)).toBe(2);
    expect(fresh.isWatching('a-orchestrator')).toBe(false);
  });

  test('a host that is down is skipped and logged; the next ensure tries again', async () => {
    setup({ retire: 'keep' });
    const { agentId } = await launch({ member: 'r-open' });
    const fresh = new RemoteWatcher({ store: h.store, tasks: h.service, hosts, permissions: new PermissionPolicy({ store: h.store }), log: m => logs.push(m) });
    b.subscribeError = new Error('connection refused');
    await fresh.ensure(h.paseo.api);
    expect(fresh.isWatching(agentId)).toBe(false);
    expect(logs.some(l => l.includes('connection refused'))).toBe(true);
    b.subscribeError = undefined;
    await fresh.ensure(h.paseo.api);
    expect(fresh.isWatching(agentId)).toBe(true);
  });

  test('a subscription that reports an error is dropped, so the next ensure follows it again', async () => {
    setup({ retire: 'keep' });
    const { agentId } = await launch({ member: 'r-open' });
    b.emit(agentId, { type: 'error', error: 'lost' });
    await settle();
    expect(watcher.isWatching(agentId)).toBe(false);
    await watcher.ensure(h.paseo.api);
    expect(watcher.isWatching(agentId)).toBe(true);
  });
});

describe('the template fields', () => {
  test('host and cwd are in the charter member and in the team file; a template can say them', async () => {
    setup();
    expect(charterOf('r-open')).toMatchObject({ host: 'b', cwd: '/b/dir' });
    expect(existsSync(h.store.teamFilePath('guess'))).toBe(true);
  });
});
