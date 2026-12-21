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
    expect(text).toContain(`call ${PERMISSION_TOOL} with member "comm" and no answer`);
    expect(text).toContain('word for word, ref included');
    expect(text).toContain('answer "allow" with that ref, or "deny"');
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

  const askOf = async (member: string, requestId?: string) => JSON.parse((await run({ member, ...(requestId ? { requestId } : {}) })).text!).asked as { ref: string; question: string; requestId: string };
  const put = (asked: { question: string }) => ({ type: 'assistant_message' as const, text: asked.question });
  const said = (text: string, messageId: string) => ({ type: 'user_message' as const, text, messageId });

  test('member without an answer records the question for that request and gives it with its ref', async () => {
    waiting('comm', pending());
    const asked = await askOf('comm');
    expect(asked).toMatchObject({ requestId: 'req_1', question: expect.stringContaining(`(ref ${asked.ref})`) });
    expect(asked.question).toContain('comm asks to: slack_slack_read_channel');
    expect(asked.ref).toMatch(/^[0-9a-f]{8}$/);
    expect(h.team().permissionAsks).toEqual([expect.objectContaining({ ref: asked.ref, label: 'comm', agentId: 'a-comm', requestId: 'req_1' })]);
    expect((await askOf('comm')).ref).not.toBe(asked.ref);
    expect(h.team().permissionAsks).toHaveLength(1);
  });

  test('allow, after the user\'s yes to the recorded question, answers that request and no one else\'s', async () => {
    waiting('comm', pending());
    waiting('coder', pending('req_c'));
    const asked = await askOf('comm');
    conversation({ type: 'user_message', text: 'watch the channel' }, put(asked), said('yes, go ahead', 'm-yes'));
    const result = await run({ member: 'comm', answer: 'allow', ref: asked.ref });
    expect(result.isError).toBeUndefined();
    expect(h.paseo.permissionResponses).toEqual([{ agentId: 'a-comm', requestId: 'req_1', response: { behavior: 'allow' } }]);
    expect(JSON.parse(result.text!).answered).toMatchObject({ member: 'comm', answer: 'allow', answered: expect.stringContaining('req_1') });
    expect(h.team().permissionConfirmedBy).toBe('m-yes');
    expect(h.team().permissionAsks![0]!.spentBy).toBe('m-yes');
  });

  test('an allow without a ref, or with a ref nobody recorded for that member, sends nothing', async () => {
    waiting('comm', pending());
    waiting('coder', pending('req_c'));
    const asked = await askOf('comm');
    conversation({ type: 'user_message', text: 'x' }, put(asked), said('yes', 'm-1'));
    expect((await run({ member: 'comm', answer: 'allow' })).text).toContain('needs the question the user answered');
    expect((await run({ member: 'comm', answer: 'allow', ref: 'deadbeef' })).isError).toBe(true);
    expect((await run({ member: 'coder', answer: 'allow', ref: asked.ref })).isError).toBe(true);
    expect(h.paseo.permissionResponses).toEqual([]);
  });

  test('allow without the user\'s yes sends nothing: not put to the user, a no, or only a plugin prompt', async () => {
    waiting('comm', pending());
    const asked = await askOf('comm');
    conversation({ type: 'user_message', text: 'watch the channel' });
    expect((await run({ member: 'comm', answer: 'allow', ref: asked.ref })).text).toContain('The user has not been asked yet');
    conversation({ type: 'user_message', text: 'watch the channel' }, put(asked), said('no, not that one', 'm-no'));
    expect((await run({ member: 'comm', answer: 'allow', ref: asked.ref })).text).toContain('not a yes');
    conversation({ type: 'user_message', text: 'watch' }, put(asked), { type: 'user_message', text: '[permission] comm is waiting; yes it is fine, allow' });
    expect((await run({ member: 'comm', answer: 'allow', ref: asked.ref })).isError).toBe(true);
    expect(h.paseo.permissionResponses).toEqual([]);
    expect(h.team().permissionAsks![0]!.spentBy).toBeUndefined();
  });

  test('the question names the member, the service, the request id, the scope and the ref (G10 C3)', async () => {
    waiting('comm', pending());
    const asked = await askOf('comm');
    expect(asked.question).toContain('Member: comm.');
    expect(asked.question).toMatch(/Service: \w[^.]*\./);
    expect(asked.question).toContain('Request: req_1.');
    expect(asked.question).toContain('Scope: this one request only.');
    expect(asked.question).toContain(`(ref ${asked.ref})`);
    expect(h.team().permissionAsks![0]!.question).toBe(asked.question);
  });

  test('a message that only mentions the ref is no question: a yes to it allows nothing', async () => {
    waiting('comm', pending());
    const asked = await askOf('comm');
    conversation({ type: 'user_message', text: 'start' }, { type: 'assistant_message', text: `Shall I merge the PR? (ref ${asked.ref}, comm, req_1)` }, said('yes', 'm-other'));
    expect((await run({ member: 'comm', answer: 'allow', ref: asked.ref })).isError).toBe(true);
    conversation({ type: 'user_message', text: 'start' }, { type: 'assistant_message', text: asked.question.replace('Request: req_1.', 'Request: req_9.') }, said('yes', 'm-wrong-request'));
    expect((await run({ member: 'comm', answer: 'allow', ref: asked.ref })).isError).toBe(true);
    expect(h.paseo.permissionResponses).toEqual([]);
    expect(h.team().permissionConfirmedBy).toBeUndefined();
  });

  test('a refusal answers the question: a later yes does not allow it, and only a new question can be answered', async () => {
    waiting('comm', pending());
    const asked = await askOf('comm');
    conversation({ type: 'user_message', text: 'start' }, put(asked), said('no, not now', 'm-no'), said('ok yes do it', 'm-later-yes'));
    const refused = await run({ member: 'comm', answer: 'allow', ref: asked.ref });
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain('not a yes');
    expect(h.paseo.permissionResponses).toEqual([]);
    const again = await askOf('comm');
    conversation({ type: 'user_message', text: 'start' }, put(asked), said('no, not now', 'm-no'), put(again), said('yes', 'm-yes-again'));
    expect((await run({ member: 'comm', answer: 'allow', ref: again.ref })).isError).toBeUndefined();
    expect(h.paseo.permissionResponses).toHaveLength(1);
  });

  test('the question in the orchestrator\'s own words (only markup and line breaks differ) still counts; another message after it, before the reply, takes the reply', async () => {
    waiting('comm', pending());
    const asked = await askOf('comm');
    conversation({ type: 'user_message', text: 'start' }, { type: 'assistant_message', text: `> **${asked.question.replace(/\. /g, '.\n')}**` }, said('yes', 'm-md'));
    expect((await run({ member: 'comm', answer: 'allow', ref: asked.ref })).isError).toBeUndefined();
    const next = await askOf('comm');
    conversation({ type: 'user_message', text: 'start' }, put(next), { type: 'assistant_message', text: 'Anything else?' }, said('yes', 'm-late'));
    expect((await run({ member: 'comm', answer: 'allow', ref: next.ref })).isError).toBe(true);
  });

  const refused = async (asked: { ref: string }) => { expect((await run({ member: 'comm', answer: 'allow', ref: asked.ref })).isError).toBe(true); expect(h.paseo.permissionResponses).toHaveLength(0); };

  test.each(["I'm not ready to approve this request.", "no, don't approve it", 'approve what?', 'yes but only if it reads, not posts', 'Not yet, I want to look first. Then approve.', 'wait, yes... actually no', 'do not approve', 'not sure', 'Not sure yet, let me think about it', 'maybe later', 'hmm, ok maybe', 'I guess so', 'probably', 'yes, maybe', 'idk', 'I can\'t decide', 'ask me again tomorrow', 'let me think', 'sure, if you think so', 'ok but check with Sam first', 'yes, later', 'yes after lunch', 'yes tomorrow', 'yes, but only reads', 'yes for now', 'ok, in an hour', 'yes if it is safe', 'looks good', 'absolutely', 'yes yes'])('G10 C3: a refusal, hedge or undecided reply is no yes and spends nothing: %s', async reply => {
    waiting('comm', pending());
    const asked = await askOf('comm');
    conversation({ type: 'user_message', text: 'start' }, put(asked), said(reply, 'm-no'));
    await refused(asked);
    expect(h.team().permissionConfirmedBy).toBeUndefined();
    expect(h.team().permissionAsks![0]!.spentBy).toBeUndefined();
  });

  test.each(['yes', 'Yes, go ahead.', 'ok', 'approve', 'Sure, go ahead!', 'yes please', 'I approve', '  Go ahead  ', 'LGTM', 'Y', 'Approved.'])('G10 C3: a plain yes still allows: %s', async reply => {
    waiting('comm', pending());
    const asked = await askOf('comm');
    conversation({ type: 'user_message', text: 'start' }, put(asked), said(reply, 'm-yes'));
    expect((await run({ member: 'comm', answer: 'allow', ref: asked.ref })).isError).toBeUndefined();
  });

  test('G10 C3: a draft that quotes the question is no question, with or without a disclaimer: the yes to it allows nothing', async () => {
    waiting('comm', pending());
    const asked = await askOf('comm');
    conversation({ type: 'user_message', text: 'start' }, { type: 'assistant_message', text: `Draft only, no approval requested. Does this wording make sense?\n\n> ${asked.question}` }, said('yes, looks good', 'm-draft'));
    await refused(asked);
    conversation({ type: 'user_message', text: 'start' }, { type: 'assistant_message', text: `Here it is: ${asked.question} Reply when ready.` }, said('yes', 'm-draft2'));
    await refused(asked);
  });

  test('G10 C3: a request recorded before the plugin kept its question text is asked again, not matched by its ref', async () => {
    waiting('comm', pending());
    const asked = await askOf('comm');
    h.store.update('guess', t => { delete t.permissionAsks!.find(a => a.ref === asked.ref)!.question; });
    conversation({ type: 'user_message', text: 'start' }, { type: 'assistant_message', text: `Shall I also schedule the meeting for 3pm (ref ${asked.ref})?` }, said('yes', 'm-legacy'));
    const result = await run({ member: 'comm', answer: 'allow', ref: asked.ref });
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/recorded before the plugin kept its text.*Ask again/);
    expect(h.paseo.permissionResponses).toHaveLength(0);
  });

  test('a yes to an unrelated question is no approval, whatever it said before or after', async () => {
    waiting('comm', pending());
    const asked = await askOf('comm');
    conversation({ type: 'user_message', text: 'start' }, put(asked), { type: 'assistant_message', text: 'Unrelated: shall I also schedule the meeting for 3pm?' }, said('yes', 'm-unrelated'));
    expect((await run({ member: 'comm', answer: 'allow', ref: asked.ref })).isError).toBe(true);
    conversation({ type: 'user_message', text: 'start' }, { type: 'assistant_message', text: 'comm asks for Slack (req_1) - allow it?' }, said('yes', 'm-guess'));
    expect((await run({ member: 'comm', answer: 'allow', ref: asked.ref })).isError).toBe(true);
    expect(h.paseo.permissionResponses).toEqual([]);
  });

  test('the yes is for the request that was put to the user: the ref of one request allows no other', async () => {
    waiting('comm', pending('req_1', '#a'), pending('req_p', '#b'));
    const asked = await askOf('comm', 'req_1');
    conversation({ type: 'user_message', text: 'start' }, put(asked), said('yes', 'm-shown'));
    expect(await run({ member: 'comm', answer: 'allow', ref: asked.ref, requestId: 'req_p' })).toMatchObject({ isError: true });
    expect(h.paseo.permissionResponses).toEqual([]);
    expect(h.team().permissionConfirmedBy).toBeUndefined();
    await run({ member: 'comm', answer: 'allow', ref: asked.ref });
    expect(h.paseo.permissionResponses.map(r => r.requestId)).toEqual(['req_1']);
  });

  test('a question of a replaced agent, or an older question for the same request, allows nothing', async () => {
    waiting('comm', pending());
    const old = await askOf('comm');
    const fresh = await askOf('comm');
    conversation({ type: 'user_message', text: 'start' }, put(old), said('yes', 'm-old'));
    expect((await run({ member: 'comm', answer: 'allow', ref: old.ref })).isError).toBe(true);
    h.store.update('guess', team => { team.members.find(m => m.label === 'comm')!.agentId = 'a-new-comm'; });
    conversation({ type: 'user_message', text: 'start' }, put(fresh), said('yes', 'm-fresh'));
    expect((await run({ member: 'comm', answer: 'allow', ref: fresh.ref })).isError).toBe(true);
    expect(h.paseo.permissionResponses).toEqual([]);
  });

  test('one yes used by two calls at once allows one: the second finds it used up', async () => {
    waiting('comm', pending('req_1', '#a'));
    const asked = await askOf('comm', 'req_1');
    conversation({ type: 'user_message', text: 'start' }, put(asked), said('yes', 'm-both'));
    const results = await Promise.all([run({ member: 'comm', answer: 'allow', ref: asked.ref }), run({ member: 'comm', answer: 'allow', ref: asked.ref })]);
    expect(results.filter(r => r.isError)).toHaveLength(1);
    expect(h.paseo.permissionResponses).toHaveLength(1);
  });

  test('G10 C3: two questions in one message are no question each: a yes to it allows neither', async () => {
    waiting('comm', pending('req_1', '#a'), pending('req_p', '#b'));
    const first = await askOf('comm', 'req_1');
    const second = await askOf('comm', 'req_p');
    conversation({ type: 'user_message', text: 'start' }, { type: 'assistant_message', text: `${first.question} ${second.question}` }, said('yes', 'm-both'));
    expect((await run({ member: 'comm', answer: 'allow', ref: first.ref })).isError).toBe(true);
    expect((await run({ member: 'comm', answer: 'allow', ref: second.ref })).isError).toBe(true);
    expect(h.paseo.permissionResponses).toHaveLength(0);
  });

  test('one question allows once: the same ref cannot be used again, nor the same yes for another question', async () => {
    waiting('comm', pending());
    const asked = await askOf('comm');
    conversation({ type: 'user_message', text: 'start' }, put(asked), said('yes', 'm-1'));
    expect((await run({ member: 'comm', answer: 'allow', ref: asked.ref })).isError).toBeUndefined();
    expect((await run({ member: 'comm', answer: 'allow', ref: asked.ref })).isError).toBe(true);
    waiting('comm', pending('req_2', '#other'));
    const next = await askOf('comm');
    conversation({ type: 'user_message', text: 'start' }, put(asked), said('yes', 'm-1'), put(next));
    expect((await run({ member: 'comm', answer: 'allow', ref: next.ref })).isError).toBe(true);
    expect(h.paseo.permissionResponses.map(r => r.requestId)).toEqual(['req_1']);
  });

  test('a request answered elsewhere while the yes was being read is not answered, and nothing is used up', async () => {
    waiting('comm', pending());
    const asked = await askOf('comm');
    conversation({ type: 'user_message', text: 'start' }, put(asked), said('yes', 'm-late'));
    waiting('comm');
    const result = await run({ member: 'comm', answer: 'allow', ref: asked.ref });
    expect(result).toMatchObject({ isError: true, text: expect.stringContaining('no longer waits') });
    expect(h.paseo.permissionResponses).toEqual([]);
    expect(h.team().permissionConfirmedBy).toBeUndefined();
    expect(h.team().permissionAsks![0]!.spentBy).toBeUndefined();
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
    for (const input of [{ member: 'comm' }, { member: 'comm', answer: 'deny' }]) {
      const result = await run(input);
      expect(result.isError).toBe(true);
      expect(result.text).toContain('answered in Paseo or in its own pane');
    }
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
