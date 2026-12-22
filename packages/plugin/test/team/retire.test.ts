import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { Retirer } from '../../server/team/retire';
import { amendCharter } from '../../server/teams/amend';
import { TeamNotes } from '../../server/team/teamState';
import { endTeamTool, resumeMemberTool, retireMemberTool } from '../../server/team/retireTools';
import type { WindowManager } from '../../server/team/windows';
import { createMemberWorktree, planWorktree, realPath } from '../../server/worktrees';
import { hookAgent } from '../helpers/fakes';
import { commitFile, git, makeRepo, type TestRepo } from '../helpers/repo';
import { harness, member, type Harness } from '../helpers/tasks';

let h: Harness;
let r: TestRepo;
let retirer: Retirer;
let recorded: TeamNotes;
let panes: { closed: Array<{ agentId: string; pane?: string }>; opened: Array<{ agentId: string; cwd: string }>; closeError?: Error };
let timers: Array<{ fn: () => void; ms: number; canceled: boolean }>;
let repoRoot: string;

const renamed: Array<{ target: unknown; name: string }> = [];

const windows = () => ({
  close: async (agentId: string, pane?: string) => {
    if (panes.closeError) throw panes.closeError;
    panes.closed.push({ agentId, pane });
  },
  open: async (_paseo: unknown, request: { agentId: string; cwd: string }) => {
    panes.opened.push(request);
    return `PANE-${panes.opened.length + 1}`;
  },
}) as unknown as WindowManager;

interface Options {
  labels?: string[];
  retire?: 'auto' | 'keep';
  provider?: string;
  /** label -> the members it checks (a reviewer link). */
  checks?: Record<string, string[]>;
}

/** A team with an orchestrator and members that each work in a real git worktree (made through the fake Paseo). */
async function setup(options: Options = {}): Promise<void> {
  const labels = options.labels ?? ['coder'];
  repoRoot = realPath(mkdtempSync(join(tmpdir(), 'agent-teams-retire-')));
  r = makeRepo(repoRoot);
  panes = { closed: [], opened: [] };
  renamed.length = 0;
  timers = [];
  h = harness([], labels.map(label => member(label, { kind: 'developer', worktree: true, checks: options.checks?.[label] ?? [], provider: options.provider as never })), {
    service: { onCompleted: ({ team, label, message }) => retirer.noteCompleted(team, label, message) },
  });
  h.paseo.worktreeRoot = r.worktrees;
  h.paseo.workspaces.set('wks_1', { id: 'wks_1', name: 'Guess', directory: r.repo, metadata: {} });
  recorded = new TeamNotes();
  retirer = new Retirer({
    store: h.store, tasks: h.service, windows: windows(), notes: recorded,
    namer: { rename: async (_paseo: unknown, target: unknown, name: string) => { renamed.push({ target, name }); } } as never,
    now: () => new Date('2026-12-14T10:00:00Z'),
    schedule: (fn, ms) => {
      const timer = { fn, ms, canceled: false };
      timers.push(timer);
      return () => { timer.canceled = true; };
    },
  });
  const team = h.store.get('guess')!;
  team.charter!.retire = options.retire ?? 'auto';
  team.directory = r.repo;
  for (const label of labels) {
    const plan = await planWorktree({ directory: r.repo, label, teamName: 'Guess' });
    const worktree = await createMemberWorktree(h.paseo.api, plan, { teamId: 'guess', teamName: 'Guess', label, directory: r.repo });
    h.paseo.addAgent(`a-${label}`, { provider: options.provider ?? 'opencode' });
    team.members.push({ label, serverId: 'srv_1', agentId: `a-${label}`, provider: options.provider ?? 'opencode', roleKind: 'developer', paneSessionId: 'PANE-1', worktree, addedAt: 'now' });
    const planned = team.charter!.members.find(m => m.label === label)!;
    Object.assign(planned, { agentId: `a-${label}`, serverId: 'srv_1', paneSessionId: 'PANE-1', checkout: worktree });
  }
  h.store.save(team);
}

afterEach(() => {
  h?.cleanup();
  if (repoRoot) rmSync(repoRoot, { recursive: true, force: true });
});

const agentOf = (label: string) => hookAgent({ id: `a-${label}`, metadata: { team: { id: 'Guess', label } } });
const worktreeOf = (label: string) => h.store.get('guess')!.members.find(m => m.label === label)!.worktree!;
const charterOf = (label: string) => h.store.get('guess')!.charter!.members.find(m => m.label === label)!;
const toOrchestrator = () => [...h.paseo.sends.filter(s => s.agentId === 'a-orchestrator').map(s => s.text), ...notes()];
const notes = () => {
  const path = join(h.store.folder('guess'), 'notes.json');
  return existsSync(path) ? [readFileSync(path, 'utf8')] : [];
};
const history = () => readFileSync(join(h.store.folder('guess'), 'HISTORY.md'), 'utf8');

/** The orchestrator gives `label` a task and the member completes it. */
async function giveAndComplete(label: string, message = 'Added a.txt and pushed feat/coder'): Promise<string> {
  const [{ taskId }] = (await h.call('orchestrator', 'task_send', { to: label, message: 'do it' })).json;
  await h.call(label, 'task_update', { taskId, state: 'completed', message });
  return taskId;
}

