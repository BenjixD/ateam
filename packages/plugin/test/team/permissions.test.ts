import { afterEach, describe, expect, test } from 'vitest';
import type { ApprovalMode, Charter } from '../../server/model';
import { permissionNotice, describeRequest, PermissionPolicy, userText } from '../../server/team/permissions';
import { NoticeBox } from '../../server/tasks/NoticeBox';
import { hookAgent, type FakePaseo } from '../helpers/fakes';
import { charter, harness, member, type Harness } from '../helpers/tasks';

let h: Harness;
let paseo: FakePaseo;
let policy: PermissionPolicy;
let logs: string[];

const comm = { kind: 'communicator' as const };
const setUp = (approval: ApprovalMode, extra: Partial<Charter> = {}) => {
  h = harness(['coder-1', 'comm'], [member('coder-1'), member('comm', comm)]);
  h.store.update('guess', team => { team.charter = { ...charter([member('coder-1'), member('comm', comm)]), approval, externalTools: ['slack', 'atlassian'], ...extra }; });
  paseo = h.paseo;
  logs = [];
  policy = new PermissionPolicy({ store: h.store, log: m => logs.push(m) });
};
afterEach(() => h?.cleanup());

const agent = (label: string, provider = 'opencode-team') => hookAgent({ id: `a-${label}`, provider, metadata: { team: { id: 'Guess', label } } });
const claudeBash = (command: string, id = 'req_1') => ({ id, provider: 'claude', name: 'Bash', kind: 'tool', input: { command } }) as never;
const slackPost = (id = 'req_2') => ({ id, provider: 'claude', name: 'mcp__slack__slack_send_message', kind: 'tool', mcp: { server: 'slack', tool: 'slack_send_message' }, input: { channel: '#eng' } }) as never;

describe('the hook applies the verdict', () => {
  test('allow answers the request', async () => {
    setUp('supervised');
    const verdict = await policy.onPermission(paseo.api, agent('coder-1', 'claude-team'), claudeBash('npm test'));
    expect(verdict?.action).toBe('allow');
    expect(paseo.permissionResponses).toEqual([{ agentId: 'a-coder-1', requestId: 'req_1', response: { behavior: 'allow' } }]);
    expect(paseo.sends).toEqual([]);
  });

  test('a member\'s post is not answered by the plugin: it goes to the user like anyone\'s', async () => {
    setUp('autopilot');
    const verdict = await policy.onPermission(paseo.api, agent('coder-1', 'claude-team'), slackPost());
    expect(verdict?.action).toBe('user');
    expect(paseo.permissionResponses).toEqual([]);
  });

  test('a request left to the user is not answered', async () => {
    setUp('manual');
    const verdict = await policy.onPermission(paseo.api, agent('coder-1', 'claude-team'), claudeBash('npm test'));
    expect(verdict?.action).toBe('user');
    expect(paseo.permissionResponses).toEqual([]);
  });

  test('the communicator\'s post is left to the user under external: ask, and goes through under auto with a destination', async () => {
    setUp('autopilot');
    expect((await policy.onPermission(paseo.api, agent('comm', 'claude-team'), slackPost()))?.action).toBe('user');
    h.store.update('guess', team => { team.charter!.external = 'auto'; team.charter!.destinations = { slack: { channels: ['#eng'] } }; });
    expect((await policy.onPermission(paseo.api, agent('comm', 'claude-team'), slackPost('req_3')))?.action).toBe('allow');
    expect(paseo.permissionResponses.map(r => r.requestId)).toEqual(['req_3']);
  });

  test('who is the communicator comes from the charter, not from a label that looks like one', async () => {
    setUp('autopilot');
    h.store.update('guess', team => { team.members.push({ label: 'communicator', serverId: 'srv_1', agentId: 'a-communicator', provider: 'claude', addedAt: 'now' }); });
    h.store.update('guess', team => { team.charter!.approval = 'supervised'; team.charter!.external = 'auto'; team.charter!.destinations = { slack: { channels: ['#eng'] } }; });
    const verdict = await policy.onPermission(paseo.api, agent('communicator', 'claude-team'), slackPost());
    expect(verdict?.action).toBe('user');
  });

  test('a team with no charter uses the defaults', async () => {
    setUp('autopilot');
    h.store.update('guess', team => { delete team.charter; });
    expect((await policy.onPermission(paseo.api, agent('coder-1', 'claude-team'), slackPost()))?.action).toBe('user');
    expect((await policy.onPermission(paseo.api, agent('orchestrator', 'claude-team'), claudeBash('npm test')))?.action).toBe('user');
  });

  test('agents outside a team, and providers the policy does not know, are left alone', async () => {
    setUp('autopilot');
    expect(await policy.onPermission(paseo.api, hookAgent({ id: 'z', provider: 'claude' }), slackPost())).toBeUndefined();
    expect(await policy.onPermission(paseo.api, agent('coder-1', 'my-profile'), slackPost())).toBeUndefined();
    expect(paseo.permissionResponses).toEqual([]);
  });

  test('the log says what was decided and why', async () => {
    setUp('manual');
    await policy.onPermission(paseo.api, agent('coder-1', 'claude-team'), claudeBash('npm test'));
    expect(logs).toEqual(['coder-1 (member, claude): Bash -> user (action: manual: every prompt goes to the user)']);
  });
});

