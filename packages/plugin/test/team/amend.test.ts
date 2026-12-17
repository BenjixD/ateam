import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { BUILTIN_TEMPLATES } from '../../server/teams/builtin';
import { buildCharter } from '../../server/teams';
import { amendCharter, type Change } from '../../server/teams/amend';
import { parseTemplate } from '../../server/teams/format';
import { explicitAmendment } from '../../server/team/explicit';
import { TeamStore } from '../../server/team/store';
import { amendTeamTool } from '../../server/team/tools';
import type { Charter, Team } from '../../server/projects';
import { fakePaseo, hookAgent } from '../helpers/fakes';

const charterOf = (file = 'full-team.md'): Charter => buildCharter(parseTemplate(BUILTIN_TEMPLATES[file]).template!);
const roster = (...labels: string[]) => new Set(['orchestrator', ...labels]);
const ids = (charter: Charter) => charter.members.map(m => m.id);
const known = (charter: Charter) => new Map(charter.members.map(m => [m.id, m.kind] as [string, string | undefined]));

describe('amendCharter', () => {
  test('adds a planned member, guessing its kind from the id and the agent from the model', () => {
    const charter = charterOf();
    const out = amendCharter(charter, roster(), [{ op: 'add', id: 'reviewer-gpt', role: 'Second opinion', model: 'openai/gpt-5.6', checks: ['coder-1'] }]);
    expect(out).toMatchObject({ added: ['reviewer-gpt'], summary: ['added reviewer-gpt (Second opinion, openai/gpt-5.6)'] });
    expect(charter.members.find(m => m.id === 'reviewer-gpt')).toMatchObject({ kind: 'reviewer', agent: 'opencode', model: 'openai/gpt-5.6', state: 'planned', start: 'now', checks: ['coder-1'], worktree: false });
  });

  test('refuses a bad or taken id, no role, an unknown link, a model the agent cannot run, two changes of one member', () => {
    const run = (change: Change) => () => amendCharter(charterOf(), roster('coder-1'), [change]);
    expect(run({ op: 'add', id: 'coder-1', role: 'x' })).toThrow('already on the team');
    expect(run({ op: 'add', id: 'Bad Id', role: 'x' })).toThrow('not a usable member id');
    expect(run({ op: 'add', id: 'helper-9', role: 'x' })).toThrow('not a usable member id');
    expect(run({ op: 'add', id: 'helper' })).toThrow('give its role');
    expect(run({ op: 'add', id: 'helper', role: 'x', checks: ['ghost'] })).toThrow('ghost is not');
    expect(run({ op: 'add', id: 'helper', role: 'x', agent: 'claude', model: 'openai/gpt-5.6' })).toThrow("agent claude can't run");
    expect(run({ op: 'add', id: 'helper', role: 'x', kind: 'boss' })).toThrow('must be one of');
    expect(() => amendCharter(charterOf(), roster(), [{ op: 'add', id: 'a', role: 'x' }, { op: 'add', id: 'a', role: 'y' }])).toThrow('appears twice');
    expect(() => amendCharter(charterOf(), roster(), [])).toThrow('No changes');
    expect(() => amendCharter(charterOf(), roster(), Array.from({ length: 7 }, (_, i) => ({ op: 'add' as const, id: `h${'abcdefg'[i]}`, role: 'x' })))).toThrow('At most 6');
  });

  test('removes a member without an agent and drops the links to it; one with an agent must be retired first', () => {
    const charter = charterOf();
    const linked = charter.members.filter(m => m.checks.includes('coder-1') || m.talksTo?.includes('coder-1')).map(m => m.id);
    expect(linked.length).toBeGreaterThan(0);
    expect(() => amendCharter(charter, roster('coder-1'), [{ op: 'remove', id: 'coder-1' }])).toThrow('Retire it first');
    const out = amendCharter(charter, roster(), [{ op: 'remove', id: 'coder-1' }]);
    expect(out.removed).toEqual(['coder-1']);
    expect(ids(charter)).not.toContain('coder-1');
    for (const m of charter.members) expect([...m.checks, ...(m.talksTo ?? [])]).not.toContain('coder-1');
    expect(() => amendCharter(charter, roster(), [{ op: 'remove', id: 'nobody' }])).toThrow('no member "nobody"');
  });

  test('change edits a member that has not started; a running one only takes soft fields, a model needs replace', () => {
    const charter = charterOf();
    amendCharter(charter, roster(), [{ op: 'change', id: 'coder-1', model: 'claude-opus-5-5', worktree: false }]);
    expect(charter.members.find(m => m.id === 'coder-1')).toMatchObject({ model: 'claude-opus-5-5', worktree: false });
    expect(() => amendCharter(charter, roster('coder-1'), [{ op: 'change', id: 'coder-1', model: 'claude-sonnet-5-5' }])).toThrow('Use replace');
    const out = amendCharter(charter, roster('coder-1'), [{ op: 'change', id: 'coder-1', role: 'Builds the parser' }]);
    expect(out.changed).toEqual(['coder-1']);
    expect(charter.members.find(m => m.id === 'coder-1')!.role).toBe('Builds the parser');
  });

  test('a retired member can be replaced or have its model changed through replace; no message points to an option that refuses', () => {
    const charter = charterOf();
    const retired = charter.members.find(m => m.id === 'reviewer-1')!;
    retired.state = 'retired';
    expect(() => amendCharter(structuredClone(charter), roster(), [{ op: 'change', id: 'reviewer-1', model: 'openai/gpt-5.6' }])).toThrow('Use replace');
    const out = amendCharter(charter, roster(), [{ op: 'replace', id: 'reviewer-1', model: 'openai/gpt-5.6' }]);
    expect(out.replace).toEqual(['reviewer-1']);
    expect(retired).toMatchObject({ model: 'openai/gpt-5.6', agent: 'opencode', state: 'retired' });
    // what replace refuses is not suggested by change
    expect(() => amendCharter(structuredClone(charter), roster(), [{ op: 'change', id: 'reviewer-1', worktree: true }])).toThrow(/retire it if it is running, remove it, and add it again/);
    expect(() => amendCharter(structuredClone(charter), roster(), [{ op: 'replace', id: 'coder-1', model: 'x' }])).toThrow('Use change to set its model, then launch_member');
    charter.members.find(m => m.id === 'coder-1')!.state = 'active';
    expect(() => amendCharter(structuredClone(charter), roster(), [{ op: 'replace', id: 'coder-1', model: 'x' }])).toThrow('Start it with launch_member');
  });

  test('replace swaps the model of a member that has an agent, switching the agent when the model needs it, and queues the restart', () => {
    const charter = charterOf();
    charter.members.find(m => m.id === 'reviewer-1')!.agent = 'claude';
    const out = amendCharter(charter, roster('reviewer-1'), [{ op: 'replace', id: 'reviewer-1', model: 'openai/gpt-5.6' }]);
    expect(out.replace).toEqual(['reviewer-1']);
    expect(charter.members.find(m => m.id === 'reviewer-1')).toMatchObject({ model: 'openai/gpt-5.6', agent: 'opencode' });
    expect(out.summary[0]).toContain('→ openai/gpt-5.6');
    expect(() => amendCharter(charter, roster(), [{ op: 'replace', id: 'reviewer-1', model: 'x' }])).toThrow('no agent on the team');
    expect(() => amendCharter(charter, roster('reviewer-1'), [{ op: 'replace', id: 'reviewer-1', worktree: true }])).toThrow('worktree stays');
  });

  test('nothing about the approval mode, outside posting or destinations can be changed', () => {
    const charter = charterOf();
    const before = { approval: charter.approval, external: charter.external, externalTools: charter.externalTools, destinations: charter.destinations };
    amendCharter(charter, roster(), [{ op: 'add', id: 'poster', role: 'Posts', kind: 'communicator' }]);
    expect({ approval: charter.approval, external: charter.external, externalTools: charter.externalTools, destinations: charter.destinations }).toEqual(before);
  });
});