describe('automatic retire', () => {
  beforeEach(() => setup());

  test('a member with a clean, pushed worktree retires at the end of its turn: pane closed, agent archived, worktree removed, charter updated', async () => {
    const wt = worktreeOf('coder');
    commitFile(wt.path, 'a.txt', true);
    await giveAndComplete('coder', 'Added a.txt, PR https://github.com/o/r/pull/7');
    expect(h.paseo.calls.archive).toEqual([]);

    await retirer.onTurnEnd(h.paseo.api, agentOf('coder'));

    expect(panes.closed).toEqual([{ agentId: 'a-coder', pane: 'PANE-1' }]);
    expect(h.paseo.calls.archive).toEqual(['a-coder']);
    expect(existsSync(wt.path)).toBe(false);
    expect(git(r.repo, 'branch', '--list', 'feat/coder')).toContain('feat/coder');
    const team = h.store.get('guess')!;
    expect(team.members.map(m => m.label)).toEqual(['orchestrator']);
    expect(charterOf('coder')).toMatchObject({
      state: 'retired',
      resume: { serverId: 'srv_1', agentId: 'a-coder', branch: 'feat/coder', retiredAt: '2026-12-14T10:00:00.000Z', summary: 'Added a.txt, PR https://github.com/o/r/pull/7' },
      checkout: { branch: 'feat/coder' },
    });
    expect(history()).toContain('coder retired: Added a.txt');
    // The completion already told the orchestrator; a clean retire is not a second message.
    expect(toOrchestrator().join('\n')).not.toContain('coder finished');
    expect(history()).toContain('Resume: resume_member "coder"');
    expect(h.store.teamFilePath('guess') && readFileSync(h.store.teamFilePath('guess'), 'utf8')).toContain('coder: retired');
  });

  test('G9 C6: the resume record keeps what the member\'s agent ran on, for a replacement of a retired member whose agent is gone', async () => {
    h.store.update('guess', team => { team.members.find(m => m.label === 'coder')!.launchedAs = 'opencode/anthropic/claude-sonnet-4-6'; });
    commitFile(worktreeOf('coder').path, 'a.txt', true);
    await giveAndComplete('coder');
    await retirer.onTurnEnd(h.paseo.api, agentOf('coder'));
    expect(charterOf('coder').resume).toMatchObject({ launchedAs: 'opencode/anthropic/claude-sonnet-4-6' });
  });

  test('a retire that had to keep its worktree is the one retire the orchestrator is told about', async () => {
    const wt = worktreeOf('coder');
    commitFile(wt.path, 'a.txt', true);
    (h.paseo.api.workspaces as { archive: unknown }).archive = async () => ({ error: null, directoryLeftBehind: { reason: 'a process holds it' } });
    await giveAndComplete('coder', 'Added a.txt');
    await retirer.onTurnEnd(h.paseo.api, agentOf('coder'));
    expect(charterOf('coder').state).toBe('retired');
    expect(existsSync(wt.path)).toBe(true);
    expect(toOrchestrator().join('\n')).toMatch(/coder finished: Added a\.txt.*worktree kept/s);
  });

  test('it does not retire in the middle of the turn that completed the task', async () => {
    commitFile(worktreeOf('coder').path, 'a.txt', true);
    await giveAndComplete('coder');
    expect(h.store.get('guess')!.members.map(m => m.label)).toContain('coder');
    expect(h.paseo.calls.archive).toEqual([]);
  });

  test('uncommitted work: it stays, the orchestrator is told once, and it retires once fixed', async () => {
    const wt = worktreeOf('coder');
    commitFile(wt.path, 'a.txt', true);
    writeFileSync(join(wt.path, 'wip.txt'), 'x');
    await giveAndComplete('coder');

    await retirer.onTurnEnd(h.paseo.api, agentOf('coder'));
    await retirer.onTurnEnd(h.paseo.api, agentOf('coder'));

    expect(h.paseo.calls.archive).toEqual([]);
    expect(panes.closed).toEqual([]);
    expect(charterOf('coder').state).toBe('active');
    expect(existsSync(wt.path)).toBe(true);
    const told = toOrchestrator().join('\n');
    expect(told.match(/coder finished but stays open: it has uncommitted or untracked files: commit them \(or discard them\) first\. It retires once that is fixed\./g)).toHaveLength(1);
    expect(timers.filter(t => !t.canceled)).toHaveLength(1);

    commitFile(wt.path, 'wip.txt', true);
    timers.filter(t => !t.canceled).at(-1)!.fn();
    for (let waited = 0; !h.paseo.calls.archive.length && waited < 5000; waited += 20) await new Promise(resolve => setTimeout(resolve, 20));
    expect(h.paseo.calls.archive).toEqual(['a-coder']);
    expect(charterOf('coder').state).toBe('retired');
  });

  test('unpushed work: it stays and the orchestrator is told which branch to push', async () => {
    commitFile(worktreeOf('coder').path, 'a.txt', false);
    await giveAndComplete('coder');
    await retirer.onTurnEnd(h.paseo.api, agentOf('coder'));
    expect(h.paseo.calls.archive).toEqual([]);
    expect(toOrchestrator().join('\n')).toContain('coder finished but stays open: branch feat/coder is not on origin: push it');
  });

  test('a member that still holds another open task does not retire', async () => {
    commitFile(worktreeOf('coder').path, 'a.txt', true);
    await h.call('orchestrator', 'task_send', { to: 'coder', message: 'second' });
    await giveAndComplete('coder');
    await retirer.onTurnEnd(h.paseo.api, agentOf('coder'));
    expect(h.paseo.calls.archive).toEqual([]);
    expect(charterOf('coder').state).toBe('active');
  });

  test('F279: a pane that cannot be closed does not keep the member: it retires, the agent is archived, and the orchestrator is told the pane stayed open', async () => {
    commitFile(worktreeOf('coder').path, 'a.txt', true);
    await giveAndComplete('coder');
    panes.closeError = new Error('iterm is gone');
    await retirer.onTurnEnd(h.paseo.api, agentOf('coder'));
    expect(h.paseo.calls.archive).toEqual(['a-coder']);
    expect(h.store.get('guess')!.members.map(m => m.label)).not.toContain('coder');
    expect(charterOf('coder')).toMatchObject({ state: 'retired' });
    expect(charterOf('coder').resume).toBeDefined();
    expect(toOrchestrator().join('\n')).toMatch(/its pane PANE-1 stayed open \(it could not be closed: iterm is gone\): close it by hand/);
  });

  test('an agent that cannot be archived leaves the member as it was', async () => {
    commitFile(worktreeOf('coder').path, 'a.txt', true);
    await giveAndComplete('coder');
    h.paseo.archiveError = new Error('daemon said no');
    await retirer.onTurnEnd(h.paseo.api, agentOf('coder'));
    expect(charterOf('coder').state).toBe('active');
    expect(existsSync(worktreeOf('coder').path)).toBe(true);
    expect(toOrchestrator().join('\n')).toContain('its agent could not be archived (daemon said no)');
  });
});

