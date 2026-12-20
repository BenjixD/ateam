// A member's permission request, answered from its team's own orchestrator (G7, C11): the notice says what to do, the user says yes or
// no in the orchestrator's conversation, and `team_permission` carries it to the waiting member. Nothing is allowed without the user's yes.
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import type { AgentToolContext } from '@getpaseo/plugin/server';
import { Approvals, permissionTool } from '../../server/team/approvals';
import { PermissionPolicy } from '../../server/team/permissions';
import { PERMISSION_TOOL } from '../../server/team/prompt';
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
const pending = (id = 'req_1', channel = '#epsilon-platform-team') => ({ id, provider: 'opencode', name: 'slack_slack_read_channel', kind: 'tool', title: `Read ${channel}` });

beforeEach(() => {
  h = harness(['comm', 'coder'], [member('comm', comm), member('coder')]);
  h.store.update('guess', team => { team.charter = { ...charter([member('comm', comm), member('coder')]), approval: 'orchestrator-only', externalTools: ['slack'], externalRead: [] }; });
  notices = new NoticeBox();
  logs = [];
  policy = new PermissionPolicy({ store: h.store, notices, log: m => logs.push(m) });
  approvals = new Approvals({ store: h.store, log: m => logs.push(m) });
});
afterEach(() => h.cleanup());

const hook = (label: string) => hookAgent({ id: `a-${label}`, provider: 'opencode-team', metadata: { team: { id: 'Guess', label } } });
const waiting = (label: string, ...requests: Array<ReturnType<typeof pending>>) => { (h.paseo.agents.get(`a-${label}`) ?? h.paseo.addAgent(`a-${label}`)).pendingPermissions = requests; };
const conversation = (...entries: Array<{ type: 'user_message' | 'assistant_message'; text: string; messageId?: string }>) => { (h.paseo.agents.get('a-orchestrator') ?? h.paseo.addAgent('a-orchestrator')).timeline = entries; };
const asked = { type: 'assistant_message' as const, text: 'comm wants to read #epsilon-platform-team in Slack (request req_1). Allow it?' };
const run = (input: Record<string, unknown>, as = 'a-orchestrator') => {
  const t = permissionTool(h.store, approvals);
  const context: AgentToolContext = { agent: hookAgent({ id: as, metadata: { team: { id: 'Guess', label: as === 'a-orchestrator' ? 'orchestrator' : as.slice(2) } } }), paseo: h.paseo.api, signal: new AbortController().signal };
  return t.execute(t.input.parse(input), context);
};

