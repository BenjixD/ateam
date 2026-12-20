// An always-on team's permission requests reach the user's own orchestrator, which answers them (G7, C11): the notice, Needs you, the answer
// given from there, and everything that must stay as it was (nothing answered by itself, the other team still told, its own answer still works).
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import type { AgentToolContext } from '@getpaseo/plugin/server';
import type { Team } from '../../server/model';
import { Approvals, forwardedNotice, homesOf, permissionTool } from '../../server/team/approvals';
import { PermissionPolicy } from '../../server/team/permissions';
import { buildSnapshotFile } from '../../server/team/snapshotBuild';
import { NoticeBox } from '../../server/tasks/NoticeBox';
import { hookAgent } from '../helpers/fakes';
import { charter, harness, member, type Harness } from '../helpers/tasks';

let h: Harness;
let notices: NoticeBox;
let policy: PermissionPolicy;
let approvals: Approvals;
let logs: string[];

const comm = { kind: 'communicator' as const };
const slackRead = (id = 'req_1', channel = '#epsilon-platform-team') => ({ id, provider: 'opencode', name: 'slack_slack_read_channel', kind: 'tool', mcp: { server: 'slack', tool: 'slack_read_channel' }, title: `Read ${channel}` }) as never;
const pending = (id = 'req_1') => ({ id, provider: 'opencode', name: 'slack_slack_read_channel', kind: 'tool', title: 'Read #epsilon-platform-team' });

/** `guess` is the always-on team (a communicator); `home` is the user's own adopted orchestrator, which takes its approvals. */
beforeEach(() => {
  h = harness(['comm', 'coder'], [member('comm', comm), member('coder')]);
  h.store.update('guess', team => { team.name = 'PR review'; team.charter = { ...charter([member('comm', comm), member('coder')]), approval: 'orchestrator-only', externalTools: ['slack'], externalRead: [] }; });
  const home: Team = {
    id: 'home', name: 'Self improvement', workspaceId: 'wks_2', directory: '/home', serverId: 'srv_1', createdAt: 'now',
    orchestrator: { sessionId: 'ses_a-home', agentId: 'a-home', serverId: 'srv_1', adoptedAt: 'now', boundarySeq: 0 },
    members: [],
    approvals: { from: ['guess'] },
  };
  h.store.save(home);
  h.paseo.addAgent('a-home');
  notices = new NoticeBox();
  logs = [];
  policy = new PermissionPolicy({ store: h.store, notices, log: m => logs.push(m) });
  approvals = new Approvals({ store: h.store, log: m => logs.push(m) });
});
afterEach(() => h.cleanup());

const hook = (label: string) => hookAgent({ id: `a-${label}`, provider: 'opencode-team', metadata: { team: { id: 'PR review', label } } });
const home = () => h.store.get('home')!;
const run = (input: Record<string, unknown>, as = 'a-home') => {
  const t = permissionTool(h.store, approvals);
  const context: AgentToolContext = { agent: hookAgent({ id: as, metadata: {} }), paseo: h.paseo.api, signal: new AbortController().signal };
  return t.execute(t.input.parse(input), context);
};
const waiting = (label: string, ...ids: string[]) => { (h.paseo.agents.get(`a-${label}`) ?? h.paseo.addAgent(`a-${label}`)).pendingPermissions = ids.map(pending); };