describe('an agent Paseo no longer knows', () => {
  const unknown = () => new Error("Unknown agent 'a-coder' requestType=archive_agent_request code=handler_error");
  beforeEach(() => setup({ labels: ['coder', 'tester'] }));

  test('retire_member succeeds, and the member can then be removed from the charter', async () => {
    h.paseo.archiveError = unknown();
    const outcome = await retirer.retire(h.paseo.api, 'guess', 'coder', { cause: 'requested' });
    expect(outcome.retired).toBe(true);
    expect(h.store.get('guess')!.members.map(m => m.label)).not.toContain('coder');
    expect(charterOf('coder')).toMatchObject({ state: 'retired' });
    const team = h.store.get('guess')!;
    const roster = new Set(team.members.map(m => m.label));
    expect(amendCharter(team.charter!, roster, [{ op: 'remove', id: 'coder' }]).removed).toEqual(['coder']);
    expect(team.charter!.members.map(m => m.label)).not.toContain('coder');
  });

  test('end_team closes the team although one member has no agent in Paseo', async () => {
    h.paseo.archiveError = unknown();
    const outcome = await retirer.endTeam(h.paseo.api, 'guess');
    expect(outcome).toMatchObject({ closed: ['coder', 'tester'], kept: [], workspaceArchived: true });
    expect(h.store.get('guess')!.endedAt).toBeDefined();
  });

  test('any other archive error still leaves the member as it was', async () => {
    h.paseo.archiveError = new Error('daemon said no');
    expect((await retirer.retire(h.paseo.api, 'guess', 'coder', { cause: 'requested' })).retired).toBe(false);
    expect(charterOf('coder').state).toBe('active');
  });
});

describe('the retire policy', () => {
  test('keep (the team default) never retires a finished member', async () => {
    await setup({ retire: 'keep' });
    commitFile(worktreeOf('coder').path, 'a.txt', true);
    await giveAndComplete('coder');
    await retirer.onTurnEnd(h.paseo.api, agentOf('coder'));
    expect(h.paseo.calls.archive).toEqual([]);
    expect(charterOf('coder').state).toBe('active');
  });

  test('a member with retire: keep stays even when the team closes; one with retire: close goes when the team keeps nothing by kind', async () => {
    await setup({ labels: ['coder', 'reviewer'] });
    const team = h.store.get('guess')!;
    team.charter!.members.find(m => m.label === 'coder')!.retire = 'keep';
    h.store.save(team);
    commitFile(worktreeOf('coder').path, 'a.txt', true);
    commitFile(worktreeOf('reviewer').path, 'b.txt', true);
    await giveAndComplete('coder');
    await giveAndComplete('reviewer');
    await retirer.onTurnEnd(h.paseo.api, agentOf('coder'));
    await retirer.onTurnEnd(h.paseo.api, agentOf('reviewer'));
    expect(charterOf('coder').state).toBe('active');
    expect(charterOf('reviewer').state).toBe('retired');
  });

  test('a member without a worktree retires with nothing to check', async () => {
    await setup();
    const team = h.store.get('guess')!;
    delete team.members.find(m => m.label === 'coder')!.worktree;
    h.store.save(team);
    await giveAndComplete('coder');
    await retirer.onTurnEnd(h.paseo.api, agentOf('coder'));
    expect(h.paseo.calls.archive).toEqual(['a-coder']);
    expect(toOrchestrator().join('\n')).not.toContain('worktree removed');
  });
});