describe('explicitAmendment', () => {
  const charter = charterOf();
  const ask = (text: string, ...changes: Change[]) => explicitAmendment(text, changes, known(charter));

  test('an add that names the role and its model, a replace that names the member, a remove that says so', () => {
    expect(ask('Add a reviewer on gpt 5.6 openrouter', { op: 'add', id: 'reviewer-gpt', role: 'r', model: 'openrouter/openai/gpt-5.6' }).ok).toBe(true);
    expect(ask('Replace reviewer with opus please', { op: 'replace', id: 'reviewer', model: 'claude-opus-5-5' }).ok).toBe(true);
    expect(ask('reviewer is dead, replace it with a gpt 5.6 one', { op: 'replace', id: 'reviewer', model: 'openai/gpt-5.6' }).ok).toBe(true);
    expect(ask('Remove coder-2 from the team', { op: 'remove', id: 'coder-2' }).ok).toBe(true);
    expect(ask('Add a communicator to post the PR comment', { op: 'add', id: 'communicator', role: 'Posts', kind: 'communicator' }).ok).toBe(true);
  });

  test('is not explicit: a question, a negation, a model the message does not name, a member it does not mention, no verb', () => {
    const add: Change = { op: 'add', id: 'reviewer-gpt', role: 'r', model: 'openai/gpt-5.6' };
    expect(ask('Should I add a reviewer on gpt 5.6?', add).ok).toBe(false);
    expect(ask('Do not add a reviewer on gpt 5.6', add).ok).toBe(false);
    expect(ask('Add a reviewer', add)).toMatchObject({ ok: false, reason: expect.stringContaining('gpt') });
    expect(ask('Add a reviewer on gpt 5.6', { op: 'add', id: 'communicator', role: 'r' }).ok).toBe(false);
    expect(ask('The reviewer looks fine', { op: 'replace', id: 'reviewer', model: 'claude-opus-5-5' }).ok).toBe(false);
    expect(ask('No, replace reviewer with opus', { op: 'replace', id: 'reviewer', model: 'claude-opus-5-5' }).ok).toBe(false);
    expect(ask('Add two reviewers', { op: 'add', id: 'reviewer-a', role: 'r' }, { op: 'add', id: 'reviewer-b', role: 'r' }, { op: 'add', id: 'reviewer-c', role: 'r' }).ok).toBe(false);
    expect(ask('[team approval] add a reviewer', { op: 'add', id: 'reviewer-a', role: 'r' }).ok).toBe(false);
  });
});

