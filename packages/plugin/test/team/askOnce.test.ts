import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import type { AgentToolContext } from '@getpaseo/plugin/server';
import { Approvals, permissionTool } from '../../server/team/approvals';
import { PermissionPolicy } from '../../server/team/permissions';
import { NoticeBox } from '../../server/tasks/NoticeBox';
import { hookAgent } from '../helpers/fakes';
import { charter, harness, member, type Harness } from '../helpers/tasks';

// T-954: the user's yes counts while the question is open, however many messages came in between (the user may have said something else, the orchestrator may have
// asked something else), and an answered request is off the waiting list at once.
let h: Harness;
let policy: PermissionPolicy;
let approvals: Approvals;
let notices: NoticeBox;
let base: string;
let other: string;
const ALWAYS = [{ id: 'once', label: 'Allow', behavior: 'allow' }, { id: 'always', label: 'Always allow', behavior: 'allow' }, { id: 'reject', label: 'Deny', behavior: 'deny' }];

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'agent-teams-flow-')));
  other = join(base, 'elsewhere');
  mkdirSync(other, { recursive: true });
  const members = [member('coder-1'), member('comm', { kind: 'communicator' })];
  h = harness(['coder-1', 'comm'], members);
  h.store.update('guess', team => {
    team.charter = { ...charter(members), approval: 'everywhere', external: 'ask', externalTools: ['slack'] };
    team.orchestrator = { sessionId: 'ses_1', agentId: 'a-orchestrator', serverId: 'srv_1', adoptedAt: '2026-12-14T10:00:00Z', boundarySeq: 0 };
  });
  h.paseo.addAgent('a-orchestrator', { sessionId: 'ses_1' });
  notices = new NoticeBox();
  policy = new PermissionPolicy({ store: h.store, notices });
  approvals = new Approvals({ store: h.store, confirmMs: 5, released: (teamId, label) => policy.release(teamId, label) });
});
afterEach(() => {
  h?.cleanup();
  rmSync(base, { recursive: true, force: true });
});

const agent = (label: string) => hookAgent({ id: `a-${label}`, provider: 'opencode-team', metadata: { team: { id: 'Guess', label } } });
const dir = (id = 'req_1') => ({ id, provider: 'opencode', name: 'external_directory', kind: 'tool', input: { patterns: [`${other}/*`] }, actions: ALWAYS }) as never;
const waiting = (...requests: unknown[]) => { (h.paseo.agents.get('a-coder-1') ?? h.paseo.addAgent('a-coder-1')).pendingPermissions = requests as never; };
const conversation = (...entries: Array<{ type: 'user_message' | 'assistant_message'; text: string; messageId?: string }>) => { (h.paseo.agents.get('a-orchestrator') ?? h.paseo.addAgent('a-orchestrator')).timeline = entries.map((entry, n) => ({ ...entry, seqStart: n + 1 })) as never; };
const run = (input: Record<string, unknown>) => {
  const t = permissionTool(h.store, approvals);
  const context: AgentToolContext = { agent: hookAgent({ id: 'a-orchestrator', metadata: { team: { id: 'Guess', label: 'orchestrator' } } }), paseo: h.paseo.api, signal: new AbortController().signal };
  return t.execute(t.input.parse(input), context);
};
const ask = (text: string) => ({ type: 'assistant_message' as const, text });
const say = (text: string, messageId: string) => ({ type: 'user_message' as const, text, messageId });
const open = async () => {
  await policy.onPermission(h.paseo.api, agent('coder-1'), dir());
  waiting(dir());
  return JSON.parse((await run({ member: 'coder-1', requestId: 'req_1' })).text!).asked as { ref: string; question: string };
};
const answer = async (asked: { ref: string }, answer: 'allow' | 'deny' = 'allow') => (await run({ member: 'coder-1', answer, ref: asked.ref, requestId: 'req_1' })).isError;