describe('worktreeBlockerOf (the check before a member is started over)', () => {
  beforeEach(() => setup());

  test('an active member: its worktree; a retired one: the checkout the charter kept, so unpushed work there blocks too', async () => {
    const wt = worktreeOf('coder');
    expect(await retirer.worktreeBlockerOf(h.team(), 'coder')).toBeUndefined();
    commitFile(wt.path, 'a.txt', false);
    expect(await retirer.worktreeBlockerOf(h.team(), 'coder')).toContain('is not on origin: push it');
    commitFile(wt.path, 'b.txt', true);
    writeFileSync(join(wt.path, 'dirty.txt'), 'x');
    expect(await retirer.worktreeBlockerOf(h.team(), 'coder')).toContain('uncommitted or untracked files');
    const team = h.team();
    team.members = team.members.filter(m => m.label !== 'coder');
    Object.assign(team.charter!.members.find(m => m.label === 'coder')!, { state: 'retired' });
    h.store.save(team);
    expect(await retirer.worktreeBlockerOf(h.team(), 'coder')).toContain('uncommitted or untracked files');
    expect(await retirer.worktreeBlockerOf(h.team(), 'nobody')).toBeUndefined();
  });
});

describe('retire_member', () => {
  beforeEach(() => setup());
  const run = (tool: ReturnType<typeof retireMemberTool>, as: string, input: Record<string, unknown>) =>
    tool.execute(tool.input.parse(input), { agent: agentOf(as), paseo: h.paseo.api, signal: new AbortController().signal });

  test('only the orchestrator may call it', async () => {
    const result = await run(retireMemberTool(h.store, retirer), 'coder', { member: 'coder' });
    expect(result).toMatchObject({ isError: true, text: 'Only the orchestrator can call retire_member.' });
  });

  test('retires a member whose worktree is clean and pushed, whatever its policy', async () => {
    commitFile(worktreeOf('coder').path, 'a.txt', true);
    const result = await run(retireMemberTool(h.store, retirer), 'orchestrator', { member: 'coder' });
    expect(result.isError).toBeUndefined();
    expect(JSON.parse(result.text!)).toMatchObject({ label: 'coder', retired: true, worktree: 'removed', branch: 'feat/coder' });
    expect(charterOf('coder').state).toBe('retired');
  });

  test('F279: when iterm\'s pane close fails it still retires the member and reports that the pane stayed open', async () => {
    commitFile(worktreeOf('coder').path, 'a.txt', true);
    panes.closeError = new Error('pane close failed: no such session\nmore detail');
    const result = await run(retireMemberTool(h.store, retirer), 'orchestrator', { member: 'coder' });
    expect(result.isError).toBeUndefined();
    const outcome = JSON.parse(result.text!);
    expect(outcome).toMatchObject({ label: 'coder', retired: true, worktree: 'removed', paneLeftOpen: 'pane close failed: no such session' });
    expect(outcome.message).toContain('Its agent is archived, but its pane PANE-1 stayed open');
    expect(h.paseo.calls.archive).toEqual(['a-coder']);
    expect(charterOf('coder').state).toBe('retired');
    expect(h.store.get('guess')!.members.map(m => m.label)).not.toContain('coder');
  });

  test('a pane that closes is reported as before, with no pane note', async () => {
    commitFile(worktreeOf('coder').path, 'a.txt', true);
    const outcome = JSON.parse((await run(retireMemberTool(h.store, retirer), 'orchestrator', { member: 'coder' })).text!);
    expect(outcome.paneLeftOpen).toBeUndefined();
    expect(outcome.message).toContain('Its pane is closed and its agent archived');
  });

  test('says why when the worktree is not clean and pushed, and closes nothing', async () => {
    commitFile(worktreeOf('coder').path, 'a.txt', false);
    const result = await run(retireMemberTool(h.store, retirer), 'orchestrator', { member: 'coder' });
    expect(result).toMatchObject({ isError: true });
    expect(result.text).toContain('branch feat/coder is not on origin: push it');
    expect(h.paseo.calls.archive).toEqual([]);
  });

  test('open tasks keep it open unless they are canceled with it', async () => {
    commitFile(worktreeOf('coder').path, 'a.txt', true);
    await h.call('orchestrator', 'task_send', { to: 'coder', message: 'unfinished' });
    const refused = await run(retireMemberTool(h.store, retirer), 'orchestrator', { member: 'coder' });
    expect(refused).toMatchObject({ isError: true });
    expect(refused.text).toContain('it still holds open tasks (T-1)');
    expect(charterOf('coder').state).toBe('active');

    const done = await run(retireMemberTool(h.store, retirer), 'orchestrator', { member: 'coder', cancelOpenTasks: true });
    expect(JSON.parse(done.text!)).toMatchObject({ retired: true, openTasks: ['T-1'] });
    expect((await h.call('orchestrator', 'task_get', { taskId: 'T-1' })).json.state).toBe('canceled');
  });

  test('an unknown member and the orchestrator are refused', async () => {
    expect((await run(retireMemberTool(h.store, retirer), 'orchestrator', { member: 'nobody' })).text).toContain('not on the team');
    expect((await run(retireMemberTool(h.store, retirer), 'orchestrator', { member: 'orchestrator' })).text).toContain('end the team instead');
  });

  test('another member\'s worktree inside this one is a reason to keep', async () => {
    commitFile(worktreeOf('coder').path, 'a.txt', true);
    const team = h.store.get('guess')!;
    team.members.push({ label: 'tester', serverId: 'srv_1', agentId: 'a-tester', provider: 'claude', addedAt: 'now', worktree: { path: join(worktreeOf('coder').path, 'sub'), branch: 'x', repo: r.repo } });
    h.store.save(team);
    const result = await run(retireMemberTool(h.store, retirer), 'orchestrator', { member: 'coder' });
    expect(result.text).toContain('another member works in it');
  });
});

