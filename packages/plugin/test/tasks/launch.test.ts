import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { launchMember, launchMemberTool, memberProvider, withModel } from '../../server/team/launch';
import { hookAgent } from '../helpers/fakes';
import { makeRepo } from '../helpers/repo';
import { harness, member, type Harness } from '../helpers/tasks';

let h: Harness;
afterEach(() => h?.cleanup());

const run = (label: string, input: Record<string, unknown>) => {
  const tool = launchMemberTool({ store: h.store, tasks: h.service, recordedWithinMs: 20, sleep: async () => {} });
  const agent = hookAgent({ id: `a-${label}`, metadata: { team: { project: 'Guess', label } } });
  return tool.execute(tool.input.parse(input), { agent, paseo: h.paseo.api, signal: new AbortController().signal });
};

describe('launch_member with a worktree', () => {
  let root = '';
  afterEach(() => { if (root) rmSync(root, { recursive: true, force: true }); });

  async function setup(members = [member('coder', { role: 'codes', worktree: true, state: 'planned' })]) {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'agent-teams-launch-')));
    const r = makeRepo(root);
    h = harness([], members);
    h.paseo.worktreeRoot = r.worktrees;
    h.paseo.workspaces.set('wks_1', { id: 'wks_1', name: 'Guess', directory: r.repo, metadata: {} });
    const team = h.store.get('guess')!;
    team.directory = r.repo;
    h.store.save(team);
    return r;
  }

  test('a member with worktree: yes gets a Paseo worktree workspace on feat/<label>, and its agent is created in it', async () => {
    const r = await setup();
    const result = await run('orchestrator', { member: 'coder' });
    expect(result.isError).toBeUndefined();
    const [workspace] = h.paseo.calls.workspaceCreate as any[];
    expect(workspace).toMatchObject({ source: { kind: 'worktree', cwd: r.repo, action: 'branch-off', branchName: 'feat/coder', worktreeSlug: 'coder' } });
    const [call] = h.paseo.calls.agentCreate as any[];
    expect(call.workspaceId).toBe('wks_2');
    expect(call.prompt).toContain(`You work in your own git worktree ${join(r.worktrees, 'coder')} on the branch feat/coder`);
    expect(JSON.parse(result.text!)).toMatchObject({ label: 'coder', worktree: { branch: 'feat/coder', workspaceId: 'wks_2' } });
  });

  test('worktree: true in the call gives one to a member the charter did not ask for; false takes it away', async () => {
    await setup([member('coder', { state: 'planned' }), member('tester', { worktree: true, state: 'planned' })]);
    await run('orchestrator', { member: 'coder', worktree: true });
    await run('orchestrator', { member: 'tester', worktree: false });
    const calls = h.paseo.calls.agentCreate as any[];
    expect(calls.map(c => c.workspaceId)).toEqual(['wks_2', 'wks_1']);
  });

  test('a directory that is not a git repository fails with the reason, and no agent is created', async () => {
    await setup();
    const team = h.store.get('guess')!;
    team.directory = root;
    h.store.save(team);
    const result = await run('orchestrator', { member: 'coder' });
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/not in a git repository/);
    expect(h.paseo.calls.agentCreate).toEqual([]);
  });

  test('an agent that cannot be created takes its worktree workspace back', async () => {
    await setup();
    const real = h.paseo.api.workspaces.ref.bind(h.paseo.api.workspaces);
    h.paseo.api.workspaces.ref = ((id: string) => {
      const ref = real(id);
      return id === 'wks_1' ? ref : { ...ref, agents: { create: async () => { throw new Error('no such provider'); } } };
    }) as never;
    const result = await run('orchestrator', { member: 'coder' });
    expect(result).toMatchObject({ isError: true });
    expect(h.paseo.calls.workspaceArchive).toEqual(['wks_2']);
  });

  test('a retired member is not launched again: resume_member brings it back', async () => {
    h = harness([], [member('coder', { state: 'retired', resume: { serverId: 'srv_1', agentId: 'a1', retiredAt: 'now', branch: 'feat/coder' } })]);
    expect((await run('orchestrator', { member: 'coder' })).text).toMatch(/resume_member.*session and branch/);
  });
});