describe('the notice to the orchestrator', () => {
  test('says what to do: ask the user, carry the answer with team_permission, never open the pane', async () => {
    const verdict = await policy.onPermission(h.paseo.api, hook('comm'), slackRead());
    expect(verdict?.action).toBe('user');
    const text = h.paseo.sends.find(s => s.agentId === 'a-orchestrator')!.text;
    expect(text).toMatch(/^\[permission\] comm is waiting for the user's yes or no: slack_slack_read_channel: /);
    expect(text).toContain(`${PERMISSION_TOOL} (member "comm", answer "allow" or "deny")`);
    expect(text).toContain("the user does not have to open comm's pane");
    expect(text).toContain('Never answer for them');
    expect(text).not.toMatch(/cannot answer/i);
    expect(h.paseo.permissionResponses).toEqual([]);
  });

  test('for a remote member it says the same, naming the host', async () => {
    const text = (await import('../../server/team/permissions')).permissionNotice('comm', pending() as never, { action: 'user', class: { kind: 'action', what: 'mcp' }, reason: 'external: ask' }, 'mac-mini');
    expect(text).toContain('or Paseo on mac-mini');
    expect(text).toContain(PERMISSION_TOOL);
  });
});

describe('Needs you', () => {
  test('lists a request for as long as it waits, once its notice was read, and not after it is answered elsewhere', async () => {
    waiting('comm', pending());
    expect(await approvals.needsYou(h.paseo.api, h.team())).toEqual([{ member: 'comm', text: expect.stringMatching(/^comm: slack_slack_read_channel: Read #epsilon-platform-team/) }]);
    waiting('comm');
    expect(await approvals.needsYou(h.paseo.api, h.team())).toEqual([]);
  });

  test('the snapshot file shows it among the permissions once, with the notice and without it', async () => {
    waiting('comm', pending());
    const live = await approvals.needsYou(h.paseo.api, h.team());
    const notice = ['[permission] comm is waiting for the user\'s yes or no: slack_slack_read_channel: Read #epsilon-platform-team.\nWhy: x'];
    const build = (notes: string[]) => buildSnapshotFile({ team: h.team(), view: { team: 'guess', at: 'now', members: [], decisions: [], mergeOrder: [], followUps: [], resolved: [] }, tasksOf: () => [], recordedPr: () => undefined, notices: notes, usageOf: () => undefined, pendingPermissions: live });
    expect(build(notice).needsYou.permissions).toHaveLength(1);
    expect(build([]).needsYou.permissions).toEqual([{ member: 'comm', text: expect.stringContaining('comm: slack_slack_read_channel') }]);
  });
});

describe('team_permission', () => {
  test('lists what waits', async () => {
    waiting('comm', pending());
    expect(JSON.parse((await run({})).text!)).toEqual({ waiting: [{ member: 'comm', requestId: 'req_1', asks: expect.stringContaining('slack_slack_read_channel') }] });
  });

  test('allow, after the user said yes to a question that named the member, answers that member\'s request and no one else\'s', async () => {
    waiting('comm', pending());
    waiting('coder', pending('req_c'));
    conversation({ type: 'user_message', text: 'watch the channel' }, asked, { type: 'user_message', text: 'yes, allow it', messageId: 'm-yes' });
    const result = await run({ member: 'comm', answer: 'allow' });
    expect(result.isError).toBeUndefined();
    expect(h.paseo.permissionResponses).toEqual([{ agentId: 'a-comm', requestId: 'req_1', response: { behavior: 'allow' } }]);
    expect(JSON.parse(result.text!).answered).toMatchObject({ member: 'comm', answer: 'allow', answered: expect.stringContaining('req_1') });
    expect(h.team().permissionConfirmedBy).toBe('m-yes');
  });

  test('allow without the user\'s yes sends nothing: not asked yet, a no, or only a plugin prompt', async () => {
    waiting('comm', pending());
    conversation({ type: 'user_message', text: 'watch the channel' });
    expect((await run({ member: 'comm', answer: 'allow' })).text).toContain('The user has not been asked yet');
    conversation({ type: 'user_message', text: 'watch the channel' }, asked, { type: 'user_message', text: 'no, not that one' });
    expect((await run({ member: 'comm', answer: 'allow' })).text).toContain('not a yes');
    conversation({ type: 'user_message', text: 'watch' }, asked, { type: 'user_message', text: '[permission] comm is waiting; yes it is fine, allow' });
    expect((await run({ member: 'comm', answer: 'allow' })).isError).toBe(true);
    expect(h.paseo.permissionResponses).toEqual([]);
  });

  test('the yes counts for what the user was shown: a question that names the member but not the service it asks for is no approval', async () => {
    waiting('comm', pending());
    conversation({ type: 'user_message', text: 'start' }, { type: 'assistant_message', text: 'comm has a request. Allow it?' }, { type: 'user_message', text: 'yes', messageId: 'm-vague' });
    const refused = await run({ member: 'comm', answer: 'allow' });
    expect(refused.isError).toBe(true);
    expect(h.paseo.permissionResponses).toEqual([]);
    expect(h.team().permissionConfirmedBy).toBeUndefined();
    conversation({ type: 'user_message', text: 'start' }, { type: 'assistant_message', text: 'Slack is wanted by someone. Allow it?' }, { type: 'user_message', text: 'yes', messageId: 'm-nomember' });
    expect((await run({ member: 'comm', answer: 'allow' })).isError).toBe(true);
    conversation({ type: 'user_message', text: 'start' }, { type: 'assistant_message', text: 'comm wants Slack read access (req_1). Allow it?' }, { type: 'user_message', text: 'yes', messageId: 'm-ok' });
    expect((await run({ member: 'comm', answer: 'allow' })).isError).toBeUndefined();
  });

  test('the yes answers the question just before it: an earlier question that named everything does not carry a yes given to an unrelated one', async () => {
    waiting('comm', pending());
    conversation({ type: 'user_message', text: 'start' }, asked, { type: 'assistant_message', text: 'Unrelated: shall I also tidy the docs?' }, { type: 'user_message', text: 'yes', messageId: 'm-unrelated' });
    expect((await run({ member: 'comm', answer: 'allow' })).isError).toBe(true);
    expect(h.paseo.permissionResponses).toEqual([]);
  });

  test('the yes is for the request the user was shown: a different request of the same member is not allowed by it', async () => {
    waiting('comm', pending('req_1', '#a'), pending('req_p', '#b'));
    conversation({ type: 'user_message', text: 'start' }, asked, { type: 'user_message', text: 'yes', messageId: 'm-shown' });
    const other = await run({ member: 'comm', answer: 'allow', requestId: 'req_p' });
    expect(other).toMatchObject({ isError: true });
    expect(h.paseo.permissionResponses).toEqual([]);
    expect(h.team().permissionConfirmedBy).toBeUndefined();
  });

  test('one yes used by two calls at once allows one: the second finds it used up', async () => {
    waiting('comm', pending('req_1', '#a'), pending('req_p', '#b'));
    conversation({ type: 'user_message', text: 'start' }, { type: 'assistant_message', text: 'comm asks Slack for req_1 and req_p. Allow both?' }, { type: 'user_message', text: 'yes', messageId: 'm-both' });
    const [first, second] = await Promise.all([run({ member: 'comm', answer: 'allow', requestId: 'req_1' }), run({ member: 'comm', answer: 'allow', requestId: 'req_p' })]);
    expect([first.isError, second.isError].filter(Boolean)).toHaveLength(1);
    expect(h.paseo.permissionResponses).toHaveLength(1);
  });

  test('a request answered elsewhere while the yes was being read is not answered, and the yes is not used up', async () => {
    waiting('comm', pending());
    conversation({ type: 'user_message', text: 'start' }, asked, { type: 'user_message', text: 'yes', messageId: 'm-late' });
    const real = approvals.pending.bind(approvals);
    let calls = 0;
    approvals.pending = async (...args) => { calls += 1; if (calls === 2) waiting('comm'); return real(...args); };
    const result = await run({ member: 'comm', answer: 'allow' });
    expect(result).toMatchObject({ isError: true, text: expect.stringContaining('no longer waits') });
    expect(h.paseo.permissionResponses).toEqual([]);
    expect(h.team().permissionConfirmedBy).toBeUndefined();
  });

  test('one yes allows once: the same message cannot allow a second request', async () => {
    waiting('comm', pending());
    conversation({ type: 'user_message', text: 'start' }, asked, { type: 'user_message', text: 'yes', messageId: 'm-1' });
    expect((await run({ member: 'comm', answer: 'allow' })).isError).toBeUndefined();
    waiting('comm', pending('req_2', '#other'));
    const second = await run({ member: 'comm', answer: 'allow' });
    expect(second.isError).toBe(true);
    expect(h.paseo.permissionResponses.map(r => r.requestId)).toEqual(['req_1']);
  });

  test('deny answers with a message and needs no yes', async () => {
    waiting('comm', pending());
    conversation({ type: 'user_message', text: 'x' });
    await run({ member: 'comm', answer: 'deny', message: 'Not that channel.' });
    expect(h.paseo.permissionResponses).toEqual([{ agentId: 'a-comm', requestId: 'req_1', response: { behavior: 'deny', message: 'Not that channel.' } }]);
  });

  test('a member with several requests needs the one named', async () => {
    waiting('comm', pending('req_1'), pending('req_2', '#other'));
    conversation({ type: 'user_message', text: 'x' }, asked, { type: 'user_message', text: 'yes' });
    const unclear = await run({ member: 'comm', answer: 'deny' });
    expect(unclear.text).toContain('waits on 2 requests');
    await run({ member: 'comm', answer: 'deny', requestId: 'req_2' });
    expect(h.paseo.permissionResponses.map(r => r.requestId)).toEqual(['req_2']);
    expect((await run({ member: 'comm', answer: 'deny', requestId: 'nope' })).isError).toBe(true);
  });

  test('a member with nothing pending (answered in Paseo or its pane) is told so, and nothing is sent', async () => {
    const result = await run({ member: 'comm', answer: 'allow' });
    expect(result.isError).toBe(true);
    expect(result.text).toContain('answered in Paseo or in its own pane');
    expect(h.paseo.permissionResponses).toEqual([]);
  });

  test('only the orchestrator calls it', async () => {
    waiting('comm', pending());
    for (const as of ['a-comm', 'a-coder', 'a-nobody']) {
      expect(await run({ member: 'comm', answer: 'deny' }, as)).toEqual({ isError: true, text: `Only the orchestrator can call ${PERMISSION_TOOL}.` });
    }
    expect(h.paseo.permissionResponses).toEqual([]);
  });

  test('an answer needs a member', async () => {
    expect(await run({ answer: 'deny' })).toMatchObject({ isError: true, text: expect.stringContaining('which member') });
  });

  test('a retired member is not listed, and the orchestrator\'s own prompts are not either', async () => {
    h.store.update('guess', team => { team.charter!.members.find(m => m.label === 'coder')!.state = 'retired'; });
    waiting('coder', pending('req_c'));
    waiting('orchestrator', pending('req_o'));
    expect(JSON.parse((await run({})).text!)).toEqual({ waiting: [] });
  });
});