describe('archived by hand', () => {
  beforeEach(() => setup());

  test('the charter member becomes retired with its resume info, the worktree is removed when clean and pushed, the orchestrator is told', async () => {
    const wt = worktreeOf('coder');
    commitFile(wt.path, 'a.txt', true);
    await retirer.onArchived(h.paseo.api, agentOf('coder'));
    expect(charterOf('coder')).toMatchObject({ state: 'retired', resume: { agentId: 'a-coder', branch: 'feat/coder' } });
    expect(h.store.get('guess')!.members.map(m => m.label)).toEqual(['orchestrator']);
    expect(existsSync(wt.path)).toBe(false);
    expect(toOrchestrator().join('\n')).toContain('coder was archived in Paseo');
    expect(history()).toContain('coder retired (archived by hand)');
  });

  test('a worktree with uncommitted work is kept and reported; open tasks stay assigned and are listed', async () => {
    const wt = worktreeOf('coder');
    writeFileSync(join(wt.path, 'wip.txt'), 'x');
    await h.call('orchestrator', 'task_send', { to: 'coder', message: 'unfinished' });
    await retirer.onArchived(h.paseo.api, agentOf('coder'));
    expect(existsSync(wt.path)).toBe(true);
    expect(charterOf('coder').state).toBe('retired');
    const told = toOrchestrator().join('\n');
    expect(told).toContain(`Its worktree ${wt.path} was kept: it has uncommitted or untracked files`);
    expect(told).toContain('It still holds a task (T-1): resume it to hand it back, or task_cancel.');
    expect((await h.call('orchestrator', 'task_get', { taskId: 'T-1' })).json.state).not.toBe('canceled');
  });

  test('an agent the plugin retired itself is not handled a second time', async () => {
    commitFile(worktreeOf('coder').path, 'a.txt', true);
    await retirer.retire(h.paseo.api, 'guess', 'coder', { cause: 'requested' });
    const before = toOrchestrator().length;
    await retirer.onArchived(h.paseo.api, agentOf('coder'));
    expect(toOrchestrator()).toHaveLength(before);
    expect(history().match(/coder retired/g)).toHaveLength(1);
  });

  test('the orchestrator and agents outside a team are ignored', async () => {
    await retirer.onArchived(h.paseo.api, agentOf('orchestrator'));
    await retirer.onArchived(h.paseo.api, hookAgent({ id: 'stranger' }));
    expect(h.store.get('guess')!.members).toHaveLength(2);
  });
});

describe.each(['opencode', 'claude', 'codex'])('resume (%s)', provider => {
  beforeEach(() => setup({ provider }));

  test('unarchives the agent, makes the worktree again on its branch, marks it active and tells it why', async () => {
    const wt = worktreeOf('coder');
    commitFile(wt.path, 'a.txt', true);
    await giveAndComplete('coder', 'Added a.txt');
    await retirer.onTurnEnd(h.paseo.api, agentOf('coder'));
    expect(existsSync(wt.path)).toBe(false);
    h.paseo.sends.length = 0;

    const outcome = await retirer.resume(h.paseo.api, 'guess', 'coder', 'the reviewer found a bug');

    expect(h.paseo.calls.unarchive).toEqual(['a-coder']);
    expect(existsSync(wt.path)).toBe(true);
    expect(git(wt.path, 'branch', '--show-current').trim()).toBe('feat/coder');
    expect(existsSync(join(wt.path, 'a.txt'))).toBe(true);
    const team = h.store.get('guess')!;
    const back = team.members.find(m => m.label === 'coder')!;
    expect(back).toMatchObject({ agentId: 'a-coder', worktree: { path: wt.path, branch: 'feat/coder' } });
    expect(back.worktree!.workspaceId).not.toBe(wt.workspaceId);
    expect(charterOf('coder')).toMatchObject({ state: 'active', agentId: 'a-coder' });
    expect(charterOf('coder').resume).toBeUndefined();
    const [send] = h.paseo.sends;
    expect(send).toMatchObject({ agentId: 'a-coder', options: { activeTurnBehavior: 'queue' } });
    expect(send.text).toContain('You are back on the team "Guess", brought back by the orchestrator: the reviewer found a bug.');
    expect(send.text).toContain(`Your worktree is ${wt.path} on the branch feat/coder`);
    // No pane opens on a resume: the user opens one by clicking the member in the sidebar.
    expect(outcome.paneSessionId).toBeUndefined();
    expect(back.paneSessionId).toBeUndefined();
    expect(panes.opened).toEqual([]);
    expect(h.paseo.agents.get('a-coder')!.metadata.team).toMatchObject({ id: 'guess', label: 'coder' });
    expect(renamed).toEqual([{ target: { agentId: 'a-coder', provider }, name: 'coder: coder role' }]);
  });

  test('G9 C6: what the member\'s agent ran on is kept through a retire and a resume, so a replacement of it later can start on the same model', async () => {
    h.store.update('guess', team => { team.members.find(m => m.label === 'coder')!.launchedAs = `${provider}/some-model`; });
    commitFile(worktreeOf('coder').path, 'a.txt', true);
    await retirer.retire(h.paseo.api, 'guess', 'coder', { cause: 'requested' });
    expect(charterOf('coder').resume).toMatchObject({ launchedAs: `${provider}/some-model` });
    await retirer.resume(h.paseo.api, 'guess', 'coder');
    expect(h.store.get('guess')!.members.find(m => m.label === 'coder')).toMatchObject({ launchedAs: `${provider}/some-model` });
  });

  test('a retired member can be retired and resumed again', async () => {
    commitFile(worktreeOf('coder').path, 'a.txt', true);
    await retirer.retire(h.paseo.api, 'guess', 'coder', { cause: 'requested' });
    await retirer.resume(h.paseo.api, 'guess', 'coder');
    const retired = await retirer.retire(h.paseo.api, 'guess', 'coder', { cause: 'requested' });
    expect(retired.retired).toBe(true);
  });
});