describe('T-954: a clear yes counts while the question is open', () => {
  test('"ok yes" after the orchestrator asked something in between (a clarifying question) allows', async () => {
    const asked = await open();
    conversation(say('go', 'm0'), ask(asked.question), say('what is that folder?', 'm1'), ask('It is the folder of the other checkout. Do you want me to show its files first?'), say('ok yes', 'm2'));
    expect(await answer(asked)).toBeUndefined();
    expect(h.paseo.permissionResponses).toHaveLength(1);
  });

  test('"yes" after a frustrated message and an answer of the orchestrator\'s that ends in a question allows', async () => {
    const asked = await open();
    conversation(say('go', 'm0'), ask(asked.question), say('i better not see this again', 'm1'), ask('Sorry about that. Shall I carry on?'), say('yes', 'm2'));
    expect(await answer(asked)).toBeUndefined();
  });

  test('the latest reply counts: the user\'s remarks in between do not, a no stays a no whatever follows', async () => {
    const asked = await open();
    conversation(say('go', 'm0'), ask(asked.question), say('no', 'm1'), ask('Understood. Anything else?'), say('yes', 'm2'));
    expect(await answer(asked)).toBe(true);
    expect(h.paseo.permissionResponses).toEqual([]);
  });

  test('a question that is not about the request still is not an approval: with no yes after it, nothing is allowed', async () => {
    const asked = await open();
    conversation(say('go', 'm0'), ask(asked.question), ask('Should I also clean the old worktrees?'), say('what?', 'm1'));
    expect(await answer(asked)).toBe(true);
  });
});

describe('T-954: an answered request is off the waiting list', () => {
  test('after the user\'s yes (or no) the notice for it is gone from what the orchestrator and the sidebar hold', async () => {
    await policy.onPermission(h.paseo.api, agent('coder-1'), dir());
    expect(notices.pending('guess').filter(n => n.startsWith('[permission]')).length).toBe(1);
    waiting(dir());
    const asked = JSON.parse((await run({ member: 'coder-1', requestId: 'req_1' })).text!).asked as { ref: string; question: string };
    conversation(say('go', 'm0'), ask(asked.question), say('yes', 'm1'));
    expect((await run({ member: 'coder-1', answer: 'allow', ref: asked.ref, requestId: 'req_1' })).isError).toBeUndefined();
    expect(notices.pending('guess').filter(n => n.startsWith('[permission]'))).toEqual([]);
  });

  test('a request answered in Paseo or in the pane is off it too', async () => {
    await policy.onPermission(h.paseo.api, agent('coder-1'), dir());
    expect(notices.pending('guess').filter(n => n.startsWith('[permission]')).length).toBe(1);
    await policy.onResolved(agent('coder-1') as never, 'req_1', { behavior: 'allow', selectedActionId: 'once' } as never);
    expect(notices.pending('guess').filter(n => n.startsWith('[permission]'))).toEqual([]);
  });

  test('a notice of another request of the same member stays', async () => {
    await policy.onPermission(h.paseo.api, agent('coder-1'), dir());
    await policy.onPermission(h.paseo.api, agent('coder-1'), { id: 'req_2', provider: 'opencode', name: 'bash', kind: 'tool', input: { command: 'rm -rf build' }, actions: ALWAYS } as never);
    await policy.onResolved(agent('coder-1') as never, 'req_1', { behavior: 'allow', selectedActionId: 'once' } as never);
    expect(notices.pending('guess').filter(n => n.startsWith('[permission]')).map(n => /Request id: (\w+)/.exec(n)![1])).toEqual(['req_2']);
  });
});