describe('launch_member', () => {
  test('creates the charter member in the team workspace with its provider, model and brief', async () => {
    h = harness([], [member('p1', { role: 'plays the guess', agent: 'claude', model: 'claude-sonnet-5-5', context: 'Pick a number.', state: 'planned' })]);
    const result = await run('orchestrator', { member: 'p1', brief: 'Max is 100.' });
    expect(result.isError).toBeUndefined();
    const [call] = h.paseo.calls.agentCreate as any[];
    expect(call).toMatchObject({ workspaceId: 'wks_1', title: 'p1: Max is 100', config: { provider: 'claude/claude-sonnet-5-5' }, metadata: { team: { project: 'guess', label: 'p1' } } });
    expect(call.prompt).toContain('You are p1 on Guess: plays the guess.');
    expect(call.prompt).toContain('Pick a number.');
    expect(call.prompt).toContain('Max is 100.');
    expect(call.prompt).not.toContain('{{');
  });

  test('its name says what its brief says: a briefFile (which wins over brief) is read, and an unreadable one is still an error', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agent-teams-brief-'));
    try {
      writeFileSync(join(dir, 'brief.md'), '# Rename the agents\nlong text follows\n');
      h = harness([], [member('p1', { role: 'plays the guess', state: 'planned' }), member('p2', { role: 'watches', state: 'planned' })]);
      expect((await run('orchestrator', { member: 'p1', briefFile: join(dir, 'brief.md'), brief: 'ignored' })).isError).toBeUndefined();
      expect((h.paseo.calls.agentCreate as any[])[0].title).toBe('p1: Rename the agents');
      expect((await run('orchestrator', { member: 'p2', briefFile: join(dir, 'missing.md') })).isError).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('only the orchestrator, only charter members, only once', async () => {
    h = harness(['p1'], [member('p1'), member('p2', { state: 'planned' })]);
    expect((await run('p1', { member: 'p2' })).text).toContain('Only the orchestrator');
    expect((await run('orchestrator', { member: 'zzz' })).text).toContain('Unknown team member');
    expect((await run('orchestrator', { member: 'p1' })).text).toContain('already on the team');
  });

  test('needs an approved charter', async () => {
    h = harness([]);
    expect((await run('orchestrator', { member: 'p1' })).text).toContain('approve_team');
  });

  test('the provider is the charter member\'s, else the orchestrator\'s, with a default worker model', () => {
    expect(memberProvider(member('a'), 'opencode-team/anthropic/claude-opus-5-5')).toBe('opencode/anthropic/claude-sonnet-5-5');
    expect(memberProvider(member('a', { agent: 'codex' }), 'opencode')).toBe('codex');
    expect(memberProvider(member('a', { model: 'x/y' }), 'claude-team')).toBe('claude/x/y');
  });

  test('a provider with no model of ours gets the first current model Paseo lists', async () => {
    h = harness([]);
    expect(await withModel(h.paseo.api, 'codex')).toBe('codex/gpt-1');
    expect(await withModel(h.paseo.api, 'opencode/a/b')).toBe('opencode/a/b');
    await expect(withModel(h.paseo.api, 'claude')).rejects.toThrow(/give the member a model/);
  });

  test('waits until the member is on the roster, so a task_send right after finds it', async () => {
    h = harness([], [member('p1', { state: 'planned' })]);
    let polls = 0;
    const real = h.store.get.bind(h.store);
    h.store.get = (id: string) => {
      const team = real(id)!;
      if (++polls > 3) team.members.push({ label: 'p1', serverId: 'srv_1', agentId: 'agent-1', provider: 'opencode', addedAt: 'now' });
      return team;
    };
    const out = await launchMember(h.paseo.api, { store: h.store, tasks: h.service, sleep: async () => {} }, real('guess')!, { member: 'p1' });
    expect(out.agentId).toBe('agent-1');
    expect(polls).toBeGreaterThan(3);
  });
});