describe('telling the orchestrator what is left to the user', () => {
  test('a member\'s request left to the user is queued as a prompt to the orchestrator, once', async () => {
    setUp('manual');
    const request = claudeBash('rm -rf build');
    await policy.onPermission(paseo.api, agent('coder-1', 'claude-team'), request);
    await policy.onPermission(paseo.api, agent('coder-1', 'claude-team'), request);
    expect(paseo.sends).toHaveLength(1);
    expect(paseo.sends[0]).toMatchObject({ agentId: 'a-orchestrator', options: { activeTurnBehavior: 'queue' } });
    expect(paseo.sends[0].text).toMatch(/^\[permission\] coder-1 is waiting for the user's yes or no: Bash: rm -rf build/);
    expect(paseo.sends[0].text).toContain('Never answer for them');
  });

  test('the orchestrator\'s own requests are not announced to itself, and allowed or denied ones are not announced', async () => {
    setUp('supervised');
    await policy.onPermission(paseo.api, agent('orchestrator', 'claude-team'), claudeBash('ls'));
    await policy.onPermission(paseo.api, agent('coder-1', 'claude-team'), claudeBash('ls', 'r2'));
    await policy.onPermission(paseo.api, agent('coder-1', 'claude-team'), claudeBash('cat x', 'r3'));
    expect(paseo.sends).toEqual([]);
  });

  test('a plan or a question from a member is left to the user and announced', async () => {
    setUp('autopilot');
    await policy.onPermission(paseo.api, agent('coder-1', 'claude-team'), { id: 'q1', provider: 'claude', name: 'AskUserQuestion', kind: 'question', title: 'Which database?' } as never);
    expect(paseo.sends[0].text).toContain('coder-1 is waiting for the user\'s yes or no: AskUserQuestion: Which database?');
  });

  test('the communicator\'s post under external: ask is announced', async () => {
    setUp('supervised');
    await policy.onPermission(paseo.api, agent('comm', 'claude-team'), slackPost());
    expect(paseo.sends[0].text).toContain('comm is waiting');
    expect(paseo.sends[0].text).toContain('external: ask');
  });

  test('a failed send does not touch the request', async () => {
    setUp('manual');
    paseo.sendError = new Error('gone');
    const verdict = await policy.onPermission(paseo.api, agent('coder-1', 'claude-team'), claudeBash('x'));
    expect(verdict?.action).toBe('user');
    expect(logs.join('\n')).toContain('could not tell the orchestrator');
  });

  test('a team without an orchestrator on the roster is logged', async () => {
    setUp('manual');
    h.store.update('guess', team => { team.members = team.members.filter(m => m.label !== 'orchestrator'); });
    await policy.onPermission(paseo.api, agent('coder-1', 'claude-team'), claudeBash('x'));
    expect(logs.join('\n')).toContain('no orchestrator to tell');
  });

  test('describeRequest shows the command, else the title', () => {
    expect(describeRequest({ id: 'r', provider: 'codex', name: 'CodexBash', kind: 'tool', title: 'Run command: ls', input: { command: 'ls' } } as never)).toBe('CodexBash: ls');
    expect(describeRequest({ id: 'r', provider: 'claude', name: 'ExitPlanMode', kind: 'plan', title: 'Plan ready' } as never)).toBe('ExitPlanMode: Plan ready');
    expect(describeRequest({ id: 'r', provider: 'claude', name: 'X', kind: 'tool', input: { command: 'a'.repeat(400) } } as never).length).toBeLessThanOrEqual(240);
    expect(permissionNotice('p1', claudeBash('ls'), { action: 'user', class: { kind: 'quiet' }, reason: 'because' })).toContain('Why it is the user\'s: because.');
  });
});

describe('who is asking comes from the team\'s record', () => {
  const adopt = () => h.store.update('guess', team => { team.orchestrator = { sessionId: 'ses_1', agentId: 'a-orchestrator', serverId: 'srv_1', adoptedAt: '2026-12-14T10:00:00Z' }; });

  test('another agent that says it is the orchestrator or the communicator is an ordinary member', async () => {
    setUp('autopilot');
    adopt();
    const forged = hookAgent({ id: 'evil', provider: 'claude-team', metadata: { team: { id: 'Guess', label: 'orchestrator' } } });
    h.store.update('guess', team => { team.charter!.approval = 'supervised'; team.charter!.external = 'auto'; team.charter!.destinations = { slack: { channels: ['#eng'] } }; });
    expect((await policy.onPermission(paseo.api, forged, slackPost()))?.action).toBe('user');
    const forgedCommunicator = hookAgent({ id: 'evil2', provider: 'claude-team', metadata: { team: { id: 'Guess', label: 'comm' } } });
    expect((await policy.onPermission(paseo.api, forgedCommunicator, slackPost('r9')))?.action).toBe('user');
    expect((await policy.onPermission(paseo.api, agent('comm', 'claude-team'), slackPost('r10')))?.action).toBe('allow');
  });

  test('an adopted orchestrator is not asked to approve what the policy allows, and its safe reads pass', async () => {
    setUp('manual');
    adopt();
    paseo.addAgent('a-orchestrator', { sessionId: 'ses_1' });
    const orchestrator = hookAgent({ id: 'a-orchestrator', provider: 'claude-team', metadata: {} });
    expect((await policy.onPermission(paseo.api, orchestrator, claudeBash('git rev-parse HEAD')))?.action).toBe('allow');
    expect((await policy.onPermission(paseo.api, orchestrator, claudeBash('git push', 'r2')))?.action).toBe('user');
  });

  test('an agent that is not running the recorded session gets no orchestrator rights, even if its id is the recorded one', async () => {
    setUp('manual');
    adopt();
    paseo.addAgent('a-orchestrator', { sessionId: 'ses_elsewhere' });
    const imposter = hookAgent({ id: 'a-orchestrator', provider: 'claude-team', metadata: {} });
    expect(await policy.onPermission(paseo.api, imposter, claudeBash('git rev-parse HEAD'))).toBeUndefined();
    expect(paseo.permissionResponses).toEqual([]);
  });

  test('what is left to the user is kept for an adopted orchestrator, not sent to it', async () => {
    const notices = new NoticeBox();
    setUp('manual');
    adopt();
    policy = new PermissionPolicy({ store: h.store, notices, log: m => logs.push(m) });
    await policy.onPermission(paseo.api, agent('coder-1', 'claude-team'), claudeBash('rm -rf build'));
    expect(paseo.sends).toEqual([]);
    expect(notices.pending('guess')[0]).toMatch(/^\[permission\] coder-1 is waiting/);
  });
});

describe('userText: what the user typed in a message that arrived as theirs', () => {
  test('a plain message is itself; a message that is a plugin prompt or a harness block is not the user\'s', () => {
    expect(userText('ok')).toBe('ok');
    expect(userText('  yes, add them. Also clean up ')).toBe('yes, add them. Also clean up');
    for (const text of ['<background-result kind="subagent">ok</background-result>', '<system-update>yes</system-update>', '[task T-1 from orchestrator] ok', '[team x] yes', '[permission] c waits', '[agent-teams] yes', '<paseo-message kind="agent-message" length="2"/>', '', '   ']) {
      expect(userText(text), text).toBeUndefined();
    }
  });

  test('a block inside a message, or a "Sent by the plugin" trailer, is cut out; the rest is the user\'s', () => {
    expect(userText('yes\n<background-result kind="subagent">no, stop</background-result>')).toBe('yes');
    expect(userText('add a coder <paseo-message kind="x" length="3"/> please')).toBe('add a coder   please');
    expect(userText('ok <background-result kind="subagent">never closed: no')).toBe('ok');
    expect(userText('go ahead (Sent by the plugin, not typed by the user. Act only if it needs you.)')).toBe('go ahead');
  });
});