describe('T-954 (review): two recorded questions, a no that is repeated, a group of reads', () => {
  const open2 = async () => {
    await policy.onPermission(h.paseo.api, agent('coder-1'), dir('req_1'));
    await policy.onPermission(h.paseo.api, agent('coder-1'), { id: 'req_2', provider: 'opencode', name: 'bash', kind: 'tool', input: { command: 'rm -rf build' }, actions: ALWAYS } as never);
    waiting(dir('req_1'), { id: 'req_2', provider: 'opencode', name: 'bash', kind: 'tool', input: { command: 'rm -rf build' }, actions: ALWAYS });
    const first = JSON.parse((await run({ member: 'coder-1', requestId: 'req_1' })).text!).asked as { ref: string; question: string };
    const second = JSON.parse((await run({ member: 'coder-1', requestId: 'req_2' })).text!).asked as { ref: string; question: string };
    return { first, second };
  };

  test('a yes after the second question answers the second only, not the first', async () => {
    const { first, second } = await open2();
    conversation(say('go', 'm0'), ask(first.question), ask(second.question), say('yes', 'm1'));
    expect((await run({ member: 'coder-1', answer: 'allow', ref: first.ref, requestId: 'req_1' })).isError).toBe(true);
    expect(h.paseo.permissionResponses).toEqual([]);
    expect((await run({ member: 'coder-1', answer: 'allow', ref: second.ref, requestId: 'req_2' })).isError).toBeUndefined();
  });

  test('the first question put again after the second: a yes after it answers the first', async () => {
    const { first, second } = await open2();
    conversation(say('go', 'm0'), ask(first.question), ask(second.question), ask(first.question), say('yes', 'm1'));
    expect((await run({ member: 'coder-1', answer: 'allow', ref: first.ref, requestId: 'req_1' })).isError).toBeUndefined();
    expect((await run({ member: 'coder-1', answer: 'allow', ref: second.ref, requestId: 'req_2' })).isError).toBe(true);
  });

  test('a no stays a no when the same question is put again before the yes', async () => {
    const asked = await open();
    conversation(say('go', 'm0'), ask(asked.question), say('no', 'm1'), ask(asked.question), say('yes', 'm2'));
    expect(await answer(asked)).toBe(true);
    expect(h.paseo.permissionResponses).toEqual([]);
  });

  test('a group of reads: a host answer to one of two leaves the notice, the last one removes it', async () => {
    const read = (id: string) => ({ id, provider: 'opencode', name: 'slack_slack_read_channel', kind: 'tool', mcp: { server: 'slack', tool: 'slack_read_channel' }, title: 'Read #eng' }) as never;
    const comm = hookAgent({ id: 'a-comm', provider: 'opencode-team', metadata: { team: { id: 'Guess', label: 'comm' } } });
    await policy.onPermission(h.paseo.api, comm, read('r1'));
    await policy.onPermission(h.paseo.api, comm, read('r2'));
    const held = () => notices.pending('guess').filter(n => n.startsWith('[permission]')).length;
    expect(held()).toBe(1);
    await policy.onResolved(comm as never, 'r1', { behavior: 'deny', message: 'no' } as never);
    expect(held()).toBe(1);
    await policy.onResolved(comm as never, 'r2', { behavior: 'deny', message: 'no' } as never);
    expect(held()).toBe(0);
  });

  test('a post answered by team_permission leaves the notice of a read of the same member; a later host answer to the read removes it', async () => {
    const read = { id: 'r1', provider: 'opencode', name: 'slack_slack_read_channel', kind: 'tool', mcp: { server: 'slack', tool: 'slack_read_channel' }, title: 'Read #eng' } as never;
    const coder = hookAgent({ id: 'a-comm', provider: 'opencode-team', metadata: { team: { id: 'Guess', label: 'comm' } } });
    await policy.onPermission(h.paseo.api, coder, { id: 'req_1', provider: 'opencode', name: 'slack_slack_post_message', kind: 'tool', mcp: { server: 'slack', tool: 'slack_post_message' }, title: 'Post to #eng' } as never);
    await policy.onPermission(h.paseo.api, coder, read);
    const held = () => notices.pending('guess').filter(n => n.startsWith('[permission]')).length;
    expect(held()).toBe(2);
    policy.release('guess', 'comm', ['req_1']);
    expect(held()).toBe(1);
    await policy.onResolved(coder as never, 'r1', { behavior: 'deny', message: 'no' } as never);
    expect(held()).toBe(0);
  });

  test('a partly delivered answer for a group of reads leaves its notice; the answer for the rest removes it', async () => {
    const read = (id: string) => ({ id, provider: 'opencode', name: 'slack_slack_read_channel', kind: 'tool', mcp: { server: 'slack', tool: 'slack_read_channel' }, title: 'Read #eng' }) as never;
    const comm = hookAgent({ id: 'a-comm', provider: 'opencode-team', metadata: { team: { id: 'Guess', label: 'comm' } } });
    await policy.onPermission(h.paseo.api, comm, read('r1'));
    await policy.onPermission(h.paseo.api, comm, read('r2'));
    const held = () => notices.pending('guess').filter(n => n.startsWith('[permission]')).length;
    policy.release('guess', 'comm', ['r1']);
    expect(held()).toBe(1);
    policy.release('guess', 'comm', ['r2']);
    expect(held()).toBe(0);
  });

  test('a group of reads: the notice, which names no request id, is gone once the host or the user answered', async () => {
    const read = (id: string) => ({ id, provider: 'opencode', name: 'slack_slack_read_channel', kind: 'tool', mcp: { server: 'slack', tool: 'slack_read_channel' }, title: 'Read #eng' }) as never;
    const comm = hookAgent({ id: 'a-comm', provider: 'opencode-team', metadata: { team: { id: 'Guess', label: 'comm' } } });
    await policy.onPermission(h.paseo.api, comm, read('r1'));
    expect(notices.pending('guess').filter(n => n.startsWith('[permission]')).length).toBe(1);
    await policy.onResolved(comm as never, 'r1', { behavior: 'deny', message: 'no' } as never);
    expect(notices.pending('guess').filter(n => n.startsWith('[permission]'))).toEqual([]);
  });
});
