import { readFault } from '../../server/team/faultFile';
import { readHung } from '../../server/team/hungFile';
import { providerFault } from '../../server/team/providerFault';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { RESUME_NOTE_MAX_BYTES } from '../../server/compaction';
import { Health, type HealthDeps } from '../../server/team/health';
import { launchMember, type LaunchDeps } from '../../server/team/launch';
import { Retirer } from '../../server/team/retire';
import { recordMember } from '../../server/team/roster';
import type { WindowManager } from '../../server/team/windows';
import { realPath, runGit } from '../../server/worktrees';
import { git, makeRepo } from '../helpers/repo';
import { harness, member, type Harness } from '../helpers/tasks';

let h: Harness;
let offset = 0;
let health: Health;
let launches: Array<{ input: unknown; options: unknown }>;
let launchFails: (options: { defaultModel?: boolean }) => string | undefined;
let timers: Array<{ fn: () => void; ms: number; canceled: boolean }>;
let paneCloses: string[];
let paneOpens: unknown[];

const windows = { close: async (agentId: string) => { paneCloses.push(agentId); }, open: async (...args: unknown[]) => { paneOpens.push(args); return undefined; } } as unknown as WindowManager;
const coder = () => h.paseo.agents.get('a-coder')!;
/** What the orchestrator was told: queued to it as a prompt, or waiting for it as a note. */
const notes = () => {
  const path = join(h.store.folder('guess'), 'notes.json');
  return [...h.paseo.sends.filter(s => s.agentId === 'a-orchestrator').map(s => s.text), existsSync(path) ? readFileSync(path, 'utf8') : ''].join('\n');
};
const history = () => readFileSync(join(h.store.folder('guess'), 'HISTORY.md'), 'utf8');
const sendsTo = (id: string) => h.paseo.sends.filter(s => s.agentId === id).map(s => s.text);

let raised: Promise<void>[] = [];

function setup(options: Partial<HealthDeps> = {}, peers = false) {
  raised = [];
  offset = 0;
  launches = [];
  launchFails = () => undefined;
  timers = [];
  paneCloses = [];
  paneOpens = [];
  const service = { onUnreachable: ({ paseo, team, from, to, taskId, reason }: { paseo: any; team: any; from: string; to: string; taskId: string; reason: string }) => { raised.push(health.unreachable(paseo, team.id, to, { from, taskId, reason })); } };
  h = peers
    ? harness(['coder', 'reviewer'], [member('coder', { state: 'active' }), member('reviewer', { state: 'active', checks: ['coder'] })], { service })
    : harness(['coder'], [member('coder', { state: 'active' })], { service });
  h.paseo.addAgent('a-orchestrator');
  h.paseo.addAgent('a-reviewer', { provider: 'opencode/anthropic/claude-sonnet-5-5' });
  h.paseo.addAgent('a-coder', { provider: 'opencode/anthropic/claude-sonnet-5-5' });
  health = new Health({
    store: h.store, tasks: h.service, windows,
    launch: async (paseo, team, input: any, launchOptions) => {
      launches.push({ input, options: launchOptions });
      const failure = launchFails(launchOptions);
      if (failure) throw new Error(failure);
      const id = `a-new-${launches.length}`;
      h.paseo.addAgent(id);
      recordMember(h.store, team.id, { label: input.member, serverId: 'srv_1', agentId: id, provider: 'opencode', addedAt: 'now' });
      return { agentId: id, label: input.member, provider: 'opencode' };
    },
    now: () => Date.now() + offset,
    sleep: async () => {},
    aliveWithinMs: 3000,
    pickupWithinMs: 3000,
    schedule: (fn, ms) => { const timer = { fn, ms, canceled: false }; timers.push(timer); return () => { timer.canceled = true; }; },
    ...options,
  });
}

const sendTask = async () => ((await h.call('orchestrator', 'task_send', { to: 'coder', message: 'do it' })).json[0].taskId as string);
const entry = () => h.store.get('guess')!.members.find(m => m.label === 'coder')!;

afterEach(() => h?.cleanup());

describe('what counts as a dead or silent member', () => {
  beforeEach(() => setup());

  test('a closed or errored agent is dead, with its last error', async () => {
    coder().status = 'closed';
    expect(await health.inspect(h.paseo.api, 'guess', entry())).toMatchObject({ kind: 'dead', reason: expect.stringContaining('closed') });
    coder().status = 'error';
    coder().lastError = 'model not found: foo';
    expect(await health.inspect(h.paseo.api, 'guess', entry())).toMatchObject({ kind: 'dead', reason: expect.stringContaining('model not found: foo') });
  });

  test('an idle agent with no task is fine, and a running one is fine', async () => {
    expect(await health.inspect(h.paseo.api, 'guess', entry())).toBeUndefined();
    await sendTask();
    offset = 60 * 60_000;
    coder().status = 'running';
    expect(await health.inspect(h.paseo.api, 'guess', entry())).toBeUndefined();
  });

  test('a task still submitted after five minutes at an idle agent is silent; sooner it is not', async () => {
    const id = await sendTask();
    offset = 4 * 60_000;
    expect(await health.inspect(h.paseo.api, 'guess', entry())).toBeUndefined();
    offset = 6 * 60_000;
    expect(await health.inspect(h.paseo.api, 'guess', entry())).toMatchObject({ kind: 'silent', reason: expect.stringContaining(id) });
    coder().pendingPermissions = [{ id: 'p' }];
    expect(await health.inspect(h.paseo.api, 'guess', entry())).toBeUndefined();
  });

  test('C9: a member whose iTerm pane the user closed is not dead: its agent runs on, nothing is reloaded, replaced, archived or opened', async () => {
    h.store.update('guess', team => { team.members.find(m => m.label === 'coder')!.paneSessionId = 'CLOSED-PANE'; });
    await sendTask();
    for (const status of ['running', 'idle'] as const) {
      coder().status = status;
      offset = status === 'running' ? 60 * 60_000 : 0;
      expect(await health.inspect(h.paseo.api, 'guess', entry())).toBeUndefined();
    }
    coder().status = 'running';
    expect(await health.revive(h.paseo.api, h.team(), 'coder')).toBeUndefined();
    expect(launches).toEqual([]);
    expect(h.paseo.calls.archive).toEqual([]);
    expect(paneOpens).toEqual([]);
    expect(paneCloses).toEqual([]);
  });

  test('a lookup that fails for another reason is no verdict, and a deleted agent is dead', async () => {
    const ref = h.paseo.api.agents.ref;
    h.paseo.api.agents.ref = (() => { throw new Error('socket closed'); }) as never;
    expect(await health.inspect(h.paseo.api, 'guess', entry())).toBeUndefined();
    h.paseo.api.agents.ref = (() => { throw new Error('Agent not found'); }) as never;
    expect(await health.inspect(h.paseo.api, 'guess', entry())).toMatchObject({ kind: 'dead' });
    h.paseo.api.agents.ref = ref;
  });
});