describe('resume: what is refused', () => {
  beforeEach(() => setup());
  const resume = (member: string) => retirer.resume(h.paseo.api, 'guess', member);

  test('a member that is on the team, one that was never launched, and one that is not on the charter', async () => {
    await expect(resume('coder')).rejects.toThrow('coder is on the team already');
    const team = h.store.get('guess')!;
    team.charter!.members.push(member('later', { state: 'planned' }));
    h.store.save(team);
    await expect(resume('later')).rejects.toThrow('later is planned, not retired: start it with launch_member');
    await expect(resume('ghost')).rejects.toThrow('ghost is not on the charter');
  });

  test('a branch that is gone, or checked out elsewhere, is reported and nothing is left half done', async () => {
    commitFile(worktreeOf('coder').path, 'a.txt', true);
    await retirer.retire(h.paseo.api, 'guess', 'coder', { cause: 'requested' });
    git(r.repo, 'branch', '-D', 'feat/coder');
    await expect(resume('coder')).rejects.toThrow(/feat\/coder of coder is gone/);
    expect(h.store.get('guess')!.members.map(m => m.label)).toEqual(['orchestrator']);
    expect(charterOf('coder').state).toBe('retired');
    expect(h.paseo.calls.unarchive).toEqual([]);
  });

  test('a message that cannot be delivered puts it back to retired and removes the worktree made for it', async () => {
    commitFile(worktreeOf('coder').path, 'a.txt', true);
    await retirer.retire(h.paseo.api, 'guess', 'coder', { cause: 'requested' });
    h.paseo.sendError = new Error('daemon gone');
    await expect(resume('coder')).rejects.toThrow(/Could not bring coder back: .*daemon gone/);
    expect(charterOf('coder').state).toBe('retired');
    expect(h.store.get('guess')!.members.map(m => m.label)).toEqual(['orchestrator']);
  });

  test('an agent Paseo archives again while it is resumed (it could not load it) is not back, and not "archived by hand"', async () => {
    commitFile(worktreeOf('coder').path, 'a.txt', true);
    await retirer.retire(h.paseo.api, 'guess', 'coder', { cause: 'requested' });
    const welcomeBack = h.service.welcomeBack.bind(h.service);
    h.service.welcomeBack = async (...args) => {
      const open = await welcomeBack(...args);
      // As in Paseo: the queued message unarchives it, the load fails, the archive is restored and archive.after fires.
      h.paseo.agents.get('a-coder')!.archivedAt = '2026-12-14T10:00:01Z';
      await retirer.onArchived(h.paseo.api, agentOf('coder'));
      return open;
    };
    const before = toOrchestrator().length;
    await expect(resume('coder')).rejects.toThrow(/Could not bring coder back: Paseo archived agent a-coder again/);
    expect(charterOf('coder')).toMatchObject({ state: 'retired', resume: { agentId: 'a-coder' } });
    expect(h.store.get('guess')!.members.map(m => m.label)).toEqual(['orchestrator']);
    expect(panes.opened).toEqual([]);
    expect(toOrchestrator()).toHaveLength(before);
    expect(history()).not.toContain('archived by hand');

    h.service.welcomeBack = welcomeBack;
    await expect(resume('coder')).resolves.toMatchObject({ label: 'coder' });
  });

  test('the tool is the orchestrator\'s, and hands the tasks it still held back to the member', async () => {
    const tool = resumeMemberTool(h.store, retirer);
    const as = (label: string, input: object) => tool.execute(tool.input.parse(input), { agent: agentOf(label), paseo: h.paseo.api, signal: new AbortController().signal });
    expect((await as('coder', { member: 'coder' })).isError).toBe(true);
    await h.call('orchestrator', 'task_send', { to: 'coder', message: 'unfinished' });
    await retirer.onArchived(h.paseo.api, agentOf('coder'));
    h.paseo.sends.length = 0;
    const result = await as('orchestrator', { member: 'coder', reason: 'finish the task' });
    expect(JSON.parse(result.text!)).toMatchObject({ label: 'coder', openTasks: ['T-1'] });
    expect(h.paseo.sends[0].text).toContain('T-1');
    expect(h.paseo.sends[0].text).toContain('unfinished');
  });
});