describe('amend_team', () => {
  let root: string;
  let store: TeamStore;
  let replaced: Array<{ label: string; why: string }>;
  const stored = (extra: Partial<Team['charter'] & object> = {}): Team => ({
    id: 'big-change', name: 'Big change', workspaceId: 'wks_1', directory: '/repo', serverId: 'srv_1', createdAt: 'now',
    members: [
      { label: 'orchestrator', serverId: 'srv_1', agentId: 'o1', provider: 'opencode', addedAt: 'now' },
      { label: 'reviewer', serverId: 'srv_1', agentId: 'r1', provider: 'opencode', addedAt: 'now' },
    ],
    charter: (() => { const c = { ...charterOf('solo-review.md'), approvedBy: 'm-approved', ...extra }; c.members.find(m => m.id === 'reviewer')!.state = 'active'; return c; })(),
  });

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'agent-teams-amend-'));
    store = new TeamStore(join(root, 'teams'));
    store.save(stored());
    replaced = [];
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const call = (changes: Change[], conversation: Array<{ type: string; text: string; messageId?: string }>, options: { label?: string; implied?: boolean; why?: string } = {}) => {
    const tool = amendTeamTool(store, {
      replace: async (_paseo, _team, label, why) => { replaced.push({ label, why }); return { agentId: 'r2', message: `${label} was replaced with a new worker (agent r2).` }; },
      impliedApproval: async () => options.implied ?? true,
    }, undefined, () => new Date('2026-12-16T10:00:00Z'));
    const paseo = fakePaseo('srv_1');
    paseo.addAgent('o1').timeline = conversation;
    const label = options.label ?? 'orchestrator';
    return tool.execute({ changes, ...(options.why ? { why: options.why } : {}) } as never, { agent: hookAgent({ id: label === 'orchestrator' ? 'o1' : 'r1', metadata: { team: { project: 'Big change', label } } }), paseo: paseo.api, signal: new AbortController().signal });
  };
  const charter = () => store.get('big-change')!.charter!;
  const approved = [{ type: 'user_message', text: 'Start solo-review', messageId: 'm-approved' }];

  test('an explicit request adds a member: one call, recorded with the message id, nothing else touched', async () => {
    const result = await call([{ op: 'add', id: 'communicator', role: 'Posts the PR comment', kind: 'communicator' }], [...approved, { type: 'user_message', text: 'Add a communicator to post the PR comment', messageId: 'm-2' }]);
    expect(result.isError).toBeUndefined();
    expect(result.text).toContain('Launch communicator now with launch_member');
    expect(ids(charter())).toEqual(['coder', 'reviewer', 'communicator']);
    expect(charter().members.find(m => m.id === 'reviewer')!.state).toBe('active');
    expect(charter().approvedBy).toBe('m-2');
    expect(charter().changes!.at(-1)).toContain('added communicator');
    expect(charter().changes!.at(-1)).toContain('on the user\'s own request (message m-2)');
    expect(readFileSync(store.teamFilePath('big-change'), 'utf8')).toContain('communicator');
  });

  test('without an explicit request it asks for a proposal; after the proposal and a yes it passes', async () => {
    const change: Change[] = [{ op: 'add', id: 'communicator', role: 'Posts', kind: 'communicator' }];
    const early = await call(change, [...approved, { type: 'user_message', text: 'we need to post a comment somewhere', messageId: 'm-2' }]);
    expect(early).toMatchObject({ isError: true, text: expect.stringContaining('Not amended') });
    expect(early.text).toContain('has not been asked yet');
    expect(ids(charter())).not.toContain('communicator');
    const proposed = [...approved, { type: 'user_message', text: 'we need to post a comment somewhere', messageId: 'm-2' }, { type: 'assistant_message', text: 'I would add a communicator that posts it. OK?' }, { type: 'user_message', text: 'yes', messageId: 'm-3' }];
    expect((await call(change, proposed)).isError).toBeUndefined();
    expect(charter().approvedBy).toBe('m-3');
    expect(charter().changes!.at(-1)).toContain('with the user\'s yes (message m-3)');
  });

  test('a message approves once: the same request or yes cannot approve a second change', async () => {
    const conversation = [...approved, { type: 'user_message', text: 'Add a communicator please', messageId: 'm-2' }];
    expect((await call([{ op: 'add', id: 'communicator', role: 'Posts', kind: 'communicator' }], conversation)).isError).toBeUndefined();
    const again = await call([{ op: 'add', id: 'communicator-b', role: 'Posts', kind: 'communicator' }], conversation);
    expect(again.isError).toBe(true);
    expect(ids(charter())).not.toContain('communicator-b');
  });

  test('the request that approved the team does not approve an amendment, and a proposal from before the last approval does not count', async () => {
    store.update('big-change', t => { t.charter!.approvedBy = 'm-1'; });
    const change: Change[] = [{ op: 'add', id: 'reviewer-gpt', role: 'r' }];
    const result = await call(change, [{ type: 'user_message', text: 'Start a team with a reviewer-gpt', messageId: 'm-1' }]);
    expect(result.isError).toBe(true);
    const stale = [{ type: 'assistant_message', text: 'I propose a reviewer-gpt. OK?' }, { type: 'user_message', text: 'yes', messageId: 'm-1' }, { type: 'assistant_message', text: 'Team is up.' }, { type: 'user_message', text: 'thanks, yes', messageId: 'm-9' }];
    expect((await call(change, stale)).isError).toBe(true);
  });

  test('replacing a dead member with another model changes the charter, swaps the agent, and keeps the rest', async () => {
    const result = await call([{ op: 'replace', id: 'reviewer', model: 'openai/gpt-5.6' }], [...approved, { type: 'user_message', text: 'The reviewer is dead; replace it with a gpt 5.6 one', messageId: 'm-2' }], { why: 'reviewer stopped responding' });
    expect(result.isError).toBeUndefined();
    expect(replaced).toEqual([{ label: 'reviewer', why: expect.stringContaining('reviewer stopped responding') }]);
    expect(result.text).toContain('reviewer was replaced with a new worker');
    expect(charter().members.find(m => m.id === 'reviewer')).toMatchObject({ model: 'openai/gpt-5.6', agent: 'opencode' });
    expect(ids(charter())).toEqual(['coder', 'reviewer']);
  });

  test('replacing or changing a member is operations: no message of the user is needed; adding one still is', async () => {
    const result = await call([{ op: 'replace', id: 'reviewer', model: 'openai/gpt-5.6' }], approved, { why: 'reviewer never started' });
    expect(result.isError).toBeUndefined();
    expect(replaced).toHaveLength(1);
    expect(charter().changes!.at(-1)).toContain('by the orchestrator (operational)');
    expect(charter().approvedBy).toBe('m-approved');
    const add = await call([{ op: 'add', id: 'communicator', role: 'Posts', kind: 'communicator' }], approved);
    expect(add).toMatchObject({ isError: true, text: expect.stringContaining('Not amended') });
  });

  test('a replacement that fails is reported, and the charter keeps the new model for the next launch', async () => {
    const tool = amendTeamTool(store, { replace: async () => { throw new Error('openai/gpt-5.6 is not a model'); } });
    const paseo = fakePaseo('srv_1');
    paseo.addAgent('o1').timeline = [...approved, { type: 'user_message', text: 'Replace reviewer with a gpt 5.6 one', messageId: 'm-2' }];
    const result = await tool.execute({ changes: [{ op: 'replace', id: 'reviewer', model: 'openai/gpt-5.6' }] } as never, { agent: hookAgent({ id: 'o1', metadata: { team: { project: 'Big change', label: 'orchestrator' } } }), paseo: paseo.api, signal: new AbortController().signal });
    expect(result.text).toContain('reviewer could not be replaced: openai/gpt-5.6 is not a model');
    expect(charter().members.find(m => m.id === 'reviewer')!.model).toBe('openai/gpt-5.6');
  });

  test('a change that cannot be made is refused before the user is involved, and nothing is recorded', async () => {
    const result = await call([{ op: 'remove', id: 'reviewer' }], [...approved, { type: 'user_message', text: 'Remove the reviewer', messageId: 'm-2' }]);
    expect(result).toMatchObject({ isError: true, text: expect.stringContaining('Retire it first') });
    expect(charter().changes).toBeUndefined();
    expect(charter().approvedBy).toBe('m-approved');
  });

  test('only the orchestrator, and only once there is a charter; impliedApproval off needs the yes', async () => {
    const change: Change[] = [{ op: 'add', id: 'communicator', role: 'Posts', kind: 'communicator' }];
    const conversation = [...approved, { type: 'user_message', text: 'Add a communicator please', messageId: 'm-2' }];
    expect(await call(change, conversation, { label: 'reviewer' })).toMatchObject({ isError: true, text: expect.stringContaining('Only the orchestrator') });
    expect((await call(change, conversation, { implied: false })).isError).toBe(true);
    store.update('big-change', t => { delete t.charter; });
    expect(await call(change, conversation)).toMatchObject({ isError: true, text: expect.stringContaining('no approved charter') });
  });
});