describe('replacing a retired member', () => {
  beforeEach(() => setup());

  /** The coder retires with a task still open: off the roster, marked retired on the charter with its kept branch and session. */
  const retire = async (path: string) => {
    const id = await sendTask();
    const team = h.team();
    team.members = team.members.filter(m => m.label !== 'coder');
    Object.assign(team.charter!.members[0], { state: 'retired', checkout: { path, branch: 'feat/coder', repo: '/repo' }, resume: { serverId: 'srv_1', agentId: 'a-coder', branch: 'feat/coder', retiredAt: 'now' } });
    h.store.save(team);
    return id;
  };

  test('a fresh agent starts in its worktree with the charter\'s settings and takes the open tasks; the old session is left alone', async () => {
    const id = await retire(h.root);
    const result = await health.replaceNow(h.paseo.api, h.team(), 'coder', 'new model');
    expect(result).toMatchObject({ agentId: 'a-new-1', replaced: true, openTasks: [id] });
    expect(launches).toEqual([{ input: expect.objectContaining({ member: 'coder', brief: expect.stringContaining('take over') }), options: { reuseWorktree: { path: h.root, branch: 'feat/coder', repo: '/repo' }, defaultModel: false, existing: true } }]);
    expect(h.paseo.calls.archive).toEqual([]);
    expect(h.team().members.find(m => m.label === 'coder')!.agentId).toBe('a-new-1');
    expect(h.team().charter!.members[0].state).toBe('active');
    expect(sendsTo('a-new-1').some(text => text.includes('You replace') && text.includes(id))).toBe(true);
    expect(history()).toContain('retired, replaced');
  });

  test('the brief of a replacement for a retired member ends with the resume note: its tasks, worktree and team folder, no task text', async () => {
    const id = await retire(h.root);
    await health.replaceNow(h.paseo.api, h.team(), 'coder', 'new model');
    const brief = (launches[0].input as { brief: string }).brief;
    const at = brief.indexOf('\n\n## Resume note for coder');
    expect(brief.slice(0, at)).toContain('You take over as coder from an earlier coder');
    const note = brief.slice(at + 2);
    expect(note).toContain(id);
    expect(note).toContain(`team folder ${h.store.folder('guess')}`);
    expect(note).toContain(`worktree ${h.root} (branch feat/coder)`);
    expect(note).toContain('for the member that replaces it)');
    expect(note).not.toContain('compacted');
    expect(note).not.toContain('do it');
    expect(Buffer.byteLength(note, 'utf8')).toBeLessThanOrEqual(RESUME_NOTE_MAX_BYTES);
  });

  test('G9 C6: a retired member whose agent is gone and left no record of its model is not replaced on the charter\'s model: it stops with a reason and stays retired; with the record it starts on it', async () => {
    await retire(h.root);
    const api = h.paseo.api as any;
    const ref = api.agents.ref.bind(api.agents);
    const gone = { ...api, agents: { ...api.agents, ref: (id: string) => (id === 'a-coder' ? { refresh: async () => { throw new Error('agent not found'); }, current: () => undefined } : ref(id)) } };
    await expect(health.replaceNow(gone, h.team(), 'coder', 'new model')).rejects.toThrow(/model it ran on cannot be established/);
    expect(launches).toEqual([]);
    expect(h.team().charter!.members[0]).toMatchObject({ state: 'retired' });
    expect(h.team().charter!.members[0].kept).toBeUndefined();
    const team = h.team();
    team.charter!.members[0].resume!.launchedAs = 'opencode/anthropic/claude-sonnet-4-6';
    h.store.save(team);
    await health.replaceNow(gone, h.team(), 'coder', 'new model');
    expect(launches).toHaveLength(1);
    expect(launches[0].options).toMatchObject({ existing: true });
    expect(h.team().charter!.members[0].kept).toEqual({ provider: 'opencode/anthropic/claude-sonnet-4-6' });
  });

  test('a retired member replaced by the orchestrator is not called the user\'s decision', async () => {
    const id = await retire(h.root);
    await health.replaceNow(h.paseo.api, h.team(), 'coder', 'x', { origin: 'recovery' });
    expect((launches[0].input as { brief: string }).brief).not.toContain('user');
    expect(sendsTo('a-new-1').find(text => text.includes('You replace') && text.includes(id))).not.toContain('user');
    expect(history()).toContain('replaced by the orchestrator');
  });

  test('G18: a retired member is started fresh by a reset (worded as new work, no user, no hand-over), and is not when it holds a task', async () => {
    await retire(h.root);
    await expect(health.replaceNow(h.paseo.api, h.team(), 'coder', 'reset for G12', { origin: 'reset' })).rejects.toThrow(/was not reset: it got a task while it was being checked/);
    expect(launches).toEqual([]);
    expect(h.team().charter!.members[0].state).toBe('retired');
    const team = h.team();
    const open = (h.service as any).store.list('guess').map((task: { id: string }) => task.id);
    for (const id of open) await h.call('orchestrator', 'task_cancel', { taskId: id });
    expect(team.charter!.members[0].state).toBe('retired');
    await health.replaceNow(h.paseo.api, h.team(), 'coder', 'reset for G12', { origin: 'reset' });
    const brief = (launches[0].input as { brief: string }).brief;
    expect(brief).toContain('whose conversation was closed because new, unrelated work follows');
    expect(brief).not.toContain('user');
    expect(history()).toContain('retired, started fresh for new work (reset for G12)');
    expect(h.team().charter!.members[0].state).toBe('active');
  });

  test('a worktree that is gone is made again from the kept branch, and the new agent starts in it', async () => {
    const root = realPath(mkdtempSync(join(tmpdir(), 'agent-teams-replace-')));
    try {
      const r = makeRepo(root);
      git(r.repo, 'branch', 'feat/coder');
      h.paseo.worktreeRoot = r.worktrees;
      h.paseo.workspaces.set('wks_1', { id: 'wks_1', name: 'Guess', directory: r.repo, metadata: {} });
      const team = h.team();
      team.directory = r.repo;
      h.store.save(team);
      await retire(join(r.worktrees, 'gone'));
      const team2 = h.team();
      team2.charter!.members[0].checkout = { path: join(r.worktrees, 'gone'), branch: 'feat/coder', repo: r.repo };
      h.store.save(team2);
      const result = await health.replaceNow(h.paseo.api, h.team(), 'coder', 'x');
      expect(result.replaced).toBe(true);
      const used = (launches[0].options as { reuseWorktree: { path: string; branch: string } }).reuseWorktree;
      expect(used.branch).toBe('feat/coder');
      expect(existsSync(used.path)).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('G7: a replacement that moves the member to a new model is started with the allowed-models check on (the list is read when it starts); one that keeps its model is not', async () => {
    await retire(h.root);
    await health.replaceNow(h.paseo.api, h.team(), 'coder', 'new model', { strictModel: true });
    expect(launches.at(-1)!.options).toMatchObject({ existing: false });
  });

  test('a start that fails leaves the member retired as it was, so resume_member still works', async () => {
    await retire(h.root);
    launchFails = () => 'no such model';
    await expect(health.replaceNow(h.paseo.api, h.team(), 'coder', 'x', { strictModel: true })).rejects.toThrow('no such model');
    expect(h.team().charter!.members[0]).toMatchObject({ state: 'retired', resume: { agentId: 'a-coder' } });
    expect(h.team().members.map(m => m.label)).toEqual(['orchestrator']);
  });

  test('a member that is neither on the roster nor retired is still refused', async () => {
    await expect(health.replaceNow(h.paseo.api, h.team(), 'ghost', 'x')).rejects.toThrow('has no agent on the team');
  });
});

describe('healing', () => {
  beforeEach(() => setup());

  test('a reload that brings the agent back sends it its tasks again, and nothing replaces it', async () => {
    const id = await sendTask();
    coder().status = 'closed';
    coder().onReload = () => { coder().status = 'idle'; };
    health = new Health({ ...(health as any).deps, sleep: async () => { coder().status = 'running'; } });
    const result = await health.revive(h.paseo.api, h.team(), 'coder');
    expect(result).toMatchObject({ agentId: 'a-coder', replaced: false, openTasks: [id] });
    expect(h.paseo.calls.reload).toEqual(['a-coder']);
    expect(launches).toEqual([]);
    expect(sendsTo('a-coder').some(text => text.includes('restarted you') && text.includes(id))).toBe(true);
    expect(notes().trim()).toBe('');
    expect(history()).toContain('reloaded');
    expect(paneOpens).toEqual([]);
  });

  test('a reload that does not help replaces the member: tasks and worktree move over, the orchestrator hears one line', async () => {
    const id = await sendTask();
    coder().status = 'error';
    coder().lastError = 'bad model';
    const team = h.team();
    const worktree = { path: h.root, branch: 'feat/coder', repo: '/repo', workspaceId: 'wks_9' } as never;
    team.members.find(m => m.label === 'coder')!.worktree = worktree;
    h.store.save(team);
    const result = await health.revive(h.paseo.api, h.team(), 'coder');
    expect(result).toMatchObject({ agentId: 'a-new-1', replaced: true, openTasks: [id] });
    expect(launches).toEqual([{ input: expect.objectContaining({ member: 'coder', brief: expect.stringContaining('take over') }), options: { reuseWorktree: worktree, defaultModel: false, existing: true } }]);
    expect(h.paseo.calls.archive).toEqual(['a-coder']);
    expect(paneCloses).toEqual(['a-coder']);
    expect(paneOpens).toEqual([]);
    expect(entry().agentId).toBe('a-new-1');
    expect(h.team().charter!.members[0]).toMatchObject({ state: 'active', agentId: 'a-new-1' });
    expect(sendsTo('a-new-1').some(text => text.includes('You replace an earlier coder') && text.includes(id))).toBe(true);
    const told = notes();
    expect(told).toContain('Replacing coder with a new worker');
    expect(told).not.toContain('bad model');
    expect(history()).toContain('bad model');
  });

  test('a replacement of a member with open tasks gets the resume note after the brief; with nothing recorded for it, the brief is what it was', async () => {
    const id = await sendTask();
    coder().status = 'error';
    coder().lastError = 'bad model';
    const team = h.team();
    team.members.find(m => m.label === 'coder')!.worktree = { path: h.root, branch: 'feat/coder', repo: '/repo', workspaceId: 'wks_9' } as never;
    h.store.save(team);
    await health.revive(h.paseo.api, h.team(), 'coder');
    const brief = (launches[0].input as { brief: string }).brief;
    const [head, note] = brief.split('\n\n');
    expect(head).toBe('You take over as coder from an earlier coder whose agent stopped working. Its worktree and branch are yours now: run git log and git status first, and carry on from what is there. Your open tasks follow as a prompt; answer them with task_update.');
    expect(note).toContain('## Resume note for coder');
    expect(brief).toContain(`${id} submitted orchestrator→coder`);
    expect(brief).toContain(`worktree ${h.root} (branch feat/coder)`);
    expect(brief).not.toContain('do it');
    expect(Buffer.byteLength(note, 'utf8')).toBeLessThanOrEqual(RESUME_NOTE_MAX_BYTES);

    setup();
    coder().status = 'error';
    coder().lastError = 'bad model';
    launches.length = 0;
    await health.revive(h.paseo.api, h.team(), 'coder');
    expect((launches[0].input as { brief: string }).brief).toBe('You take over as coder from an earlier coder whose agent stopped working. Your open tasks follow as a prompt; answer them with task_update.');

    setup();
    await sendTask();
    coder().status = 'error';
    coder().lastError = 'bad model';
    launches.length = 0;
    const list = (h.service as any).store.list.bind((h.service as any).store);
    (h.service as any).store.list = (id: string) => { if (new Error().stack?.includes('withResumeNote')) throw new Error('unreadable'); return list(id); };
    await health.revive(h.paseo.api, h.team(), 'coder');
    expect((launches[0].input as { brief: string }).brief).toBe('You take over as coder from an earlier coder whose agent stopped working. Your open tasks follow as a prompt; answer them with task_update.');
  });

  test('G18 C3, C5: a reset starts a fresh agent for the same member in its worktree, with the resume note as the brief, and tells no one', async () => {
    const id = await sendTask();
    await h.call('coder', 'task_update', { taskId: id, state: 'completed', message: 'done' });
    const team = h.team();
    team.members.find(m => m.label === 'coder')!.worktree = { path: h.root, branch: 'feat/coder', repo: '/repo', workspaceId: 'wks_9' } as never;
    h.store.save(team);
    const result = await health.replaceNow(h.paseo.api, h.team(), 'coder', 'reset for G12', { origin: 'reset' });
    expect(result).toMatchObject({ agentId: 'a-new-1', replaced: true, openTasks: [] });
    expect(launches).toHaveLength(1);
    expect(launches[0].options).toEqual({ reuseWorktree: { path: h.root, branch: 'feat/coder', repo: '/repo', workspaceId: 'wks_9' }, defaultModel: false, existing: true });
    const brief = (launches[0].input as { brief: string; member: string });
    expect(brief.member).toBe('coder');
    const [head, note] = brief.brief.split('\n\n');
    expect(head).toBe('You take over as coder from an earlier coder whose conversation was closed because new, unrelated work follows. Its worktree and branch are yours now: run git log and git status first, and carry on from what is there. The orchestrator sends the new work next, as a task; answer it with task_update.');
    expect(note).toContain('## Resume note for coder');
    expect(brief.brief).toContain(`completed, latest first: ${id}`);
    expect(brief.brief).toContain("none of your tasks is open");
    expect(brief.brief).toContain(`worktree ${h.root} (branch feat/coder)`);
    expect(Buffer.byteLength(note, 'utf8')).toBeLessThanOrEqual(RESUME_NOTE_MAX_BYTES);
    expect(h.paseo.calls.archive).toContain('a-coder');
    expect(h.team().members.find(m => m.label === 'coder')!.agentId).toBe('a-new-1');
    expect(h.team().charter!.members[0].state).toBe('active');
    expect(history()).toContain('reset for G12');
    expect(history()).not.toContain('user');
    expect(notes()).not.toContain('Replacing coder');
    expect(sendsTo('a-new-1').filter(text => text.startsWith('[team]'))).toEqual([]);
  });

  describe('G18: a reset that cannot happen changes nothing the user hears of', () => {
    const withWorktree = () => {
      const team = h.team();
      team.members.find(m => m.label === 'coder')!.worktree = { path: h.root, branch: 'feat/coder', repo: '/repo', workspaceId: 'wks_9' } as never;
      h.store.save(team);
    };
    const failing = (archive: () => Promise<void>) => { const api = h.paseo.api as any; const ref = api.agents.ref.bind(api.agents); return { ...api, agents: { ...api.agents, ref: (id: string) => ({ ...ref(id), archive }) } }; };

    test('C4: a task that arrived while the checks ran stops the reset before anything is archived or started', async () => {
      withWorktree();
      await sendTask();
      await expect(health.replaceNow(h.paseo.api, h.team(), 'coder', 'reset for G12', { origin: 'reset' })).rejects.toThrow(/coder was not reset: it got a task \(T-1\) while it was being checked/);
      expect(launches).toEqual([]);
      expect(h.paseo.calls.archive).toEqual([]);
      expect(h.team().members.find(m => m.label === 'coder')!.agentId).toBe('a-coder');
      expect(history()).toContain('not reset');
    });

    test('C5: a start that fails leaves the member retired with its old session to resume, and no notice to the orchestrator or the user', async () => {
      withWorktree();
      launchFails = () => 'no such model';
      await expect(health.replaceNow(h.paseo.api, h.team(), 'coder', 'reset for G12', { origin: 'reset' })).rejects.toThrow(/was not reset: no such model; its earlier session is archived, resume_member brings it back/);
      expect(h.team().members.find(m => m.label === 'coder')).toBeUndefined();
      expect(h.team().charter!.members[0]).toMatchObject({ state: 'retired', resume: { agentId: 'a-coder', branch: 'feat/coder' } });
      expect(notes()).not.toContain('no new worker could be started');
      expect(notes()).not.toContain('Replacing coder');
    });

    test('C3: an archive that fails puts the old agent back on the roster and starts nothing', async () => {
      withWorktree();
      await expect(health.replaceNow(failing(async () => { throw new Error('daemon busy'); }), h.team(), 'coder', 'reset for G12', { origin: 'reset' })).rejects.toThrow(/was not reset: its old session could not be archived \(daemon busy\)/);
      expect(launches).toEqual([]);
      expect(h.team().members.find(m => m.label === 'coder')).toMatchObject({ agentId: 'a-coder', label: 'coder' });
      expect(h.team().charter!.members[0].state).toBe('active');
      expect(notes()).not.toContain('could not be started');
    });
  });

  test('a member named like an Object property, with no task and no record, gets the plain brief', () => {
    expect((health as any).withResumeNote('BRIEF', h.team(), 'constructor')).toBe('BRIEF');
  });

  test('a swap the user asked for and one the orchestrator made on a verified failure are worded truthfully: brief, hand-over, history', async () => {
    for (const origin of ['user', 'recovery'] as const) {
      setup();
      const id = await sendTask();
      coder().status = 'error';
      coder().lastError = 'bad model';
      launches.length = 0;
      await health.replaceNow(h.paseo.api, h.team(), 'coder', 'bad model', { origin });
      const brief = (launches[0].input as { brief: string }).brief;
      const handOver = sendsTo('a-new-1').find(text => text.includes('You replace an earlier coder') && text.includes(id))!;
      if (origin === 'user') {
        expect(brief).toContain('that the user had replaced');
        expect(handOver).toContain("at the user's request");
        expect(history()).not.toContain('by the orchestrator');
      } else {
        expect(brief).not.toContain('the user');
        expect(handOver).not.toContain('user');
        expect(history()).toContain('replaced by the orchestrator after the plugin verified it');
        expect(notes()).toBe('');
      }
    }
  });

  test('when the first start fails, there is no second start on the provider default: the member keeps its model and the replacement gives up (D250)', async () => {
    await sendTask();
    coder().status = 'closed';
    launchFails = options => (options.defaultModel ? undefined : 'coder could not start with opencode/x: model not found');
    await expect(health.revive(h.paseo.api, h.team(), 'coder')).rejects.toThrow(/could not be replaced: coder could not start/);
    expect(launches.map(l => (l.options as any).defaultModel)).toEqual([false]);
  });

  test('when no member can be started, the tasks wait as input-required and the orchestrator is told why', async () => {
    const id = await sendTask();
    coder().status = 'closed';
    launchFails = () => 'no provider';
    await expect(health.revive(h.paseo.api, h.team(), 'coder')).rejects.toThrow(/could not be replaced: no provider/);
    const task = (await h.call('orchestrator', 'task_get', { taskId: id }));
    expect(task.json.state).toBe('input-required');
    expect(task.json.history[1].text).toContain('launch_member coder again');
    expect(notes()).toContain('no new worker could be started');
    expect(h.team().members.map(m => m.label)).toEqual(['orchestrator']);
    expect(h.team().charter!.members[0].state).toBe('planned');
  });

  test('a healthy member is left alone: revive gives nothing back', async () => {
    expect(await health.revive(h.paseo.api, h.team(), 'coder')).toBeUndefined();
    expect(h.paseo.calls.reload).toEqual([]);
  });

  test('resume_member on a member whose agent is dead brings it back instead of "on the team already"', async () => {
    await sendTask();
    coder().status = 'closed';
    const retirer = new Retirer({ store: h.store, tasks: h.service, windows, health });
    const outcome = await retirer.resume(h.paseo.api, 'guess', 'coder');
    expect(outcome).toMatchObject({ label: 'coder', agentId: 'a-new-1' });
    coder().status = 'idle';
    h.paseo.addAgent('a-new-1');
    await expect(retirer.resume(h.paseo.api, 'guess', 'coder')).rejects.toThrow(/on the team already/);
  });
});

describe('G19 C4: a dead member is archived and resumed with its conversation and branch before any fresh one', () => {
  const withWorktree = () => {
    const team = h.team();
    team.members.find(m => m.label === 'coder')!.worktree = { path: h.root, branch: 'feat/coder', repo: '/repo', workspaceId: 'wks_9' } as never;
    team.charter!.members[0].checkout = { path: h.root, branch: 'feat/coder', repo: '/repo', workspaceId: 'wks_9' } as never;
    h.store.save(team);
  };
  const withRestore = () => {
    const retirer: Retirer = new Retirer({ store: h.store, tasks: h.service, windows, health: { revive: (...args) => health.revive(...args) } });
    health = new Health({ ...(health as any).deps, restore: (paseo: any, team: any, member: any, why: string) => retirer.restore(paseo, team, member, why) });
  };
  beforeEach(() => { setup(); withRestore(); });

  test('a closed agent that cannot be reloaded comes back as the same agent: archived, unarchived by a message, tasks handed back, nothing launched', async () => {
    withWorktree();
    const id = await sendTask();
    coder().status = 'closed';
    coder().reloadError = new Error('cannot load');
    const result = await health.revive(h.paseo.api, h.team(), 'coder');
    expect(result).toMatchObject({ agentId: 'a-coder', replaced: false, openTasks: [id] });
    expect(launches).toEqual([]);
    expect(h.paseo.calls.archive).toEqual(['a-coder']);
    expect(h.paseo.calls.unarchive).toEqual(['a-coder']);
    expect(h.team().members.find(m => m.label === 'coder')).toMatchObject({ agentId: 'a-coder', worktree: { path: h.root, branch: 'feat/coder' } });
    expect(h.team().charter!.members[0]).toMatchObject({ state: 'active', agentId: 'a-coder' });
    expect(sendsTo('a-coder').some(text => text.includes(id))).toBe(true);
    expect(history()).toContain('its session was archived and resumed with its conversation and branch');
    expect(notes()).not.toContain('Replacing coder');
  });

  test('the order is reload first, then resume, then a fresh member: a reload that works archives nothing', async () => {
    coder().status = 'closed';
    coder().onReload = () => { coder().status = 'idle'; };
    await expect(health.revive(h.paseo.api, h.team(), 'coder')).resolves.toMatchObject({ agentId: 'a-coder', replaced: false });
    expect(h.paseo.calls.archive).toEqual([]);
    expect(launches).toEqual([]);
  });

  test('an agent Paseo no longer has cannot be resumed: the member is on the roster as it was and a fresh one replaces it', async () => {
    await sendTask();
    coder().status = 'closed';
    coder().reloadError = new Error('cannot load');
    const api = h.paseo.api as any;
    const ref = api.agents.ref.bind(api.agents);
    const gone = { ...api, agents: { ...api.agents, ref: (id: string) => (id === 'a-coder' ? { ...ref(id), refresh: async () => { throw new Error('agent not found'); }, archive: async () => { throw new Error('unknown agent a-coder'); } } : ref(id)) } };
    const team = h.team();
    team.members.find(m => m.label === 'coder')!.launchedAs = 'opencode/anthropic/claude-sonnet-5-5';
    h.store.save(team);
    await expect(health.heal(gone, h.team(), entry(), { kind: 'dead', reason: 'its agent no longer exists' })).resolves.toMatchObject({ replaced: true });
    expect(launches).toHaveLength(1);
    expect(h.team().members.find(m => m.label === 'coder')!.agentId).toBe('a-new-1');
  });

  test('an agent that cannot be archived leaves the member as it was and the replacement goes on', async () => {
    await sendTask();
    coder().status = 'closed';
    coder().reloadError = new Error('cannot load');
    h.paseo.archiveError = new Error('daemon busy');
    await expect(health.revive(h.paseo.api, h.team(), 'coder')).resolves.toMatchObject({ replaced: true });
    expect(h.paseo.calls.unarchive).toEqual([]);
  });

  test('a member resumed and dead again within ten minutes is replaced, not resumed in a loop; after that it is resumed again', async () => {
    const die = () => { coder().status = 'closed'; coder().reloadError = new Error('cannot load'); };
    die();
    await expect(health.revive(h.paseo.api, h.team(), 'coder')).resolves.toMatchObject({ agentId: 'a-coder', replaced: false });
    die();
    await expect(health.revive(h.paseo.api, h.team(), 'coder')).resolves.toMatchObject({ replaced: true });
    expect(h.paseo.calls.archive).toEqual(['a-coder', 'a-coder']);
    expect(launches).toHaveLength(1);
    const fresh = h.team().members.find(m => m.label === 'coder')!.agentId;
    offset = 11 * 60_000;
    h.paseo.agents.get(fresh)!.status = 'closed';
    h.paseo.agents.get(fresh)!.reloadError = new Error('cannot load');
    await expect(health.revive(h.paseo.api, h.team(), 'coder')).resolves.toMatchObject({ agentId: fresh, replaced: false });
    expect(launches).toHaveLength(1);
  });

  test('a member that Paseo archives again after the resume (it could not load it) is not left retired: a fresh member replaces it', async () => {
    await sendTask();
    coder().status = 'closed';
    coder().reloadError = new Error('cannot load');
    const api = h.paseo.api as any;
    const ref = api.agents.ref.bind(api.agents);
    const stubborn = { ...api, agents: { ...api.agents, ref: (id: string) => { const r = ref(id); return id === 'a-coder' ? { ...r, send: async (...args: unknown[]) => { await (r as any).send(...args); coder().archivedAt = 'again'; } } : r; } } };
    await expect(health.revive(stubborn, h.team(), 'coder')).resolves.toMatchObject({ replaced: true });
    expect(h.team().members.find(m => m.label === 'coder')!.agentId).toBe('a-new-1');
  });
});

describe('G19: reset_member on a member whose model the plugin cannot establish', () => {
  beforeEach(() => setup());

  test('the charter\'s model is the answer (the default worker model when the charter names none); every other replacement still stops', async () => {
    const id = await sendTask();
    await h.call('coder', 'task_update', { taskId: id, state: 'completed', message: 'done' });
    coder().provider = 'opencode';
    await expect(health.replaceNow(h.paseo.api, h.team(), 'coder', 'the user asked')).rejects.toThrow(/cannot be established/);
    expect(launches).toEqual([]);
    await expect(health.replaceNow(h.paseo.api, h.team(), 'coder', 'reset for G12', { origin: 'reset' })).resolves.toMatchObject({ replaced: true });
    expect(h.team().charter!.members[0].kept).toEqual({ provider: 'opencode/anthropic/claude-sonnet-5-5' });
  });

  test('a charter model is used as written, and a recorded model still wins over it', async () => {
    const team = h.team();
    team.charter!.members[0].model = 'openrouter/openai/gpt-6.2-sol';
    h.store.save(team);
    coder().provider = 'opencode';
    await health.replaceNow(h.paseo.api, h.team(), 'coder', 'reset for G12', { origin: 'reset' });
    expect(h.team().charter!.members[0].kept).toEqual({ provider: 'opencode/openrouter/openai/gpt-6.2-sol' });

    setup();
    const again = h.team();
    again.charter!.members[0].model = 'openrouter/openai/gpt-6.2-sol';
    again.members.find(m => m.label === 'coder')!.launchedAs = 'opencode/anthropic/claude-sonnet-4-6';
    h.store.save(again);
    coder().provider = 'opencode';
    await health.replaceNow(h.paseo.api, h.team(), 'coder', 'reset for G12', { origin: 'reset' });
    expect(h.team().charter!.members[0].kept).toEqual({ provider: 'opencode/anthropic/claude-sonnet-4-6' });
  });
});

describe('G19: reset_member when Paseo no longer has the old agent', () => {
  beforeEach(() => setup());

  test('a stale roster entry is reset: the missing agent counts as archived, and any other archive failure still rolls the reset back', async () => {
    const id = await sendTask();
    await h.call('coder', 'task_update', { taskId: id, state: 'completed', message: 'done' });
    h.paseo.archiveError = new Error('daemon busy');
    await expect(health.replaceNow(h.paseo.api, h.team(), 'coder', 'reset for G12', { origin: 'reset' })).rejects.toThrow(/could not be archived/);
    expect(launches).toEqual([]);
    expect(entry().agentId).toBe('a-coder');

    h.paseo.archiveError = new Error('unknown agent a-coder');
    h.paseo.agents.delete('a-coder');
    await expect(health.replaceNow(h.paseo.api, h.team(), 'coder', 'reset for G12', { origin: 'reset' })).resolves.toMatchObject({ replaced: true });
    expect(launches).toHaveLength(1);
    expect(h.team().charter!.members[0].kept).toEqual({ provider: 'opencode/anthropic/claude-sonnet-5-5' });
  });
});

describe('noticing', () => {
  beforeEach(() => setup());

  test('a sweep is armed by work, heals what it finds and re-arms only while tasks are open', async () => {
    await sendTask();
    health.watch(h.paseo.api, 'guess');
    health.watch(h.paseo.api, 'guess');
    expect(timers.filter(t => !t.canceled)).toHaveLength(1);
    expect(timers[0].ms).toBe(60_000);
    coder().status = 'closed';
    timers[0].fn();
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(launches).toHaveLength(1);
    expect(entry().agentId).toBe('a-new-1');
    expect(timers).toHaveLength(2);
    await h.call('orchestrator', 'task_cancel', { taskId: h.service.openTasksOf('guess', 'coder')[0].id });
    timers[1].fn();
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(timers).toHaveLength(2);
  });

  test('the close hook of a member looks again soon; the orchestrator is not looked at', () => {
    health.onClosed(h.paseo.api, { id: 'a-coder', metadata: { team: { id: 'Guess', label: 'coder' } } } as never);
    health.onClosed(h.paseo.api, { id: 'a-orchestrator', metadata: { team: { id: 'Guess', label: 'orchestrator' } } } as never);
    expect(timers.map(t => t.ms)).toEqual([5000]);
  });

  test('a member being retired or resumed is skipped', async () => {
    setup({ busy: () => true });
    await sendTask();
    coder().status = 'closed';
    health.watch(h.paseo.api, 'guess');
    timers[0].fn();
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(launches).toEqual([]);
    expect(h.paseo.calls.reload).toEqual([]);
  });
});

describe('a member that runs and runs is flagged after 30 minutes, never touched (G11)', () => {
  let told: Array<{ title: string; text?: string; kind?: string }>;
  let ps: string;
  const sweep = async () => { timers.filter(t => !t.canceled).pop()!.fn(); await new Promise(resolve => setTimeout(resolve, 30)); };
  const run = async (file: string) => (file === 'ps' ? ps : 'p100\nn/wt/coder\np200\nn/wt/coder\n');
  const line = (pid: number, ppid: number, age: string, command: string) => `${pid} ${ppid} ${age} 0.0 0:01.00 ${command}\n`;
  beforeEach(() => {
    told = [];
    ps = line(200, 1, '2:10:00', 'npm test') + line(201, 200, '2:09:58', 'node /wt/coder/node_modules/.bin/vitest.mjs run');
    setup({ censusRun: run, teller: { tell: async entry => { told.push(entry as never); return undefined as never; } } });
  });
  const start = async () => {
    await sendTask();
    const team = h.team();
    team.members.find(m => m.label === 'coder')!.worktree = { path: '/wt/coder', branch: 'b', repo: '/repo' } as never;
    h.store.save(team);
    coder().status = 'running';
    coder().updatedAt = new Date(Date.now() + offset - 140 * 60_000).toISOString();
    health.watch(h.paseo.api, 'guess');
  };

  test('a running member whose turn is 2 h old is told once to the user and the orchestrator, with what it waits on, and nothing is done to it', async () => {
    await start();
    for (let i = 0; i < 3; i++) await sweep();
    expect(told).toHaveLength(1);
    expect(told[0]).toMatchObject({ kind: 'notice', title: 'coder may be hung' });
    expect(told[0].text).toContain('The oldest process under its worktree is node (pid 201');
    expect(told[0].text).toContain('nothing was stopped');
    expect(h.service.drainNotes({ team: h.team(), label: 'orchestrator' } as never).join('\n')).toContain('[team] hung? coder has been in one turn');
    expect(launches).toEqual([]);
    expect(h.paseo.calls.reload).toEqual([]);
    expect(paneCloses).toEqual([]);
    expect(existsSync(join(h.store.folder('guess'), 'HISTORY.md'))).toBe(false);
  });

  test('the report is kept where team_state and aoo status read it, until the member goes idle (G11 N1b)', async () => {
    await start();
    await sweep();
    expect(told).toHaveLength(1);
    const records = () => readHung(h.store.folder('guess'));
    expect(records()).toEqual([expect.objectContaining({ label: 'coder', agentId: 'a-coder', line: expect.stringContaining('coder has been in one turn') })]);
    expect(JSON.stringify(records())).not.toMatch(/\bnpm\b.*--/);
    coder().pendingPermissions = [{ id: 'p', name: 'x', kind: 'tool' }] as never;
    await sweep();
    expect(records()).toHaveLength(1);
    coder().pendingPermissions = [] as never;
    coder().status = 'idle';
    await sweep();
    expect(records()).toEqual([]);
  });

  test('a record is cleared when a new turn begins, and nothing is recorded when nothing is told', async () => {
    await start();
    await sweep();
    expect(readHung(h.store.folder('guess'))).toHaveLength(1);
    coder().updatedAt = new Date(Date.now() + offset - 5 * 60_000).toISOString();
    await sweep();
    expect(readHung(h.store.folder('guess'))).toEqual([]);
  });

  test('a permission wait in the middle of a reported turn does not rearm it: one notice for the turn', async () => {
    await start();
    await sweep();
    expect(told).toHaveLength(1);
    coder().pendingPermissions = [{ id: 'p', name: 'x', kind: 'tool' }] as never;
    await sweep();
    coder().pendingPermissions = [] as never;
    await sweep();
    await sweep();
    expect(told).toHaveLength(1);
    ps = line(200, 1, '0:38:00', 'npm test');
    coder().updatedAt = new Date(Date.now() + offset - 40 * 60_000).toISOString();
    await sweep();
    expect(told).toHaveLength(2);
  });

  test('a turn under 30 minutes, an idle member and a member waiting on a permission are not flagged', async () => {
    await start();
    coder().updatedAt = new Date(Date.now() + offset - 10 * 60_000).toISOString();
    await sweep();
    coder().updatedAt = new Date(Date.now() + offset - 140 * 60_000).toISOString();
    coder().status = 'idle';
    await sweep();
    coder().status = 'running';
    coder().pendingPermissions = [{ id: 'p', name: 'x', kind: 'tool' }] as never;
    await sweep();
    expect(told).toEqual([]);
  });

  test('a member on another host has no worktree here to read: it is not flagged', async () => {
    await start();
    const team = h.team();
    team.members.find(m => m.label === 'coder')!.serverId = 'srv_other';
    h.store.save(team);
    await sweep();
    expect(told).toEqual([]);
  });

  test('two sweeps that overlap (a send or a close hook schedules another while one runs) tell the user once', async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>(resolve => { release = resolve; });
    let reads = 0;
    setup({ censusRun: async file => { if (file === 'ps') { reads++; await gate; } return run(file); }, teller: { tell: async entry => { told.push(entry as never); return undefined as never; } } });
    await start();
    const first = timers.filter(t => !t.canceled).pop()!;
    first.fn();
    await new Promise(resolve => setTimeout(resolve, 10));
    health.watch(h.paseo.api, 'guess', 1);
    timers.filter(t => !t.canceled).pop()!.fn();
    await new Promise(resolve => setTimeout(resolve, 10));
    release();
    await new Promise(resolve => setTimeout(resolve, 60));
    expect(reads).toBe(1);
    expect(told).toHaveLength(1);
  });

  test('a member with nothing under its worktree is not told: a long model call is not a hung process', async () => {
    ps = '';
    await start();
    await sweep();
    expect(told).toEqual([]);
  });

  test('a turn that moved on while the census was read is not told: the agent is idle, or has started a fresh turn', async () => {
    await start();
    ps = line(200, 1, '2:09:58', 'vitest');
    const moves: Array<() => void> = [() => { coder().status = 'idle'; }, () => { coder().updatedAt = new Date(Date.now() + offset).toISOString(); }];
    for (const move of moves) {
      health = new Health({ ...(health as any).deps, censusRun: async (file: string) => { move(); return run(file); } });
      coder().status = 'running';
      coder().updatedAt = new Date(Date.now() + offset - 140 * 60_000).toISOString();
      health.watch(h.paseo.api, 'guess');
      await sweep();
    }
    expect(told).toEqual([]);
    // the same sweep with nothing moving is told: the probe is what stopped it
    health = new Health({ ...(health as any).deps, censusRun: run });
    coder().status = 'running';
    coder().updatedAt = new Date(Date.now() + offset - 140 * 60_000).toISOString();
    health.watch(h.paseo.api, 'guess');
    await sweep();
    expect(told).toHaveLength(1);
  });

  test('the notice, the orchestrator\'s note and the log carry no argument of the process: not a token, a URL or a path', async () => {
    const logs: string[] = [];
    ps = line(200, 1, '2:09:58', 'curl -H Authorization:Bearer-SECRET9 https://example.com/?key=SECRET9 --data @/Users/me/private.txt');
    setup({ censusRun: run, log: m => logs.push(m), teller: { tell: async entry => { told.push(entry as never); return undefined as never; } } });
    await start();
    await sweep();
    expect(told).toHaveLength(1);
    const everything = [JSON.stringify(told), notes(), h.service.drainNotes({ team: h.team(), label: 'orchestrator' } as never).join('\n'), logs.join('\n')].join('\n');
    expect(everything).toContain('curl (pid 200');
    expect(everything).not.toMatch(/SECRET9|Bearer|example\.com|private\.txt/);
  });

  test('a script-like argument does not become the process name in any notice', async () => {
    ps = line(200, 1, '2:09:58', 'node --require SECRET9.js /Users/me/key-SECRET9.mjs');
    setup({ censusRun: run, teller: { tell: async entry => { told.push(entry as never); return undefined as never; } } });
    await start();
    await sweep();
    expect(told).toHaveLength(1);
    expect(JSON.stringify(told)).toContain('node (pid 200');
    expect(JSON.stringify(told)).not.toMatch(/SECRET9|Users|\.mjs/);
  });
});

describe('a provider that refuses the turns (G7 C4)', () => {
  const LIMIT = 'Workspace monthly budget of $10000.00 exceeded';
  let told: Array<{ title: string; text?: string; kind?: string }>;
  let logs: string[];
  const sweep = async () => { timers.filter(t => !t.canceled).pop()!.fn(); await new Promise(resolve => setTimeout(resolve, 30)); };
  beforeEach(() => {
    told = [];
    logs = [];
    setup({ log: message => logs.push(message), teller: { tell: async entry => { told.push(entry as never); return undefined as never; } } });
  });

  test('an agent in error on a budget or quota is not restarted every minute: one back-off, one inbox entry, one note to the orchestrator', async () => {
    await sendTask();
    coder().status = 'error';
    coder().lastError = LIMIT;
    health.watch(h.paseo.api, 'guess');
    for (let i = 0; i < 4; i++) await sweep();
    expect(launches).toEqual([]);
    expect(h.paseo.calls.reload).toEqual([]);
    expect(told).toHaveLength(1);
    expect(told[0]).toMatchObject({ kind: 'notice', title: 'coder cannot run: provider budget or quota' });
    expect(told[0].text).toContain(LIMIT);
    expect(notes()).toContain('coder cannot run');
    // The next look is when the back-off ends, not in a minute.
    expect(timers.filter(t => !t.canceled).pop()!.ms).toBeGreaterThan(29 * 60_000);
  });

  test('when the back-off ends the member is restarted once; a turn that fails the same way doubles it and tells nobody again', async () => {
    await sendTask();
    coder().status = 'error';
    coder().lastError = LIMIT;
    health.watch(h.paseo.api, 'guess');
    await sweep();
    expect(launches).toEqual([]);
    offset = 31 * 60_000;
    await sweep();
    expect(launches).toHaveLength(1);
    await health.turnEnded(h.paseo.api, { id: 'a-new-1', metadata: { team: { id: 'Guess', label: 'coder' } } } as never, { kind: 'failed', message: LIMIT });
    const before = launches.length;
    offset = 31 * 60_000 + 45 * 60_000;
    await sweep();
    expect(launches).toHaveLength(before);
    expect(told).toHaveLength(1);
  });

  test('a failed turn whose error is a provider limit blocks it too, and a completed turn lifts the block', async () => {
    await sendTask();
    const agent = { id: 'a-coder', metadata: { team: { id: 'Guess', label: 'coder' } } } as never;
    await health.turnEnded(h.paseo.api, agent, { kind: 'failed', message: LIMIT });
    coder().status = 'error';
    coder().lastError = 'anything';
    expect(await health.inspect(h.paseo.api, 'guess', entry())).toMatchObject({ kind: 'blocked' });
    await health.turnEnded(h.paseo.api, agent, { kind: 'completed' });
    expect(await health.inspect(h.paseo.api, 'guess', entry())).toMatchObject({ kind: 'dead' });
  });

  test('a model that is unavailable: reloaded twice, then held back for 30 minutes with one inbox entry, not a rebind of its tools every minute', async () => {
    await sendTask();
    coder().onReload = () => { coder().status = 'idle'; };
    health = new Health({ ...(health as any).deps, sleep: async () => { coder().status = 'running'; } });
    coder().status = 'error';
    coder().lastError = 'Model unavailable: anthropic/claude-sonnet-5-5';
    const stays = () => { coder().status = 'error'; coder().lastError = 'Model unavailable: anthropic/claude-sonnet-5-5'; };
    health.watch(h.paseo.api, 'guess');
    for (let i = 0; i < 6; i++) { stays(); await sweep(); }
    expect(h.paseo.calls.reload).toHaveLength(2);
    expect(launches).toEqual([]);
    expect(told).toHaveLength(1);
    expect(told[0].text).toContain('Model unavailable');
    expect(told[0]).toMatchObject({ title: 'coder cannot run: its model is unavailable' });
    expect(told[0].text).not.toMatch(/budget|quota/i);
    expect(told[0].text).toContain('switch the member');
    expect(notes()).toContain('coder cannot run');
    expect(history()).toContain('its model was unavailable: it is not known to work yet');
    expect(history()).not.toContain('Model unavailable: anthropic/claude-sonnet-5-5); its agent was reloaded and is working again');
    expect(timers.filter(t => !t.canceled).pop()!.ms).toBeGreaterThan(29 * 60_000);
  });

  describe('the always-on orchestrator whose model cannot answer (G7: x-api-key header is required, ENOTFOUND, Model unavailable)', () => {
    const orchestrator = { id: 'a-orchestrator', metadata: { team: { id: 'Guess', label: 'orchestrator' } } } as never;
    const faultFile = () => readFault(h.store.folder('guess'));

    test('a stubbed "x-api-key header is required" turn tells the user once, records the fault for the terminal, and a completed turn clears it', async () => {
      await sendTask();
      const stub = '[System Error] x-api-key header is required';
      expect(providerFault(stub)).toMatchObject({ kind: 'auth' });
      await health.turnEnded(h.paseo.api, orchestrator, { kind: 'failed', message: stub });
      await health.turnEnded(h.paseo.api, orchestrator, { kind: 'failed', message: stub });
      expect(told).toHaveLength(1);
      expect(told[0]).toMatchObject({ kind: 'notice', title: 'orchestrator cannot run: provider sign-in or account error' });
      expect(told[0].text).toContain('x-api-key header is required');
      expect(faultFile()).toMatchObject({ agentId: 'a-orchestrator', kind: 'auth', message: stub });
      await health.turnEnded(h.paseo.api, orchestrator, { kind: 'completed' });
      expect(faultFile()).toBeUndefined();
    });

    test('a lost connection is told at the third failed turn in a row, never at the first; a completed turn resets the count', async () => {
      await sendTask();
      const net = "Can't reach api.anthropic.com: getaddrinfo ENOTFOUND api.anthropic.com";
      await health.turnEnded(h.paseo.api, orchestrator, { kind: 'failed', message: net });
      await health.turnEnded(h.paseo.api, orchestrator, { kind: 'failed', message: 'Timed out waiting for response headers' });
      expect(told).toEqual([]);
      // Told only at the third turn, but on record from the first: the state word and the watchdog read the record.
      expect(faultFile()).toMatchObject({ kind: 'network' });
      await health.turnEnded(h.paseo.api, orchestrator, { kind: 'completed' });
      expect(faultFile()).toBeUndefined();
      await health.turnEnded(h.paseo.api, orchestrator, { kind: 'failed', message: net });
      await health.turnEnded(h.paseo.api, orchestrator, { kind: 'failed', message: net });
      expect(told).toEqual([]);
      await health.turnEnded(h.paseo.api, orchestrator, { kind: 'failed', message: net });
      expect(told).toHaveLength(1);
      expect(told[0]).toMatchObject({ title: 'orchestrator cannot run: its model provider cannot be reached' });
      expect(told[0].text).toMatch(/Check the connection/);
      expect(faultFile()).toMatchObject({ kind: 'network' });
    });

    test('"Model unavailable" on three turns in a row raises it as an unavailable model; one failed turn is already on record', async () => {
      await sendTask();
      await health.turnEnded(h.paseo.api, orchestrator, { kind: 'failed', message: 'Model unavailable: anthropic/claude-sonnet-5-5' });
      expect(told).toEqual([]);
      expect(faultFile()).toMatchObject({ kind: 'unavailable' });
      await health.turnEnded(h.paseo.api, orchestrator, { kind: 'completed' });
      for (let i = 0; i < 3; i++) await health.turnEnded(h.paseo.api, orchestrator, { kind: 'failed', message: 'Model unavailable: anthropic/claude-sonnet-5-5' });
      expect(told).toHaveLength(1);
      expect(told[0]).toMatchObject({ title: 'orchestrator cannot run: its model is unavailable' });
      expect(faultFile()).toMatchObject({ kind: 'unavailable' });
    });

    test('an error that is no provider fault records nothing', async () => {
      await sendTask();
      await health.turnEnded(h.paseo.api, orchestrator, { kind: 'failed', message: 'tool call failed: file not found' });
      expect(told).toEqual([]);
      expect(faultFile()).toBeUndefined();
    });
  });

  describe('a provider that does not accept the account or key (OpenRouter "User not found")', () => {
    const AUTH = '{"error":{"message":"User not found.","code":401}}';
    const agent = { id: 'a-coder', metadata: { team: { id: 'Guess', label: 'coder' } } } as never;
    const orchestratorSends = () => h.paseo.sends.filter(send => send.agentId === 'a-orchestrator');
    const orchestratorNotes = () => notes();

    test('a failed turn tells the user and the orchestrator at once, with a title that names the sign-in', async () => {
      await sendTask();
      await health.turnEnded(h.paseo.api, agent, { kind: 'failed', message: AUTH });
      expect(told).toHaveLength(1);
      expect(told[0]).toMatchObject({ kind: 'notice', title: 'coder cannot run: provider sign-in or account error' });
      expect(told[0].text).toContain('User not found');
      expect(told[0].text).toMatch(/Sign in to the provider again or fix its API key/);
      expect(told[0].text).not.toMatch(/budget|quota/i);
      const note = orchestratorNotes();
      expect(note).toContain('coder cannot run: its model provider does not accept the account or key');
      expect(note).toContain('the user gets an inbox notice');
    });

    test('the orchestrator is prompted at once (not only left a note), once, and a repeat prompts nothing', async () => {
      await sendTask();
      const before = orchestratorSends().length;
      await health.turnEnded(h.paseo.api, agent, { kind: 'failed', message: AUTH });
      const sent = orchestratorSends().slice(before);
      expect(sent).toHaveLength(1);
      expect(sent[0].text).toContain('coder cannot run: its model provider does not accept the account or key');
      await health.turnEnded(h.paseo.api, agent, { kind: 'failed', message: AUTH });
      expect(orchestratorSends().slice(before)).toHaveLength(1);
    });

    test('a send to the orchestrator that hangs does not hold back the inbox notice', async () => {
      await sendTask();
      const release: Array<() => void> = [];
      const original = h.service.notifyOrchestrator.bind(h.service);
      h.service.notifyOrchestrator = () => new Promise<void>(resolve => { release.push(resolve); });
      try {
        const turn = health.turnEnded(h.paseo.api, agent, { kind: 'failed', message: AUTH });
        await new Promise(resolve => setTimeout(resolve, 20));
        expect(told).toHaveLength(1);
        release.forEach(fn => fn());
        await turn;
      } finally {
        h.service.notifyOrchestrator = original;
      }
    });

    test('an orchestrator send that fails does not stop the inbox notice, and the failure is logged', async () => {
      await sendTask();
      h.service.notifyOrchestrator = async () => { throw new Error('daemon gone'); };
      await health.turnEnded(h.paseo.api, agent, { kind: 'failed', message: AUTH });
      expect(told).toHaveLength(1);
      expect(logs.join('\n')).toContain('could not tell the orchestrator about the provider fault: daemon gone');
    });

    test('a credential the error echoes does not reach the inbox, the orchestrator or the log', async () => {
      await sendTask();
      const secret = 'sk-or-v1-0123456789abcdef0123456789abcdef';
      await health.turnEnded(h.paseo.api, agent, { kind: 'failed', message: `401 Unauthorized: Incorrect API key provided: ${secret}. Authorization: Bearer ${secret}` });
      expect(told).toHaveLength(1);
      const everything = [JSON.stringify(told), notes(), logs.join('\n')].join('\n');
      expect(everything).not.toContain(secret);
      expect(everything).toContain('[redacted]');
    });

    test('once per member and kind: failed turns that repeat tell nobody again, and the member is not restarted', async () => {
      await sendTask();
      for (let i = 0; i < 5; i++) await health.turnEnded(h.paseo.api, agent, { kind: 'failed', message: AUTH });
      coder().status = 'error';
      coder().lastError = AUTH;
      health.watch(h.paseo.api, 'guess');
      for (let i = 0; i < 3; i++) await sweep();
      expect(told).toHaveLength(1);
      expect(launches).toEqual([]);
      expect(h.paseo.calls.reload).toEqual([]);
      expect(await health.inspect(h.paseo.api, 'guess', entry())).toMatchObject({ kind: 'blocked' });
    });

    test('an agent found in error with the text (no turn event seen) is told once too', async () => {
      await sendTask();
      coder().status = 'error';
      coder().lastError = 'Unauthorized: invalid API key';
      health.watch(h.paseo.api, 'guess');
      for (let i = 0; i < 4; i++) await sweep();
      expect(told).toHaveLength(1);
      expect(told[0].title).toBe('coder cannot run: provider sign-in or account error');
      expect(launches).toEqual([]);
    });

    test('a different kind of fault on the same member is told once as well; the first kind is not told again', async () => {
      await sendTask();
      await health.turnEnded(h.paseo.api, agent, { kind: 'failed', message: AUTH });
      await health.turnEnded(h.paseo.api, agent, { kind: 'failed', message: LIMIT });
      await health.turnEnded(h.paseo.api, agent, { kind: 'failed', message: AUTH });
      await health.turnEnded(h.paseo.api, agent, { kind: 'failed', message: LIMIT });
      expect(told.map(entry => entry.title)).toEqual(['coder cannot run: provider sign-in or account error', 'coder cannot run: provider budget or quota']);
    });

    test('another member with the same error is told on its own', async () => {
      await sendTask();
      await health.turnEnded(h.paseo.api, agent, { kind: 'failed', message: AUTH });
      await health.turnEnded(h.paseo.api, { id: 'a-other', metadata: { team: { id: 'Guess', label: 'reviewer' } } } as never, { kind: 'failed', message: AUTH });
      expect(told.map(entry => entry.title)).toEqual(['coder cannot run: provider sign-in or account error', 'reviewer cannot run: provider sign-in or account error']);
    });

    test('after a completed turn the sign-in is fixed: a later failure is a new outage and is told again', async () => {
      await sendTask();
      await health.turnEnded(h.paseo.api, agent, { kind: 'failed', message: AUTH });
      await health.turnEnded(h.paseo.api, agent, { kind: 'completed' });
      await health.turnEnded(h.paseo.api, agent, { kind: 'failed', message: AUTH });
      expect(told).toHaveLength(2);
    });

    test('a failed turn that is no provider fault, and a canceled turn, tell nobody', async () => {
      await sendTask();
      await health.turnEnded(h.paseo.api, agent, { kind: 'failed', message: 'socket closed' });
      await health.turnEnded(h.paseo.api, agent, { kind: 'failed', message: 'model not found: foo' });
      await health.turnEnded(h.paseo.api, agent, { kind: 'canceled', message: AUTH });
      expect(told).toEqual([]);
    });

    test('the orchestrator failing on it is told to the user only (no note to itself)', async () => {
      await sendTask();
      await health.turnEnded(h.paseo.api, { id: 'a-orch', metadata: { team: { id: 'Guess', label: 'orchestrator' } } } as never, { kind: 'failed', message: AUTH });
      expect(told).toHaveLength(1);
      expect(told[0].title).toBe('orchestrator cannot run: provider sign-in or account error');
      expect(orchestratorNotes()).not.toContain('cannot run');
    });
  });

  test('a member whose model came back (a completed turn) starts counting again', async () => {
    await sendTask();
    const agent = { id: 'a-coder', metadata: { team: { id: 'Guess', label: 'coder' } } } as never;
    for (let i = 0; i < 2; i++) { coder().status = 'error'; coder().lastError = 'Model unavailable: x'; await health.inspect(h.paseo.api, 'guess', entry()); }
    await health.turnEnded(h.paseo.api, agent, { kind: 'completed' });
    coder().status = 'error';
    coder().lastError = 'Model unavailable: x';
    expect(await health.inspect(h.paseo.api, 'guess', entry())).toMatchObject({ kind: 'dead' });
  });

  test('a bind conflict on an agent that is not in error is reloaded once the server was restarted, and not every sweep', async () => {
    await sendTask();
    coder().status = 'idle';
    coder().lastError = 'Cannot connect the Paseo tool bridge to OpenCode: Conflicting Paseo tool definition: tell_user';
    expect(await health.inspect(h.paseo.api, 'guess', entry())).toMatchObject({ kind: 'dead', reason: expect.stringContaining('its tools could not be bound to opencode') });
    expect(await health.inspect(h.paseo.api, 'guess', entry())).toBeUndefined();
    offset = 11 * 60_000;
    expect(await health.inspect(h.paseo.api, 'guess', entry())).toMatchObject({ kind: 'dead' });
  });

  test('a member in error with the bind conflict is reloaded once per 10 minutes too, not every sweep', async () => {
    await sendTask();
    coder().status = 'error';
    coder().lastError = 'Cannot connect the Paseo tool bridge to OpenCode: Conflicting Paseo tool definition: tell_user';
    expect(await health.inspect(h.paseo.api, 'guess', entry())).toMatchObject({ kind: 'dead', reason: expect.stringContaining('its tools could not be bound to opencode') });
    expect(await health.inspect(h.paseo.api, 'guess', entry())).toBeUndefined();
    offset = 11 * 60_000;
    expect(await health.inspect(h.paseo.api, 'guess', entry())).toMatchObject({ kind: 'dead' });
  });

  test('an unreachable server is no bind conflict', async () => {
    await sendTask();
    coder().status = 'idle';
    coder().lastError = 'Cannot reach OpenCode v2 server; agent_refresh_failed';
    expect(await health.inspect(h.paseo.api, 'guess', entry())).toBeUndefined();
  });

  test('another failure (a missing model, a closed agent) is healed as before', async () => {
    await sendTask();
    coder().status = 'error';
    coder().lastError = 'model not found: foo';
    health.watch(h.paseo.api, 'guess');
    await sweep();
    expect(launches).toHaveLength(1);
    expect(told).toEqual([]);
  });
});

describe('a member that is working is not a dead one', () => {
  const turnOf = (label: string) => ({ id: `a-${label}`, metadata: { team: { id: 'Guess', label } } });
  const stateOf = async (id: string) => (await h.call('orchestrator', 'task_get', { taskId: id })).json.state;
  beforeEach(() => setup());

  test('a task turns working by itself when the member starts its turn, with no task_update and no wake-up for the orchestrator', async () => {
    const id = await sendTask();
    h.paseo.sends.length = 0;
    expect(await stateOf(id)).toBe('submitted');
    h.service.turnBefore(turnOf('coder'));
    expect(await stateOf(id)).toBe('working');
    expect(sendsTo('a-orchestrator')).toEqual([]);
  });

  test('a member that commits for 40 minutes without calling task_update is neither dead nor silent, and is not replaced', async () => {
    const id = await sendTask();
    h.service.turnBefore(turnOf('coder'));
    coder().status = 'running';
    offset = 40 * 60_000;
    expect(await health.inspect(h.paseo.api, 'guess', entry())).toBeUndefined();
    // between turns it is idle, yet it ended a turn a minute ago and its task is working: still not flagged
    coder().status = 'idle';
    expect(await health.inspect(h.paseo.api, 'guess', entry())).toBeUndefined();
    health.watch(h.paseo.api, 'guess', 1);
    timers[timers.length - 1].fn();
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(launches).toEqual([]);
    expect(h.paseo.calls.reload).toEqual([]);
    expect(await stateOf(id)).toBe('working');
  });

  test('an idle agent that Paseo shows as recently changed is not silent even when the plugin saw no turn', async () => {
    await sendTask();
    offset = 10 * 60_000;
    coder().updatedAt = new Date(Date.now() + 9 * 60_000).toISOString();
    expect(await health.inspect(h.paseo.api, 'guess', entry())).toBeUndefined();
    coder().updatedAt = new Date(Date.now() - 60 * 60_000).toISOString();
    expect(await health.inspect(h.paseo.api, 'guess', entry())).toMatchObject({ kind: 'silent' });
  });

  test('an agent that is really closed is dead whatever its task says', async () => {
    await sendTask();
    h.service.turnBefore(turnOf('coder'));
    coder().status = 'closed';
    expect(await health.inspect(h.paseo.api, 'guess', entry())).toMatchObject({ kind: 'dead' });
  });

  test('agent_card shows the last turn, the open tasks by state, the worktree and the branch, so no git inspection is needed', async () => {
    await sendTask();
    h.service.turnBefore(turnOf('coder'));
    const team = h.team();
    team.members.find(m => m.label === 'coder')!.worktree = { path: '/wt/coder', branch: 'feat/coder', repo: '/repo', workspaceId: 'w' } as never;
    h.store.save(team);
    const card = h.service.agentCards({ team: h.team(), label: 'orchestrator', agentId: 'a-orchestrator' }, 'coder');
    const meta = JSON.stringify(card);
    expect(meta).toContain('"worktree":"/wt/coder"');
    expect(meta).toContain('"branch":"feat/coder"');
    expect(meta).toContain('"turn":"running"');
    expect(meta).toMatch(/"lastActivityAt":"\d{4}-/);
    expect(meta).toContain('"openTasks":{"working":1}');
  });
});

describe('a peer that cannot be reached', () => {
  const reviewer = () => h.paseo.agents.get('a-reviewer')!;
  const peerSend = () => h.call('coder', 'task_send', { to: 'reviewer', message: 'please review' });

  test('a failed task_send to a peer tells the worker to carry on, raises "peer unreachable" to the orchestrator and replaces the peer', async () => {
    setup({}, true);
    reviewer().status = 'closed';
    h.paseo.sendError = new Error('agent is closed');
    const sent = await peerSend();
    h.paseo.sendError = undefined;
    const [{ taskId, warning }] = sent.json;
    expect(warning).toMatch(/reviewer is unreachable.*told the orchestrator.*Do not work around it/);
    await Promise.all(raised);
    expect(notes()).toContain('peer unreachable: reviewer (coder could not send it');
    expect(launches).toHaveLength(1);
    expect((launches[0].input as any).member).toBe('reviewer');
    expect(sendsTo('a-new-1').some(text => text.includes(taskId))).toBe(true);
    expect(notes()).toContain('Replacing reviewer with a new worker');
  });

  test('a peer that is merely running is not reloaded when a send to it fails', async () => {
    setup({}, true);
    reviewer().status = 'running';
    h.paseo.sendError = new Error('timeout');
    await peerSend();
    h.paseo.sendError = undefined;
    await Promise.all(raised);
    expect(h.paseo.calls.reload).toEqual([]);
    expect(launches).toEqual([]);
    expect(sendsTo('a-orchestrator')).toEqual([]);
    expect((await h.call('orchestrator', 'task_list')).text).toContain('peer unreachable: reviewer');
  });

  test('a peer task left submitted for two minutes raises "peer unreachable" from the sweep, sooner than the orchestrator\'s five', async () => {
    setup({}, true);
    const [{ taskId }] = (await peerSend()).json;
    const orchestratorTask = (await h.call('orchestrator', 'task_send', { to: 'coder', message: 'x' })).json[0].taskId;
    offset = 3 * 60_000;
    expect(await health.inspect(h.paseo.api, 'guess', h.team().members.find(m => m.label === 'coder')!)).toBeUndefined();
    const problem = await health.inspect(h.paseo.api, 'guess', h.team().members.find(m => m.label === 'reviewer')!);
    expect(problem).toMatchObject({ kind: 'silent', waitedOnBy: ['coder'], reason: expect.stringContaining(taskId) });
    expect(orchestratorTask).toBeTruthy();
    health.watch(h.paseo.api, 'guess', 1);
    timers[timers.length - 1].fn();
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(notes()).toContain('peer unreachable: reviewer (coder waits on it)');
    expect(launches.length + h.paseo.calls.reload.length).toBeGreaterThan(0);
  });

  test('a task sent is looked at after 15 seconds, and a later send does not push that out', () => {
    setup({}, true);
    health.taskSent(h.paseo.api, 'guess');
    health.watch(h.paseo.api, 'guess');
    health.taskSent(h.paseo.api, 'guess');
    expect(timers.filter(t => !t.canceled).map(t => t.ms)).toEqual([15_000]);
  });
});

describe('launch_member surfaces a start that fails', () => {
  let deps: LaunchDeps;
  beforeEach(() => {
    setup();
    const team = h.team();
    team.members = team.members.filter(m => m.label !== 'coder');
    team.charter!.members[0].state = 'planned';
    h.store.save(team);
    deps = { store: h.store, tasks: h.service, recordedWithinMs: 5, startCheckMs: 2000, sleep: async () => {}, health: { revive: (paseo, t, label) => health.revive(paseo, t, label) } };
  });

  test('an agent that ends up in error fails the launch with the reason, the model list, and nothing left running', async () => {
    h.paseo.api.workspaces.ref = ((id: string) => ({ id, agents: { create: async () => { const agent = h.paseo.addAgent('agent-x'); agent.status = 'error'; agent.lastError = 'ProviderModelNotFoundError: nope'; return { id: 'agent-x' }; } } })) as never;
    (h.paseo.api as any).providers = { listModels: async () => ({ models: [{ id: 'good-model' }, { id: 'old', legacy: true }] }) };
    await expect(launchMember(h.paseo.api, deps, h.team(), { member: 'coder' })).rejects.toThrow(/coder could not start with opencode\/anthropic\/claude-sonnet-5-5: ProviderModelNotFoundError: nope.*opencode offers: good-model/);
    expect(h.paseo.calls.archive).toEqual(['agent-x']);
    expect(h.team().members.map(m => m.label)).toEqual(['orchestrator']);
    expect(h.team().charter!.members[0].state).toBe('planned');
    expect(h.team().charter!.members[0].startFailure).toMatchObject({ reason: 'ProviderModelNotFoundError: nope' });
  });

  test('an agent that is closed straight away fails the same way; one that runs is fine', async () => {
    h.paseo.api.workspaces.ref = ((id: string) => ({ id, agents: { create: async () => { h.paseo.addAgent('agent-y').status = 'closed'; return { id: 'agent-y' }; } } })) as never;
    await expect(launchMember(h.paseo.api, deps, h.team(), { member: 'coder' })).rejects.toThrow(/its agent is closed/);
    h.paseo.api.workspaces.ref = ((id: string) => ({ id, agents: { create: async () => { h.paseo.addAgent('agent-z').status = 'running'; return { id: 'agent-z' }; } } })) as never;
    expect(await launchMember(h.paseo.api, deps, h.team(), { member: 'coder' })).toMatchObject({ agentId: 'agent-z' });
    expect(h.team().charter!.members[0].startFailure).toBeUndefined();
  });

  test('a member on the roster whose agent is dead is revived by launch_member instead of refused', async () => {
    const team = h.team();
    team.members.push({ label: 'coder', serverId: 'srv_1', agentId: 'a-coder', provider: 'opencode', addedAt: 'now' });
    team.charter!.members[0].state = 'active';
    h.store.save(team);
    coder().status = 'closed';
    const result = await launchMember(h.paseo.api, deps, h.team(), { member: 'coder' });
    expect(result).toMatchObject({ agentId: 'a-new-1', note: expect.stringContaining('replaced with a new worker') });
  });
});


describe('G9: a member that already exists keeps an off-list model (replace, self-heal), only a new one is refused', () => {
  const OFF = 'anthropic/claude-sonnet-4-6';
  const list = { models: [{ id: 'anthropic/claude-haiku-5-5' }, { id: 'openrouter/openai/gpt-6.2-sol' }] };
  let deps: LaunchDeps;
  const created = () => (h.paseo.calls.agentCreate as Array<{ config: { provider: string } }>).map(c => c.config.provider);

  beforeEach(() => {
    setup({ launch: (paseo, team, input, options) => launchMember(paseo, deps, team, input, options), allowedModels: () => list });
    deps = { store: h.store, tasks: h.service, recordedWithinMs: 5, startCheckMs: 2000, sleep: async () => {}, allowedModels: () => list, health: { revive: (paseo, t, label) => health.revive(paseo, t, label) } };
    const team = h.team();
    team.charter!.members[0].model = OFF;
    h.store.save(team);
    coder().provider = `opencode/${OFF}`;
  });

  test('replace of a running member on an off-list model starts its replacement on that model', async () => {
    coder().status = 'closed';
    const result = await health.replaceNow(h.paseo.api, h.team(), 'coder', 'the user asked');
    expect(result.replaced).toBe(true);
    expect(created()).toEqual([`opencode/${OFF}`]);
  });

  test('self-heal and launch_member of a dead member on the roster also bring it back on that model', async () => {
    coder().status = 'closed';
    const result = await launchMember(h.paseo.api, deps, h.team(), { member: 'coder' });
    expect(result).toMatchObject({ note: expect.stringContaining('replaced with a new worker') });
    expect(created()).toEqual([`opencode/${OFF}`]);
  });

  test('the same for a claude-provider member: its dead agent is replaced on its off-list model', async () => {
    const team = h.team();
    Object.assign(team.charter!.members[0], { provider: 'claude', model: 'claude-sonnet-4-6' });
    h.store.save(team);
    coder().provider = 'claude/claude-sonnet-4-6';
    coder().status = 'closed';
    expect((await health.replaceNow(h.paseo.api, h.team(), 'coder', 'the user asked')).replaced).toBe(true);
    expect(created()).toEqual(['claude/claude-sonnet-4-6']);
  });

  test('C6: when the first start of a replacement fails, an automatic replacement does not switch the member to the provider default: it gives up and says why; with no list too (D250)', async () => {
    await sendTask();
    const tried: boolean[] = [];
    const failing = (allowedModels: () => { models: { id: string }[] }) => new Health({
      ...(health as any).deps, allowedModels,
      launch: async (paseo: any, team: any, input: any, options: any) => {
        tried.push(options.defaultModel === true);
        if (!options.defaultModel) throw new Error(`coder could not start with opencode/${OFF}: model not found`);
        recordMember(h.store, team.id, { label: input.member, serverId: 'srv_1', agentId: 'a-default', provider: 'opencode', addedAt: 'now' });
        return { agentId: 'a-default', label: input.member, provider: 'opencode' };
      },
    });
    coder().status = 'closed';
    await expect(failing(() => list).revive(h.paseo.api, h.team(), 'coder')).rejects.toThrow(/could not be replaced: coder could not start with opencode\/anthropic\/claude-sonnet-4-6/);
    expect(tried).toEqual([false]);
    expect(created()).toEqual([]);
    expect(h.team().members.map(m => m.label)).toEqual(['orchestrator']);
    const team = h.team();
    recordMember(h.store, team.id, { label: 'coder', serverId: 'srv_1', agentId: 'a-coder', provider: 'opencode', addedAt: 'now' });
    tried.length = 0;
    h.paseo.addAgent('a-coder');
    coder().status = 'closed';
    await expect(failing(() => ({ models: [] })).revive(h.paseo.api, h.team(), 'coder')).rejects.toThrow(/could not be replaced/);
    expect(tried).toEqual([false]);
    expect(created()).toEqual([]);
  });

  /** A health whose replacement launches fail with `message` for the first `failures` starts, then go through launchMember. */
  const flaky = (failures: number, message = 'provider overloaded', allowedModels: () => any = () => list) => {
    let left = failures;
    return new Health({
      ...(health as any).deps, allowedModels,
      launch: async (paseo: any, team: any, input: any, options: any) => {
        if (left-- > 0) throw new Error(message);
        return launchMember(paseo, deps, team, input, options);
      },
    });
  };
  const charterOf = () => h.team().charter!.members.find(m => m.label === 'coder')!;

  test('C6: a replacement that failed leaves the member an existing one: launch_member starts it on its off-list model and the first start that works ends the record (#89 round 3)', async () => {
    await sendTask();
    coder().provider = `opencode/${OFF}`;
    coder().status = 'closed';
    await expect(flaky(5).revive(h.paseo.api, h.team(), 'coder')).rejects.toThrow(/could not be replaced: provider overloaded/);
    expect(h.team().members.map(m => m.label)).toEqual(['orchestrator']);
    expect(charterOf().kept).toEqual({ provider: `opencode/${OFF}` });
    const result = await launchMember(h.paseo.api, deps, h.team(), { member: 'coder' });
    expect(result.provider).toBe(`opencode/${OFF}`);
    expect(created()).toEqual([`opencode/${OFF}`]);
    expect(charterOf().kept).toBeUndefined();
  });

  test('C6: the member keeps what its old agent really ran on, not what the charter now says (a legacy member, or one that fell back to the default before the list existed)', async () => {
    await sendTask();
    const team = h.team();
    team.charter!.members[0].model = 'anthropic/claude-haiku-5-5';
    h.store.save(team);
    coder().provider = `opencode/${OFF}`;
    coder().status = 'closed';
    await expect(flaky(1).revive(h.paseo.api, h.team(), 'coder')).rejects.toThrow(/could not be replaced/);
    await launchMember(h.paseo.api, deps, h.team(), { member: 'coder' });
    expect(created()).toEqual([`opencode/${OFF}`]);
  });

  /** The Paseo of a daemon that has deleted agent `a-coder`: looking it up fails, archiving it does nothing. */
  const withCoderDeleted = () => {
    const api = h.paseo.api as any;
    const ref = api.agents.ref.bind(api.agents);
    return { ...api, agents: { ...api.agents, ref: (id: string) => (id === 'a-coder' ? { refresh: async () => { throw new Error('agent not found'); }, archive: async () => { throw new Error('agent not found'); }, current: () => undefined } : ref(id)) } };
  };

  test('C6: an agent that was deleted and left no record of its model is not replaced on the charter\'s or the default model: it stops, in one line, with nothing removed', async () => {
    await sendTask();
    coder().status = 'closed';
    await expect(health.replaceNow(withCoderDeleted(), h.team(), 'coder', 'the user asked')).rejects.toThrow(/the model coder ran on cannot be established.*amend coder/);
    expect(h.team().members.map(m => m.label)).toContain('coder');
    expect(charterOf().kept).toBeUndefined();
    expect(created()).toEqual([]);
    expect((await h.call('orchestrator', 'task_list')).text).toMatch(/input-required|waits for you|cannot be established/);
  });

  test('C6: a deleted agent whose start the plugin recorded (launchedAs on the roster) is replaced on exactly that model, not the charter\'s', async () => {
    coder().status = 'closed';
    const team = h.team();
    team.members.find(m => m.label === 'coder')!.launchedAs = 'opencode/openrouter/openai/gpt-6.2-sol';
    h.store.save(team);
    await expect(health.replaceNow(withCoderDeleted(), h.team(), 'coder', 'the user asked')).resolves.toMatchObject({ replaced: true });
    expect(created()).toEqual(['opencode/openrouter/openai/gpt-6.2-sol']);
  });

  test('C6: a claude member whose agent was deleted is replaced on the provider string the plugin recorded; with only the bare provider name and the charter\'s model it stops, whatever provider the charter names', async () => {
    const team = h.team();
    Object.assign(team.charter!.members[0], { provider: 'opencode', model: 'anthropic/claude-haiku-5-5' });
    team.members.find(m => m.label === 'coder')!.provider = 'claude';
    h.store.save(team);
    coder().status = 'closed';
    await expect(health.replaceNow(withCoderDeleted(), h.team(), 'coder', 'the user asked')).rejects.toThrow(/cannot be established/);
    expect(created()).toEqual([]);
    expect(h.team().members.map(m => m.label)).toContain('coder');
    expect(charterOf().kept).toBeUndefined();
    const again = h.team();
    again.members.find(m => m.label === 'coder')!.launchedAs = 'claude/claude-sonnet-4-6';
    h.store.save(again);
    await expect(health.replaceNow(withCoderDeleted(), h.team(), 'coder', 'the user asked')).resolves.toMatchObject({ replaced: true });
    expect(created()).toEqual(['claude/claude-sonnet-4-6']);
    expect(charterOf().kept).toBeUndefined();
  });

  test.each(['codex', 'claude', 'opencode', 'codex/'])('C6: a recorded provider that names no model (%s) is no identity: the replacement of a deleted agent stops before anything is created or looked up', async bare => {
    coder().status = 'closed';
    const team = h.team();
    team.members.find(m => m.label === 'coder')!.launchedAs = bare;
    h.store.save(team);
    await expect(health.replaceNow(withCoderDeleted(), h.team(), 'coder', 'the user asked')).rejects.toThrow(/cannot be established/);
    expect(created()).toEqual([]);
    expect(h.team().members.map(m => m.label)).toContain('coder');
    expect(charterOf().kept).toBeUndefined();
  });

  test('C6: a kept marker with a bare provider is no identity either: a launch of that member stops before the model list is read', async () => {
    const team = h.team();
    team.charter!.members[0].kept = { provider: 'codex' };
    team.charter!.members[0].state = 'planned';
    team.members = team.members.filter(m => m.label !== 'coder');
    h.store.save(team);
    await expect(launchMember(h.paseo.api, deps, h.team(), { member: 'coder' }, { existing: true })).rejects.toThrow(/not recorded in full \("codex"\)/);
    expect(created()).toEqual([]);
  });

  test('C6: an old marker that has no provider in it (kept: {}) is no record: a launch of that member stops, and a replacement looks for the record again', async () => {
    const team = h.team();
    team.charter!.members[0].kept = {};
    team.charter!.members[0].state = 'planned';
    team.members = team.members.filter(m => m.label !== 'coder');
    h.store.save(team);
    await expect(launchMember(h.paseo.api, deps, h.team(), { member: 'coder' }, { existing: true })).rejects.toThrow(/ran before, but the model it ran on is not recorded in full/);
    expect(created()).toEqual([]);
  });

  test('C6: an amend that asked for a new model (the user\'s decision, checked against the list) starts the replacement on the charter\'s model, with no marker left', async () => {
    coder().provider = `opencode/${OFF}`;
    const team = h.team();
    team.charter!.members[0].model = 'anthropic/claude-haiku-5-5';
    h.store.save(team);
    coder().status = 'closed';
    await expect(flaky(1).replaceNow(h.paseo.api, h.team(), 'coder', 'the user changed the model', { strictModel: true })).rejects.toThrow();
    expect(charterOf().kept).toBeUndefined();
    await launchMember(h.paseo.api, deps, h.team(), { member: 'coder' });
    expect(created()).toEqual(['opencode/anthropic/claude-haiku-5-5']);
  });

  test('G7: the allowed list is read again after the worktree is made: a model taken off meanwhile is not started, and the worktree is archived', async () => {
    const r = makeRepo(h.root);
    h.paseo.worktreeRoot = r.worktrees;
    const team = h.team();
    team.members = team.members.filter(m => m.label !== 'coder');
    team.charter!.members[0].state = 'planned';
    team.charter!.members[0].model = 'anthropic/claude-haiku-5-5';
    team.charter!.members[0].worktree = true;
    team.charter!.repo = r.repo;
    h.store.save(team);
    let current = list;
    const slow = { ...deps, allowedModels: () => current, git: async (cwd: string, args: string[]) => { const out = await runGit(cwd, args); if (args[0] === 'worktree') current = { models: [{ id: 'openrouter/openai/gpt-6.2-sol' }] }; return out; } };
    await expect(launchMember(h.paseo.api, slow, h.team(), { member: 'coder' })).rejects.toThrow(/Not launched: coder: the model "anthropic\/claude-haiku-5-5" is not on the user's allowed-models list/);
    expect(created()).toEqual([]);
    expect(current).not.toBe(list);
  });

  test('a new member (never started) on the same model is refused, and nothing is created', async () => {
    const team = h.team();
    team.members = team.members.filter(m => m.label !== 'coder');
    team.charter!.members[0].state = 'planned';
    h.store.save(team);
    await expect(launchMember(h.paseo.api, deps, h.team(), { member: 'coder' })).rejects.toThrow(/Not launched: coder: the model "anthropic\/claude-sonnet-4-6" is not on the user's allowed-models list/);
    expect(created()).toEqual([]);
  });
});

describe('T-1362: a reset of a worktree member that has no worktree on record plans its worktree before anything is archived', () => {
  beforeEach(() => setup());
  const needsWorktree = () => h.store.update('guess', team => { team.charter!.members[0].worktree = true; });

  test('a team folder that is not a repository, and an agent not in a worktree: the reset is refused naming how to set one, and the member keeps its session and its place', async () => {
    needsWorktree();
    await expect(health.replaceNow(h.paseo.api, h.team(), 'coder', 'reset for G12', { origin: 'reset' })).rejects.toThrow(/coder was not reset: .*Name the repository coder's worktree is made from/s);
    expect(launches).toEqual([]);
    expect(h.paseo.calls.archive).toEqual([]);
    expect(paneCloses).toEqual([]);
    expect(entry().agentId).toBe('a-coder');
    expect(h.team().charter!.members[0].state).toBe('active');
    expect(history()).toContain('not reset');
  });

  test('with the charter naming a repository the reset goes on, and the new worktree is the launch\'s to make', async () => {
    needsWorktree();
    const r = makeRepo(h.root);
    h.store.update('guess', team => { team.charter!.repo = r.repo; });
    await expect(health.replaceNow(h.paseo.api, h.team(), 'coder', 'reset for G12', { origin: 'reset' })).resolves.toMatchObject({ replaced: true });
    expect(launches).toHaveLength(1);
    expect(h.paseo.calls.archive).toEqual(['a-coder']);
  });

  test('a charter that names no repository: the new worktree is made from the repository the member\'s own worktree belongs to', async () => {
    needsWorktree();
    const r = makeRepo(h.root);
    const mine = join(r.worktrees, 'coder-old');
    git(r.repo, 'worktree', 'add', '-q', '-b', 'coder-old', mine);
    h.paseo.agents.get('a-coder')!.cwd = mine;
    await expect(health.replaceNow(h.paseo.api, h.team(), 'coder', 'reset for G12', { origin: 'reset' })).resolves.toMatchObject({ replaced: true });
    expect(launches).toHaveLength(1);
    expect((launches[0].options as { worktreeRepo?: string }).worktreeRepo).toBe(realPath(r.repo));
    expect(h.paseo.calls.archive).toEqual(['a-coder']);
  });

  test('the worktree the roster has no record of is guarded like a recorded one: unpushed work in it stops the reset (the agent in a folder inside it, a repository named), nothing archived', async () => {
    needsWorktree();
    const r = makeRepo(h.root);
    const mine = join(r.worktrees, 'coder-old');
    git(r.repo, 'worktree', 'add', '-q', '-b', 'coder-old', mine);
    writeFileSync(join(mine, 'work.txt'), 'x\n');
    git(mine, 'add', '.');
    git(mine, 'commit', '-qm', 'work');
    mkdirSync(join(mine, 'packages', 'plugin'), { recursive: true });
    h.paseo.agents.get('a-coder')!.cwd = join(mine, 'packages', 'plugin');
    h.store.update('guess', team => { team.charter!.repo = r.repo; });
    await expect(health.replaceNow(h.paseo.api, h.team(), 'coder', 'reset for G12', { origin: 'reset' })).rejects.toThrow(/coder was not reset: its worktree .*coder-old is not safe to start over from: .*push/s);
    expect(launches).toEqual([]);
    expect(h.paseo.calls.archive).toEqual([]);
    expect(entry().agentId).toBe('a-coder');
  });

  test('an agent that is in no worktree (a team folder that is not a repository): the worktrees the member named in its task updates give the repository, the latest one still there', async () => {
    needsWorktree();
    const r = makeRepo(h.root);
    const old = join(r.worktrees, 'coder-old');
    const gone = join(r.worktrees, 'coder-gone');
    git(r.repo, 'worktree', 'add', '-q', '-b', 'coder-old', old);
    const named = (path: string) => { const t = h.service.store.create('guess', { from: 'orchestrator', to: 'coder', message: 'do it' }); h.service.store.update('guess', t.id, { by: 'coder', state: 'TASK_STATE_COMPLETED' as never, message: 'done', artifacts: [{ name: 'worktree', parts: [{ text: path }] }] }); };
    named(old);
    named(gone);
    expect(h.service.worktreesOf('guess', 'coder')).toEqual([gone, old]);
    await expect(health.replaceNow(h.paseo.api, h.team(), 'coder', 'reset for G12', { origin: 'reset' })).resolves.toMatchObject({ replaced: true });
    expect((launches[0].options as { worktreeRepo?: string }).worktreeRepo).toBe(realPath(r.repo));
    expect(h.paseo.calls.archive).toEqual(['a-coder']);
  });

  test('the latest worktree reported is the one used, by when it was reported, not by which task changed last: unpushed work in it stops the reset though an older, clean one was closed later', async () => {
    needsWorktree();
    const r = makeRepo(h.root);
    const clean = join(r.worktrees, 'coder-a');
    const busy = join(r.worktrees, 'coder-b');
    git(r.repo, 'worktree', 'add', '-q', '-b', 'coder-a', clean);
    git(r.repo, 'worktree', 'add', '-q', '-b', 'coder-b', busy);
    writeFileSync(join(busy, 'work.txt'), 'x\n');
    git(busy, 'add', '.');
    git(busy, 'commit', '-qm', 'work');
    const first = h.service.store.create('guess', { from: 'orchestrator', to: 'coder', message: 'one' });
    const second = h.service.store.create('guess', { from: 'orchestrator', to: 'coder', message: 'two' });
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-12-22T10:00:00Z'));
      h.service.store.update('guess', first.id, { by: 'coder', state: 'TASK_STATE_WORKING' as never, artifacts: [{ name: 'worktree', parts: [{ text: clean }] }] });
      vi.setSystemTime(new Date('2026-12-22T11:00:00Z'));
      h.service.store.update('guess', second.id, { by: 'coder', state: 'TASK_STATE_COMPLETED' as never, message: 'done', artifacts: [{ name: 'worktree', parts: [{ text: busy }] }] });
      vi.setSystemTime(new Date('2026-12-22T12:00:00Z'));
      h.service.store.update('guess', first.id, { by: 'coder', state: 'TASK_STATE_COMPLETED' as never, message: 'done' });
    } finally {
      vi.useRealTimers();
    }
    expect(h.service.worktreesOf('guess', 'coder')).toEqual([busy, clean]);
    await expect(health.replaceNow(h.paseo.api, h.team(), 'coder', 'reset for G12', { origin: 'reset' })).rejects.toThrow(/coder was not reset: its worktree .*coder-b is not safe to start over from/s);
    expect(h.paseo.calls.archive).toEqual([]);
  });

  test('every worktree the member named is gone, and the agent is in none: the reset is refused naming how to set a repository, nothing archived', async () => {
    needsWorktree();
    const t = h.service.store.create('guess', { from: 'orchestrator', to: 'coder', message: 'do it' });
    h.service.store.update('guess', t.id, { by: 'coder', state: 'TASK_STATE_COMPLETED' as never, message: 'done', artifacts: [{ name: 'worktree', parts: [{ text: join(h.root, 'nowhere') }] }] });
    await expect(health.replaceNow(h.paseo.api, h.team(), 'coder', 'reset for G12', { origin: 'reset' })).rejects.toThrow(/coder was not reset: .*Name the repository/s);
    expect(h.paseo.calls.archive).toEqual([]);
  });

  test('the worktree a task update named is guarded too: unpushed work in it stops the reset', async () => {
    needsWorktree();
    const r = makeRepo(h.root);
    const mine = join(r.worktrees, 'coder-old');
    git(r.repo, 'worktree', 'add', '-q', '-b', 'coder-old', mine);
    writeFileSync(join(mine, 'work.txt'), 'x\n');
    git(mine, 'add', '.');
    git(mine, 'commit', '-qm', 'work');
    const t = h.service.store.create('guess', { from: 'orchestrator', to: 'coder', message: 'do it' });
    h.service.store.update('guess', t.id, { by: 'coder', state: 'TASK_STATE_COMPLETED' as never, message: 'done', artifacts: [{ name: 'worktree', parts: [{ text: mine }] }] });
    await expect(health.replaceNow(h.paseo.api, h.team(), 'coder', 'reset for G12', { origin: 'reset' })).rejects.toThrow(/coder was not reset: its worktree .*coder-old is not safe to start over from/s);
    expect(h.paseo.calls.archive).toEqual([]);
  });

  test('a repository the charter names is used as it is: the agent\'s own is not looked up', async () => {
    needsWorktree();
    const r = makeRepo(h.root);
    h.store.update('guess', team => { team.charter!.repo = r.repo; });
    await health.replaceNow(h.paseo.api, h.team(), 'coder', 'reset for G12', { origin: 'reset' });
    expect((launches[0].options as { worktreeRepo?: string }).worktreeRepo).toBeUndefined();
  });

  test('a task that arrives while the worktree is being planned stops the reset before anything is archived', async () => {
    h.cleanup();
    let arrived = false;
    setup({ git: async (cwd, args) => { if (!arrived) { arrived = true; await sendTask(); } return runGit(cwd, args); } });
    needsWorktree();
    const r = makeRepo(h.root);
    h.store.update('guess', team => { team.charter!.repo = r.repo; });
    await expect(health.replaceNow(h.paseo.api, h.team(), 'coder', 'reset for G12', { origin: 'reset' })).rejects.toThrow(/coder was not reset: it got a task while its new worktree was being checked/);
    expect(arrived).toBe(true);
    expect(launches).toEqual([]);
    expect(h.paseo.calls.archive).toEqual([]);
    expect(entry().agentId).toBe('a-coder');
    expect(h.team().charter!.members[0].state).toBe('active');
  });

  test('a member with a worktree on record, or none wanted, is not checked: nothing changes for them', async () => {
    await expect(health.replaceNow(h.paseo.api, h.team(), 'coder', 'reset for G12', { origin: 'reset' })).resolves.toMatchObject({ replaced: true });
    expect(launches).toHaveLength(1);
  });
});

describe('an always-on orchestrator that sits in one turn for long is told to the user, never touched (G7)', () => {
  let told: Array<{ title: string; text?: string; kind?: string }>;
  const orchestrator = { id: 'a-orchestrator', metadata: { team: { id: 'Guess', label: 'orchestrator' } } } as never;
  const tick = async () => { const timer = timers.filter(t => !t.canceled).pop()!; timer.fn(); await new Promise(resolve => setTimeout(resolve, 20)); return timer.ms; };
  const records = () => readHung(h.store.folder('guess'));
  beforeEach(() => {
    told = [];
    setup({ teller: { tell: async entry => { told.push(entry as never); return undefined as never; } } });
    h.store.update('guess', team => { (team as { alwaysOn?: unknown }).alwaysOn = { dailyBudget: 5, since: '2026-12-01T00:00:00.000Z' }; });
    h.paseo.agents.get('a-orchestrator')!.status = 'running';
  });

  test('45 minutes in one turn with no team tool call: one notice to the user and a record for the state word, nothing reloaded or stopped', async () => {
    health.turnBegan(h.paseo.api, orchestrator);
    expect(timers.filter(t => !t.canceled).pop()!.ms).toBe(45 * 60_000);
    offset = 46 * 60_000;
    await tick();
    expect(told).toHaveLength(1);
    expect(told[0]).toMatchObject({ kind: 'notice', title: expect.stringContaining('the orchestrator may be hung') });
    expect(told[0]!.text).toMatch(/one turn for 46 minutes.*paseo agent stop a-orches/s);
    expect(records()).toEqual([expect.objectContaining({ label: 'orchestrator', agentId: 'a-orchestrator' })]);
    expect(h.paseo.calls.reload).toEqual([]);
    expect(launches).toEqual([]);
    expect(h.paseo.sends.filter(x => x.agentId === 'a-orchestrator')).toEqual([]);
  });

  test('a team tool call moves the quiet on; the end of the turn cancels the look and withdraws the record', async () => {
    health.turnBegan(h.paseo.api, orchestrator);
    offset = 40 * 60_000;
    h.service.presence.toolCalled('a-orchestrator', Date.now() + offset);
    offset = 46 * 60_000;
    expect(await tick()).toBeGreaterThan(30 * 60_000);
    expect(told).toEqual([]);
    offset = 100 * 60_000;
    await tick();
    expect(records()).toHaveLength(1);
    health.turnOver(orchestrator);
    expect(records()).toEqual([]);
    expect(timers[timers.length - 1]!.canceled).toBe(true);
  });

  test('a turn that ends while the look awaits its settings is not reported', async () => {
    h.cleanup();
    setup({ teller: { tell: async entry => { told.push(entry as never); return undefined as never; } }, noSignOfLifeMs: async () => { health.turnOver(orchestrator); return 30 * 60_000; } });
    h.store.update('guess', team => { (team as { alwaysOn?: unknown }).alwaysOn = { dailyBudget: 5, since: '2026-12-01T00:00:00.000Z' }; });
    h.paseo.agents.get('a-orchestrator')!.status = 'running';
    health.turnBegan(h.paseo.api, orchestrator);
    offset = 46 * 60_000;
    await tick();
    expect(told).toEqual([]);
    expect(records()).toEqual([]);
  });

  test('a normal team, a member and an idle orchestrator are not looked at', async () => {
    h.store.update('guess', team => { delete (team as { alwaysOn?: unknown }).alwaysOn; });
    health.turnBegan(h.paseo.api, orchestrator);
    expect(timers).toEqual([]);
    h.store.update('guess', team => { (team as { alwaysOn?: unknown }).alwaysOn = { dailyBudget: 5, since: '2026-12-01T00:00:00.000Z' }; });
    health.turnBegan(h.paseo.api, { id: 'a-coder', metadata: { team: { id: 'Guess', label: 'coder' } } } as never);
    expect(timers).toEqual([]);
    health.turnBegan(h.paseo.api, orchestrator);
    h.paseo.agents.get('a-orchestrator')!.status = 'idle';
    offset = 60 * 60_000;
    await tick();
    expect(told).toEqual([]);
  });
});