describe('end the team', () => {
  beforeEach(() => setup({ labels: ['coder', 'tester'] }));

  test('retires every member, cancels their open tasks, archives the workspace and records the end', async () => {
    commitFile(worktreeOf('coder').path, 'a.txt', true);
    commitFile(worktreeOf('tester').path, 'b.txt', true);
    await h.call('orchestrator', 'task_send', { to: 'tester', message: 'never finished' });

    const outcome = await retirer.endTeam(h.paseo.api, 'guess');

    expect(outcome).toMatchObject({ closed: ['coder', 'tester'], kept: [], worktreesKept: [], workspaceArchived: true });
    expect(h.paseo.calls.archive.sort()).toEqual(['a-coder', 'a-tester']);
    expect(h.paseo.calls.workspaceArchive).toContain('wks_1');
    expect(h.store.get('guess')!.endedAt).toBe('2026-12-14T10:00:00.000Z');
    expect(charterOf('tester').state).toBe('retired');
    expect((await h.call('orchestrator', 'task_get', { taskId: 'T-1' })).json.state).toBe('canceled');
    expect(history()).toContain('team ended: 2 members retired');
  });

  test('a member that cannot be closed is reported with the reason; the workspace and the orchestrator stay', async () => {
    commitFile(worktreeOf('coder').path, 'a.txt', true);
    commitFile(worktreeOf('tester').path, 'b.txt', false);

    const outcome = await retirer.endTeam(h.paseo.api, 'guess');

    expect(outcome.closed).toEqual(['coder']);
    expect(outcome.kept).toEqual([{ label: 'tester', reason: 'branch feat/tester is not on origin: push it' }]);
    expect(outcome.workspaceArchived).toBe(false);
    expect(h.paseo.calls.workspaceArchive).not.toContain('wks_1');
    expect(h.store.get('guess')!.endedAt).toBeUndefined();
    expect(existsSync(worktreeOf('tester').path)).toBe(true);

    git(worktreeOf('tester').path, 'push', '-q', 'origin', 'HEAD');
    const again = await retirer.endTeam(h.paseo.api, 'guess');
    expect(again).toMatchObject({ closed: ['tester'], kept: [], workspaceArchived: true });
  });

  test('an always-on team is not ended without the user\'s yes: nothing is retired, closed or archived (G7, C5, C6)', async () => {
    commitFile(worktreeOf('coder').path, 'a.txt', true);
    commitFile(worktreeOf('tester').path, 'b.txt', true);
    h.store.update('guess', team => { team.alwaysOn = { dailyBudget: 5, since: '2026-12-14T00:00:00.000Z' }; });

    await expect(retirer.endTeam(h.paseo.api, 'guess')).rejects.toThrow(/always-on orchestrator.*--yes/);
    const tool = endTeamTool(h.store, retirer, 3_000);
    const refused = await tool.execute(tool.input.parse({}), { agent: agentOf('orchestrator'), paseo: h.paseo.api, signal: new AbortController().signal });
    expect(refused.isError).toBe(true);
    expect(refused.text).toMatch(/confirmAlwaysOn/);
    expect(h.paseo.calls.archive).toEqual([]);
    expect(h.paseo.calls.workspaceArchive).toEqual([]);
    expect(h.store.get('guess')!.endedAt).toBeUndefined();
    expect(charterOf('tester').state).not.toBe('retired');

    const outcome = await retirer.endTeam(h.paseo.api, 'guess', { confirmAlwaysOn: true });
    expect(outcome).toMatchObject({ closed: ['coder', 'tester'], workspaceArchived: true });
  });

  test('a worktree Paseo will not remove is kept and listed, and the team still ends', async () => {
    commitFile(worktreeOf('coder').path, 'a.txt', true);
    git(r.repo, 'worktree', 'lock', worktreeOf('tester').path);
    commitFile(worktreeOf('tester').path, 'b.txt', true);
    const outcome = await retirer.endTeam(h.paseo.api, 'guess');
    expect(outcome.kept).toEqual([{ label: 'tester', reason: 'the worktree is locked' }]);
    expect(outcome.workspaceArchived).toBe(false);
  });

  test('from the tool the workspace is archived after a delay, so the answer is delivered first', async () => {
    commitFile(worktreeOf('coder').path, 'a.txt', true);
    commitFile(worktreeOf('tester').path, 'b.txt', true);
    const tool = endTeamTool(h.store, retirer, 3_000);
    const result = await tool.execute(tool.input.parse({}), { agent: agentOf('orchestrator'), paseo: h.paseo.api, signal: new AbortController().signal });
    expect(JSON.parse(result.text!)).toMatchObject({ closed: ['coder', 'tester'], workspaceArchived: true });
    expect(h.paseo.calls.workspaceArchive).not.toContain('wks_1');
    const timer = timers.find(t => t.ms === 3_000)!;
    timer.fn();
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(h.paseo.calls.workspaceArchive).toContain('wks_1');
    const refused = await tool.execute(tool.input.parse({}), { agent: agentOf('coder'), paseo: h.paseo.api, signal: new AbortController().signal });
    expect(refused.isError).toBe(true);
  });
});