describe('a request left to the user reaches the orchestrator that takes the team\'s approvals', () => {
  test('a [permission] notice, naming the team and the member, with how to answer it', async () => {
    const verdict = await policy.onPermission(h.paseo.api, hook('comm'), slackRead());
    expect(verdict?.action).toBe('user');
    const [notice] = notices.pending('home');
    expect(notice).toMatch(/^\[permission\] PR-review\/comm is waiting for the user's yes or no: slack_slack_read_channel: /);
    expect(notice).toContain('team_permission (team "PR review", member "comm", answer "allow" or "deny")');
    expect(notice).toContain('never on your own');
    expect(h.paseo.permissionResponses).toEqual([]);
  });

  test('the team\'s own orchestrator is told as before, and so is a request of its orchestrator', async () => {
    await policy.onPermission(h.paseo.api, hook('comm'), slackRead());
    expect(h.paseo.sends.map(s => s.agentId)).toEqual(['a-orchestrator']);
    await policy.onPermission(h.paseo.api, hookAgent({ id: 'a-orchestrator', provider: 'opencode-team', metadata: { team: { id: 'PR review', label: 'orchestrator' } } }), { id: 'req_o', provider: 'opencode', name: 'bash', kind: 'tool', input: { command: 'rm -rf x' } } as never);
    expect(notices.pending('home').some(n => n.startsWith('[permission] PR-review/orchestrator is waiting'))).toBe(true);
  });

  test('the same request twice is told once; a second request is told too', async () => {
    await policy.onPermission(h.paseo.api, hook('comm'), slackRead());
    await policy.onPermission(h.paseo.api, hook('comm'), slackRead());
    await policy.onPermission(h.paseo.api, hook('comm'), slackRead('req_2', '#other'));
    expect(notices.pending('home')).toHaveLength(2);
  });

  test('what the policy answers itself is not forwarded, and a team nobody takes the approvals of tells no one', async () => {
    h.store.update('guess', team => { team.charter!.externalTools = []; });
    await policy.onPermission(h.paseo.api, hook('coder'), { id: 'r', provider: 'opencode', name: 'read', kind: 'tool' } as never);
    expect(notices.pending('home')).toEqual([]);
    h.store.update('home', team => { delete team.approvals; });
    await policy.onPermission(h.paseo.api, hook('comm'), slackRead('req_9'));
    expect(notices.pending('home')).toEqual([]);
  });

  test('a home that is a spawned orchestrator is sent a prompt instead', async () => {
    h.store.update('home', team => { delete team.orchestrator; team.members.push({ label: 'orchestrator', serverId: 'srv_1', agentId: 'a-spawned', provider: 'opencode', addedAt: 'now' }); });
    h.paseo.addAgent('a-spawned');
    await policy.onPermission(h.paseo.api, hook('comm'), slackRead());
    expect(h.paseo.sends.filter(s => s.agentId === 'a-spawned').map(s => s.text)).toEqual([expect.stringContaining('PR-review/comm is waiting')]);
  });

  test('homesOf finds only teams that have not ended and list this one', () => {
    expect(homesOf(h.store, 'guess').map(t => t.id)).toEqual(['home']);
    h.store.update('home', team => { team.endedAt = 'then'; });
    expect(homesOf(h.store, 'guess')).toEqual([]);
  });
});

describe('Needs you', () => {
  test('lists a waiting request for as long as it waits, once its notice was read, and not after it is answered elsewhere', async () => {
    waiting('comm', 'req_1');
    expect(await approvals.needsYou(h.paseo.api, home())).toEqual([{ member: 'PR-review/comm', text: expect.stringMatching(/^PR-review\/comm: slack_slack_read_channel: Read #epsilon-platform-team/) }]);
    waiting('comm');
    expect(await approvals.needsYou(h.paseo.api, home())).toEqual([]);
  });

  test('the snapshot file shows it among the permissions, without repeating the notice', async () => {
    await policy.onPermission(h.paseo.api, hook('comm'), slackRead());
    waiting('comm', 'req_1');
    const foreign = await approvals.needsYou(h.paseo.api, home());
    const build = (notes: string[]) => buildSnapshotFile({ team: home(), view: { team: 'home', at: 'now', members: [], decisions: [], mergeOrder: [], followUps: [], resolved: [] }, tasksOf: () => [], recordedPr: () => undefined, notices: notes, usageOf: () => undefined, foreignPermissions: foreign });
    expect(build(notices.pending('home')).needsYou.permissions).toHaveLength(1);
    expect(build([]).needsYou.permissions).toEqual([{ member: 'PR-review/comm', text: expect.stringContaining('PR-review/comm: slack_slack_read_channel') }]);
  });
});

describe('team_permission', () => {
  test('lists what waits', async () => {
    waiting('comm', 'req_1');
    const result = await run({});
    expect(JSON.parse(result.text!)).toEqual({ takesApprovalsOf: ['PR review'], waiting: [{ team: 'PR review', member: 'comm', requestId: 'req_1', asks: expect.stringContaining('slack_slack_read_channel') }] });
  });

  test('allow answers the waiting member\'s request, and only that member\'s', async () => {
    waiting('comm', 'req_1');
    waiting('coder', 'req_c');
    const result = await run({ team: 'PR review', member: 'comm', answer: 'allow' });
    expect(result.isError).toBeUndefined();
    expect(h.paseo.permissionResponses).toEqual([{ agentId: 'a-comm', requestId: 'req_1', response: { behavior: 'allow' } }]);
    expect(JSON.parse(result.text!).answered).toEqual({ answered: [expect.stringContaining('req_1')], team: 'PR review', member: 'comm' });
  });

  test('deny answers it with a message', async () => {
    waiting('comm', 'req_1');
    await run({ member: 'comm', answer: 'deny', message: 'Not that channel.' });
    expect(h.paseo.permissionResponses).toEqual([{ agentId: 'a-comm', requestId: 'req_1', response: { behavior: 'deny', message: 'Not that channel.' } }]);
  });

  test('requestId picks one of several', async () => {
    waiting('comm', 'req_1', 'req_2');
    await run({ member: 'comm', answer: 'allow', requestId: 'req_2' });
    expect(h.paseo.permissionResponses.map(r => r.requestId)).toEqual(['req_2']);
  });

  test('a member with nothing pending (answered in its own session or in Paseo) is told so, and nothing is sent', async () => {
    const result = await run({ member: 'comm', answer: 'allow' });
    expect(result).toMatchObject({ isError: true });
    expect(result.text).toContain('answered in its own session or in Paseo');
    expect(h.paseo.permissionResponses).toEqual([]);
  });

  test('a team this one does not take the approvals of cannot be answered for', async () => {
    h.store.update('home', team => { delete team.approvals; });
    waiting('comm', 'req_1');
    expect(await run({ member: 'comm', answer: 'allow' })).toMatchObject({ isError: true });
    expect(h.paseo.permissionResponses).toEqual([]);
  });

  test('only the orchestrator calls it: a member of the watched team, or any other agent, is refused', async () => {
    waiting('comm', 'req_1');
    for (const as of ['a-comm', 'a-orchestrator', 'a-nobody']) {
      expect(await run({ member: 'comm', answer: 'allow' }, as)).toEqual({ isError: true, text: 'Only the orchestrator can call team_permission.' });
    }
    expect(h.paseo.permissionResponses).toEqual([]);
  });

  test('an answer needs a member', async () => {
    expect(await run({ answer: 'allow' })).toMatchObject({ isError: true, text: expect.stringContaining('which member') });
  });

  test('follow and unfollow set which teams it takes the approvals of', async () => {
    h.store.update('home', team => { delete team.approvals; });
    expect(JSON.parse((await run({ follow: 'PR review' })).text!).takesApprovalsOf).toEqual(['PR review']);
    expect(home().approvals).toEqual({ from: ['guess'] });
    expect(JSON.parse((await run({ unfollow: 'guess' })).text!).takesApprovalsOf).toEqual([]);
    expect(home().approvals).toBeUndefined();
    expect(await run({ follow: 'Self improvement' })).toMatchObject({ isError: true });
    expect(await run({ follow: 'nothing' })).toMatchObject({ isError: true });
  });

  test('the notice names the tool and the host', () => {
    const text = forwardedNotice(h.store.get('guess')!, 'comm', pending() as never, 'external posts are the user\'s', 'mac-mini');
    expect(text).toContain('(host mac-mini)');
    expect(text).toContain('team_permission');
  });
});
