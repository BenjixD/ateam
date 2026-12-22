import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { worktreeProblems } from '../../server/worktrees';
import { launchMember, launchMemberTool, memberProvider, withModel } from '../../server/team/launch';
import { hookAgent } from '../helpers/fakes';
import { git, makeRepo } from '../helpers/repo';
import { harness, member, type Harness } from '../helpers/tasks';

let h: Harness;
afterEach(() => h?.cleanup());

const run = (label: string, input: Record<string, unknown>) => {
  const tool = launchMemberTool({ store: h.store, tasks: h.service, recordedWithinMs: 20, sleep: async () => {} });
  const agent = hookAgent({ id: `a-${label}`, metadata: { team: { id: 'Guess', label } } });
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

  test('branch continues an existing branch: it is checked out in the worktree, and the member is told it is existing work', async () => {
    const r = await setup([member('coder', { role: 'codes', state: 'planned' })]);
    git(r.repo, 'branch', 'fix/login');
    const result = await run('orchestrator', { member: 'coder', branch: 'fix/login' });
    expect(result.isError).toBeUndefined();
    const [workspace] = h.paseo.calls.workspaceCreate as any[];
    expect(workspace).toMatchObject({ source: { kind: 'worktree', cwd: r.repo, action: 'checkout', refName: 'fix/login', worktreeSlug: 'coder' } });
    const [call] = h.paseo.calls.agentCreate as any[];
    expect(call.prompt).toContain('on the branch fix/login');
    expect(call.prompt).toContain('fix/login is existing work you continue');
    expect(JSON.parse(result.text!)).toMatchObject({ worktree: { branch: 'fix/login' } });
  });

  test('branch is refused with worktree: false, and for the default branch; no agent is created', async () => {
    await setup();
    expect((await run('orchestrator', { member: 'coder', branch: 'fix/login', worktree: false })).text).toMatch(/branch needs coder in its own worktree/);
    expect((await run('orchestrator', { member: 'coder', branch: 'main' })).text).toMatch(/default branch/);
    expect(h.paseo.calls.agentCreate).toHaveLength(0);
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

  describe('the repository comes from the charter', () => {
    const withTeamFolder = async (members: Parameters<typeof setup>[0], repoOf: (r: Awaited<ReturnType<typeof setup>>) => { charter?: string }) => {
      const r = await setup(members);
      const folder = join(root, 'team-folder');
      mkdirSync(folder);
      const team = h.store.get('guess')!;
      team.directory = folder;
      team.charter!.repo = repoOf(r).charter;
      h.store.save(team);
      return { r, folder };
    };

    test('a team folder that is not a repository still gets worktrees from the charter repo', async () => {
      const { r } = await withTeamFolder([member('coder', { worktree: true, state: 'planned' })], r => ({ charter: r.repo }));
      const result = await run('orchestrator', { member: 'coder' });
      expect(result.isError).toBeUndefined();
      expect((h.paseo.calls.workspaceCreate as any[])[0]).toMatchObject({ source: { kind: 'worktree', cwd: r.repo, branchName: 'feat/coder' } });
      expect(JSON.parse(result.text!).worktree.repo).toBe(r.repo);
    });

    test('a member\'s own repo beats the charter\'s', async () => {
      const { r } = await withTeamFolder([member('a', { worktree: true, state: 'planned' }), member('b', { worktree: true, state: 'planned' })], () => ({ charter: undefined }));
      const second = join(root, 'second');
      mkdirSync(second);
      const other = makeRepo(second);
      const team = h.store.get('guess')!;
      team.charter!.repo = r.repo;
      team.charter!.members[1].repo = other.repo;
      h.store.save(team);
      h.paseo.worktreeRoot = r.worktrees;
      await run('orchestrator', { member: 'a' });
      await run('orchestrator', { member: 'b' });
      expect((h.paseo.calls.workspaceCreate as any[]).map(c => c.source.cwd)).toEqual([r.repo, other.repo]);
    });

    test('with no repo anywhere the failure says what to set, and a tool argument cannot name one', async () => {
      await withTeamFolder([member('coder', { worktree: true, state: 'planned' })], () => ({ charter: undefined }));
      const result = await run('orchestrator', { member: 'coder' });
      expect(result.isError).toBe(true);
      expect(result.text).toMatch(/not in a git repository/);
      expect(result.text).toMatch(/repo: <path>/);
      expect((launchMemberTool({ store: h.store, tasks: h.service }).input as unknown as { shape: object }).shape).not.toHaveProperty('repo');
    });

    test('worktreeProblems names every worktree member that could not launch, before anything is made', async () => {
      const { r, folder } = await withTeamFolder([member('a', { worktree: true }), member('b', { worktree: true }), member('c', {}), member('d', { worktree: true })], r => ({ charter: r.repo }));
      const charter = h.store.get('guess')!.charter!;
      charter.members[1].repo = join(root, 'nope');
      charter.members[3].repo = r.repo;
      const problems = await worktreeProblems(charter, { teamDirectory: folder, teamName: 'Guess' });
      expect(problems).toHaveLength(1);
      expect(problems[0]).toMatch(/^b: .*does not exist/);
    });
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
    h = harness([], [member('p1', { role: 'plays the guess', provider: 'claude', model: 'claude-sonnet-5-5', context: 'Pick a number.', state: 'planned' })]);
    const result = await run('orchestrator', { member: 'p1', brief: 'Max is 100.' });
    expect(result.isError).toBeUndefined();
    const [call] = h.paseo.calls.agentCreate as any[];
    expect(call).toMatchObject({ workspaceId: 'wks_1', title: 'p1: Max is 100', config: { provider: 'claude/claude-sonnet-5-5' }, metadata: { team: { id: 'guess', label: 'p1' } } });
    // Who it is, its charter brief and how it finishes a task are in its system prompt (buildTeamPrompt), so the first prompt does not say them again.
    expect(call.prompt).not.toContain('You are p1 on');
    expect(call.prompt).not.toContain('Pick a number.');
    expect(call.prompt).not.toContain('Finish every task');
    expect(call.prompt).toContain('Max is 100.');
    expect(call.prompt).not.toContain('{{');
  });

  describe('G19 C5: the first task rides in the launch', () => {
    const seen = () => (h.service as any).updates.unread('guess', 'p1');

    test('the task is in the member\'s first prompt with its id, the result has the id, nothing is queued after it, and it is not unread', async () => {
      h = harness([], [member('p1', { role: 'plays the guess', state: 'planned' })]);
      const result = await run('orchestrator', { member: 'p1', brief: 'Max is 100.', task: 'Guess the number, then report.' });
      expect(result.isError).toBeUndefined();
      const out = JSON.parse(result.text!);
      expect(out.taskId).toBe('T-1');
      const [call] = h.paseo.calls.agentCreate as any[];
      expect(call.prompt).toContain('Max is 100.');
      expect(call.prompt).toContain('[task T-1 from orchestrator] Guess the number, then report.');
      expect(call.prompt.indexOf('Max is 100.')).toBeLessThan(call.prompt.indexOf('[task T-1'));
      expect(h.paseo.sends).toEqual([]);
      expect(seen()).toEqual([]);
      const task = await h.call('orchestrator', 'task_get', { taskId: 'T-1' });
      expect(task.json).toMatchObject({ id: 'T-1', state: 'submitted' });
    });

    test('the task text reaches the member as stored: a placeholder in it is not filled in', async () => {
      h = harness([], [member('p1', { role: 'plays the guess', state: 'planned' })]);
      await run('orchestrator', { member: 'p1', brief: 'Max is 100.', task: 'Guess the number; keep {{label}} and {{role}} literal, in {{teamName}}.' });
      const prompt = (h.paseo.calls.agentCreate as any[])[0].prompt as string;
      expect(prompt).not.toContain('You are p1 on');
      expect(prompt).toContain('[task T-1 from orchestrator] Guess the number; keep {{label}} and {{role}} literal, in {{teamName}}.');
      expect((await h.call('orchestrator', 'task_get', { taskId: 'T-1' })).json.history?.[0]?.text ?? '').toContain('keep {{label}} and {{role}} literal');
    });

    test('a member launched with no task is as before: no task, no taskId', async () => {
      h = harness([], [member('p1', { state: 'planned' })]);
      const out = JSON.parse((await run('orchestrator', { member: 'p1', brief: 'Max is 100.' })).text!);
      expect(out.taskId).toBeUndefined();
      expect(((h.paseo.calls.agentCreate as any[])[0].prompt as string)).not.toContain('[task');
      expect((await h.call('orchestrator', 'task_list', {})).json.tasks ?? []).toEqual([]);
    });

    test('taskFile is read, and it may stand alone with no brief', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'agent-teams-tasks-'));
      try {
        writeFileSync(join(dir, 'task.md'), 'Guess the number.\nSecond line.');
        h = harness([], [member('p1', { role: 'plays the guess', state: 'planned' })]);
        expect((await run('orchestrator', { member: 'p1', taskFile: join(dir, 'task.md') })).isError).toBeUndefined();
        expect(((h.paseo.calls.agentCreate as any[])[0].prompt as string)).toContain('[task T-1 from orchestrator] Guess the number.\nSecond line.');
        expect((await run('orchestrator', { member: 'p1', taskFile: join(dir, 'missing.md') })).isError).toBe(true);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    test('a start that fails cancels the task, and a member already on the team is refused the task before one is made', async () => {
      h = harness(['p1'], [member('p1'), member('p2', { state: 'planned' })]);
      const refused = await run('orchestrator', { member: 'p1', task: 'again' });
      expect(refused.isError).toBe(true);
      expect(refused.text).toMatch(/already on the team.*task_send/);
      expect(h.service.store.list('guess')).toEqual([]);
      const real = h.paseo.api.workspaces.ref.bind(h.paseo.api.workspaces);
      h.paseo.api.workspaces.ref = ((id: string) => ({ ...real(id), agents: { create: async () => { throw new Error('no such provider'); } } })) as never;
      const failed = await run('orchestrator', { member: 'p2', task: 'work' });
      expect(failed.isError).toBe(true);
      expect(h.service.store.list('guess').map(t => t.status.state)).toEqual(['TASK_STATE_CANCELED']);
    });

    test('the task counts for the brief check: one that shares nothing with the project is refused and nothing starts', async () => {
      h = harness([], [member('p1', { state: 'planned' })]);
      const result = await run('orchestrator', { member: 'p1', task: 'Quarterly xylophone tuning for the zebra choir' });
      expect(result.isError).toBe(true);
      expect(h.paseo.calls.agentCreate).toEqual([]);
      expect(h.service.store.list('guess')).toEqual([]);
    });
  });

  test('its name says what its brief says: a briefFile (which wins over brief) is read, and an unreadable one is still an error', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agent-teams-brief-'));
    try {
      writeFileSync(join(dir, 'brief.md'), '# Rename the agents\nlong text about the guess game follows\n');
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
    expect(memberProvider(member('a', { provider: 'codex' }), 'opencode')).toBe('codex');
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

describe('launch_member: the brief must belong to the project or the team', () => {
  const tokyo = 'Plan my trip to Tokyo and book the flights';
  const orchestratorSays = (...turns: Array<{ type: string; text: string; messageId?: string }>) => { h.paseo.addAgent('a-orchestrator').timeline = turns; };

  test('a brief that shares a word with the team launches; one that shares none is refused and nothing starts', async () => {
    h = harness([], [member('p1', { role: 'plays the guess', state: 'planned' }), member('p2', { role: 'plays the guess', state: 'planned' })]);
    expect((await run('orchestrator', { member: 'p1', brief: 'Guess a number between 1 and 100' })).isError).toBeUndefined();
    const refused = await run('orchestrator', { member: 'p2', brief: tokyo });
    expect(refused).toMatchObject({ isError: true, text: expect.stringContaining('does not look like it belongs to this team') });
    expect(refused.text).toContain('unrelated: true');
    expect(h.paseo.calls.agentCreate as any[]).toHaveLength(1);
  });

  test('the project\'s goals count: a brief about a recorded goal launches', async () => {
    h = harness([], [member('p1', { role: 'plays the guess', state: 'planned' })]);
    h.store.update('guess', team => { team.project = { goals: [{ id: 'G1', text: 'Plan the Tokyo offsite' }], outcomes: [] }; });
    expect((await run('orchestrator', { member: 'p1', brief: tokyo })).isError).toBeUndefined();
  });

  test('unrelated: true needs the user\'s yes after the orchestrator named the member; a yes confirms once', async () => {
    h = harness([], [member('p1', { role: 'plays the guess', state: 'planned' }), member('p2', { role: 'plays the guess', state: 'planned' })]);
    orchestratorSays({ type: 'user_message', text: 'start the guess team', messageId: 'm1' });
    const unasked = await run('orchestrator', { member: 'p1', brief: tokyo, unrelated: true });
    expect(unasked).toMatchObject({ isError: true, text: expect.stringContaining("needs the user's yes") });
    expect(unasked.text).toContain('launch_member with unrelated: true');

    orchestratorSays(
      { type: 'user_message', text: 'start the guess team', messageId: 'm1' },
      { type: 'assistant_message', text: 'The brief for p1 is about a Tokyo trip, outside the project. Confirm?' },
      { type: 'user_message', text: 'no, drop it', messageId: 'm2' },
    );
    expect((await run('orchestrator', { member: 'p1', brief: tokyo, unrelated: true })).isError).toBe(true);

    orchestratorSays(
      { type: 'user_message', text: 'start the guess team', messageId: 'm1' },
      { type: 'assistant_message', text: 'The brief for p1 is about a Tokyo trip, outside the project. Confirm?' },
      { type: 'user_message', text: 'yes, go ahead', messageId: 'm3' },
    );
    expect((await run('orchestrator', { member: 'p1', brief: tokyo, unrelated: true })).isError).toBeUndefined();
    expect(h.team().briefConfirmedBy).toBe('m3');
    // The same yes does not confirm a second unrelated brief.
    expect((await run('orchestrator', { member: 'p2', brief: tokyo, unrelated: true })).isError).toBe(true);
  });

  test('unrelated: true on a brief that is related needs no yes', async () => {
    h = harness([], [member('p1', { role: 'plays the guess', state: 'planned' })]);
    expect((await run('orchestrator', { member: 'p1', brief: 'Guess well', unrelated: true })).isError).toBeUndefined();
  });
});