describe('a member that may still get work does not retire on its own', () => {
  const until = async (done: () => boolean) => { for (let i = 0; i < 100 && !done(); i++) await new Promise(resolve => setTimeout(resolve, 50)); };
  const finishClean = async (label: string, message = 'done') => {
    commitFile(worktreeOf(label).path, `${label}.txt`, true);
    await giveAndComplete(label, message);
    await retirer.onTurnEnd(h.paseo.api, agentOf(label));
  };

  test('a member marked keep-open stays, quietly, whatever the charter says; clearing it lets it retire at its next turn end', async () => {
    await setup();
    recorded.apply('guess', { member: { label: 'coder', keepOpen: true } });
    await finishClean('coder');
    expect(h.paseo.calls.archive).toEqual([]);
    expect(charterOf('coder').state).toBe('active');
    expect(timers.filter(t => !t.canceled)).toEqual([]);
    expect(toOrchestrator().join('\n')).not.toContain('stays open');
    recorded.apply('guess', { member: { label: 'coder', keepOpen: false } });
    await retirer.onTurnEnd(h.paseo.api, agentOf('coder'));
    expect(charterOf('coder').state).toBe('retired');
  });

  test('a reviewer waits while the member it checks still has open tasks, then retires on its own', async () => {
    await setup({ labels: ['coder', 'reviewer'], checks: { reviewer: ['coder'] } });
    await h.call('orchestrator', 'task_send', { to: 'coder', message: 'build it' });
    await finishClean('reviewer', 'review of PR 7 done');
    expect(charterOf('reviewer').state).toBe('active');
    expect(h.paseo.calls.archive).toEqual([]);
    expect(toOrchestrator().join('\n')).not.toContain('stays open');
    const armed = timers.filter(t => !t.canceled);
    expect(armed).toHaveLength(1);
    // the coder finishes its task: at the next look the reviewer is free to go
    const coderTask = h.service.openTasksOf('guess', 'coder')[0].id;
    await h.call('coder', 'task_update', { taskId: coderTask, state: 'completed', message: 'fixed' });
    armed[0].fn();
    await until(() => charterOf('reviewer').state === 'retired');
    expect(charterOf('reviewer').state).toBe('retired');
  });

  test('a follow-up recorded for a member holds it until the follow-up is done', async () => {
    await setup();
    recorded.apply('guess', { followUps: { add: [{ text: 'rebase after #27 merges', for: 'coder' }] } });
    await finishClean('coder');
    expect(charterOf('coder').state).toBe('active');
    expect(timers.filter(t => !t.canceled)).toHaveLength(1);
    recorded.apply('guess', { followUps: { done: ['F1'] } });
    timers.filter(t => !t.canceled)[0].fn();
    await until(() => charterOf('coder').state === 'retired');
    expect(charterOf('coder').state).toBe('retired');
  });

  test('retire_member still retires a keep-open member when the orchestrator asks', async () => {
    await setup();
    recorded.apply('guess', { member: { label: 'coder', keepOpen: true } });
    commitFile(worktreeOf('coder').path, 'c.txt', true);
    const outcome = await retirer.retire(h.paseo.api, 'guess', 'coder', { cause: 'requested' });
    expect(outcome.retired).toBe(true);
  });
});

describe('resume notes of retired members and ended teams', () => {
  let cleared: string[];
  beforeEach(async () => {
    await setup({ labels: ['coder', 'tester'] });
    cleared = [];
    (retirer as unknown as { deps: { resumeNotes: unknown } }).deps.resumeNotes = {
      clearMember: async (team: string, label: string) => { cleared.push(`member ${team}/${label}`); return true; },
      clearTeam: async (team: string) => { cleared.push(`team ${team}`); return true; },
    };
  });

  test('retiring a member takes its note out; a member that stays open keeps it', async () => {
    commitFile(worktreeOf('coder').path, 'a.txt', true);
    commitFile(worktreeOf('tester').path, 'b.txt', false);
    expect((await retirer.retire(h.paseo.api, 'guess', 'coder', { cause: 'requested' })).retired).toBe(true);
    expect((await retirer.retire(h.paseo.api, 'guess', 'tester', { cause: 'requested' })).retired).toBe(false);
    expect(cleared).toEqual(['member guess/coder']);
  });

  test('ending the team takes every note out, the orchestrator\'s too; a team that could not close fully keeps the orchestrator\'s', async () => {
    commitFile(worktreeOf('coder').path, 'a.txt', true);
    commitFile(worktreeOf('tester').path, 'b.txt', false);
    await retirer.endTeam(h.paseo.api, 'guess');
    expect(cleared).toEqual(['member guess/coder']);
    commitFile(worktreeOf('tester').path, 'c.txt', true);
    await retirer.endTeam(h.paseo.api, 'guess');
    expect(cleared).toEqual(['member guess/coder', 'member guess/tester', 'team guess']);
  });

  test('a member the user archived by hand in Paseo has its note taken out too; an agent that is not a member of the roster does not', async () => {
    await retirer.onArchived(h.paseo.api, agentOf('coder'));
    expect(charterOf('coder').state).toBe('retired');
    expect(cleared).toEqual(['member guess/coder']);
    await retirer.onArchived(h.paseo.api, agentOf('orchestrator'));
    await retirer.onArchived(h.paseo.api, hookAgent({ id: 'stranger' }));
    expect(cleared).toEqual(['member guess/coder']);
  });

  test('a note that cannot be taken out never fails the retire', async () => {
    (retirer as unknown as { deps: { resumeNotes: unknown } }).deps.resumeNotes = { clearMember: async () => { throw new Error('opencode is down'); }, clearTeam: async () => false };
    commitFile(worktreeOf('coder').path, 'a.txt', true);
    expect((await retirer.retire(h.paseo.api, 'guess', 'coder', { cause: 'requested' })).retired).toBe(true);
  });
});
