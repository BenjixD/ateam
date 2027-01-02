// `team takeover`: the user lost a team's orchestrator session and opened a new one. One command moves the team, looks at the members and
// hands the new orchestrator what to bring back; it changes nothing with --dry-run and refuses a live old orchestrator without --force.
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { activate } from '../../server/adopt/activate';
import { adoptTeam } from '../../server/adopt/adopt';
import { teamIdForSession } from '../../server/adopt/ids';
import type { AgentInfo } from '../../server/adopt/paseo';
import { readRequest, teamOf, writeRequest } from '../../server/adopt/state';
import { sessionTakeover, type SessionTakeoverAgent } from '../../server/adopt/sessionTakeover';
import { autoTarget, type TakeoverDeps, takeoverTeam, teamForDirectory } from '../../server/adopt/takeover';
import { describeTakeover } from '../../server/adopt/takeoverCommand';
import { projectDir } from '../../server/shared';
import { TaskStore } from '../../server/tasks/TaskStore';
import { TeamStore } from '../../server/team/store';
import { FlowPaseo } from '../helpers/adoptFake';

const OLD = 'ses_d8087a0aeffeF7R9plmHWOF0SV';
const NEW = 'ses_d76071501ffdisjZaxtKWWb9p8';
const OTHER = 'ses_e9198b1bfffgjkAybLuXCa0c9q';
const OLD_ID = teamIdForSession(OLD);

let root: string;
let env: NodeJS.ProcessEnv;
let store: TeamStore;
let helpers: Array<{ id: string; sendRequest: boolean }>;
let sessions: Record<string, string>;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'agent-teams-adopt-')));
  env = { AGENT_TEAMS_HOME: join(root, 'home') };
  store = new TeamStore(join(env.AGENT_TEAMS_HOME!, 'teams'));
  helpers = [];
  sessions = {};
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const deps = (paseo: FlowPaseo): TakeoverDeps & Record<string, any> => ({
  readSession: async (id: string) => ({ id, directory: sessions[id] ?? join(root, 'elsewhere') }),
  connect: async () => paseo,
  store,
  scheduleActivation: (id: string, options?: { sendRequest: boolean }) => { helpers.push({ id, sendRequest: options?.sendRequest ?? true }); },
  now: () => new Date('2026-12-30T00:00:00Z'),
});

const agent = (id: string, status: string, extra: Partial<AgentInfo> = {}): AgentInfo => ({
  id, provider: 'opencode-team', cwd: root, workspaceId: 'ws', status, archived: false, labels: {}, metadata: {}, ...extra,
});

/** A team whose orchestrator session (OLD) is adopted, with a project, a charter and members: coder-1 alive, coder-2 dead, reviewer retired, coder-3 never started. */
async function teamWithMembers(paseo: FlowPaseo) {
  const dir = projectDir(OLD_ID, env);
  sessions[OLD] = join(root, 'elsewhere');
  await adoptTeam(deps(paseo) as never, { sessionId: OLD, env });
  sessions[OLD] = dir;
  await adoptTeam(deps(paseo) as never, { sessionId: OLD, env });
  const worktree = (label: string) => ({ path: join(root, `wt-${label}`), branch: `feat/${label}`, repo: join(root, 'repo') });
  mkdirSync(join(root, 'wt-coder-1'));
  for (const [label, status] of [['coder-1', 'idle'], ['coder-2', 'closed']] as const) paseo.agents.set(`ag-${label}`, agent(`ag-${label}`, status));
  store.update(OLD_ID, team => {
    team.members.push(
      { label: 'coder-1', serverId: team.serverId, agentId: 'ag-coder-1', provider: 'opencode', worktree: worktree('coder-1'), addedAt: 'x' },
      { label: 'coder-2', serverId: team.serverId, agentId: 'ag-coder-2', provider: 'opencode', worktree: worktree('coder-2'), addedAt: 'x' },
    );
    team.charter = {
      template: 't', approval: 'supervised', retire: 'auto', external: 'ask', externalTools: [], externalRead: [],
      members: [
        { label: 'coder-1', role: 'coder', worktree: true, checks: [], start: 'now', state: 'active' },
        { label: 'coder-2', role: 'coder', worktree: true, checks: [], start: 'now', state: 'active' },
        { label: 'reviewer', role: 'reviewer', worktree: false, checks: [], start: 'on-demand', state: 'retired', resume: { serverId: team.serverId, agentId: 'ag-reviewer', retiredAt: 'x', branch: 'feat/reviewer' } },
        { label: 'coder-3', role: 'coder', worktree: false, checks: [], start: 'now', state: 'planned' },
      ],
    } as never;
  });
  const tasks = new TaskStore(id => store.folder(id));
  tasks.create(OLD_ID, { from: 'orchestrator', to: 'coder-2', message: 'finish G12' });
  tasks.create(OLD_ID, { from: 'coder-1', to: 'orchestrator', message: 'question' });
  tasks.create(OLD_ID, { from: 'orchestrator', to: 'coder-1', message: 'done already' });
  tasks.update(OLD_ID, 'T-3', { by: 'coder-1', state: 'TASK_STATE_COMPLETED' as never, message: 'done' });
  store.update(OLD_ID, team => { team.project = { goals: [{ id: 'G12', text: 'finish the takeover command' }], outcomes: [] } as never; });
  helpers.length = 0;
  sessions[NEW] = dir;
  return { dir, oldAgent: teamOf(store, OLD_ID)!.orchestrator!.agentId };
}

/** The old orchestrator changed five minutes ago (by the test's clock): it answers. */
const answering = (paseo: FlowPaseo, agentId: string) => { paseo.agents.get(agentId)!.updatedAt = '2026-12-29T23:55:00Z'; };

const snapshot = () => ['team.json', 'PROJECT.md'].map(f => readFileSync(join(store.folder(OLD_ID), f), 'utf8')).join('\n----\n');
const tasksOf = () => new TaskStore(id => store.folder(id)).list(OLD_ID).map(t => `${t.id}:${t.status.state}`).sort();

describe('team takeover', () => {
  test('--dry-run changes nothing anywhere and says what a real run would do, and what it would be refused for', async () => {
    const paseo = new FlowPaseo();
    const { oldAgent } = await teamWithMembers(paseo);
    answering(paseo, oldAgent);
    const before = snapshot();
    const tasks = tasksOf();
    paseo.calls.length = 0;

    const outcome = await takeoverTeam(deps(paseo), { teamId: OLD_ID.slice(0, 8), sessionId: NEW, dryRun: true });
    expect(outcome.status).toBe('dry-run');
    if (outcome.status !== 'dry-run') return;
    expect(outcome.refusal).toMatch(/already has an orchestrator that answers.*opencode -s/);
    expect(outcome.plan.members.map(m => [m.label, m.state, m.action])).toEqual([
      ['coder-1', 'alive', 'none'], ['coder-2', 'dead', 'resume_member'], ['reviewer', 'retired', 'none'], ['coder-3', 'planned', 'launch_member'],
    ]);
    expect(outcome.plan.members.find(m => m.label === 'coder-2')).toMatchObject({ detail: 'closed', openTasks: ['T-1'], branch: 'feat/coder-2', worktree: { exists: false } });
    expect(outcome.plan.members.find(m => m.label === 'coder-1')).toMatchObject({ openTasks: [], worktree: { exists: true } });
    expect(outcome.plan.openForOrchestrator).toEqual(['T-2']);
    expect(paseo.mutations).toEqual([]);
    expect(snapshot()).toBe(before);
    expect(tasksOf()).toEqual(tasks);
    expect(helpers).toEqual([]);
    const text = describeTakeover(outcome);
    expect(text).toContain('Dry run: nothing was changed');
    expect(text).toContain('resume_member("coder-2")');
    expect(text).toContain('launch_member("coder-3")');
  });

  test('an old orchestrator that answers is refused with one line naming its session (nothing changed); a running one is refused even with --force', async () => {
    const paseo = new FlowPaseo();
    const { oldAgent } = await teamWithMembers(paseo);
    answering(paseo, oldAgent);
    const before = snapshot();
    paseo.calls.length = 0;

    const idle = await takeoverTeam(deps(paseo), { teamId: OLD_ID, sessionId: NEW });
    expect(idle).toMatchObject({ status: 'refused', reason: expect.stringContaining(`session ${OLD} (active 5 minutes ago)`) });
    expect(describeTakeover(idle)).toContain('Nothing was changed.');
    expect((idle as { reason: string }).reason.split('\n')).toHaveLength(1);

    paseo.agents.get(oldAgent)!.status = 'running';
    const running = await takeoverTeam(deps(paseo), { teamId: OLD_ID, sessionId: NEW, force: true });
    expect(running).toMatchObject({ status: 'refused', reason: expect.stringContaining('running a turn') });
    expect(paseo.mutations).toEqual([]);
    expect(snapshot()).toBe(before);
    expect(helpers).toEqual([]);
  });

  test('a lost (closed) old orchestrator needs no --force: team.json names the new session, the old agent is archived, the project files and tasks are untouched', async () => {
    const paseo = new FlowPaseo();
    const { oldAgent } = await teamWithMembers(paseo);
    paseo.agents.get(oldAgent)!.status = 'closed';
    const project = readFileSync(store.projectFilePath(OLD_ID), 'utf8');
    const tasks = tasksOf();

    const outcome = await takeoverTeam(deps(paseo), { teamId: OLD_ID, sessionId: NEW });
    expect(outcome.status).toBe('taken-over');
    if (outcome.status !== 'taken-over') return;
    expect(outcome.rehome.checks.filter(c => !c.ok)).toEqual([]);
    const team = teamOf(store, OLD_ID)!;
    expect(team.orchestrator).toMatchObject({ sessionId: NEW, agentId: outcome.rehome.agentId });
    expect(paseo.agents.get(oldAgent)).toMatchObject({ archived: true });
    expect(readFileSync(store.projectFilePath(OLD_ID), 'utf8')).toBe(project);
    expect(tasksOf()).toEqual(tasks);
    expect(team.charter!.members.map(m => m.state)).toEqual(['active', 'active', 'retired', 'planned']);
    expect(team.members.map(m => m.agentId)).toContain('ag-coder-2');
    expect(paseo.calls.some(c => /ag-coder/.test(c))).toBe(false);

    // one helper, and it sends the hand-over, not a team proposal
    expect(helpers).toEqual([{ id: OLD_ID, sendRequest: true }]);
    const request = readRequest(store, OLD_ID)!;
    expect(request.promptSentAt).toBeUndefined();
    expect(request.prompt).toContain('[takeover]');
    expect(request.prompt).toContain('resume_member("coder-2")');
    expect(request.prompt).toContain('launch_member("coder-3")');
    expect(request.prompt).not.toContain('resume_member("coder-1")');
    expect(request.prompt).toContain('do not propose a team or call approve_team again');
    expect(request.prompt).toContain(store.projectFilePath(OLD_ID));
    expect(request.prompt).toContain('Open tasks addressed to you (members wait for your answer): T-2');
    const text = describeTakeover(outcome);
    expect(text).toContain(`Taken over: session ${NEW}`);
    expect(text).toContain('Kept untouched: PROJECT.md');
    expect(text).toContain('resume_member("coder-2")');
  });

  test('an idle old orchestrator that has been quiet is taken as lost, with no --force; --force takes one that answers (its agent is archived, its history stays)', async () => {
    const paseo = new FlowPaseo();
    const { oldAgent } = await teamWithMembers(paseo);
    paseo.agents.get(oldAgent)!.updatedAt = '2026-12-29T22:00:00Z';
    expect(await takeoverTeam(deps(paseo), { teamId: OLD_ID, sessionId: NEW, dryRun: true })).toMatchObject({ status: 'dry-run', plan: { previous: { state: 'idle' } } });
    answering(paseo, oldAgent);
    const outcome = await takeoverTeam(deps(paseo), { teamId: OLD_ID, sessionId: NEW, force: true });
    expect(outcome).toMatchObject({ status: 'taken-over', rehome: { previous: { agentId: oldAgent, archived: true } } });
    expect(teamOf(store, OLD_ID)!.orchestrator!.sessionId).toBe(NEW);
  });

  test('with every member alive the hand-over says there is nothing to bring back', async () => {
    const paseo = new FlowPaseo();
    await teamWithMembers(paseo);
    paseo.agents.get('ag-coder-2')!.status = 'running';
    store.update(OLD_ID, team => { team.charter!.members = team.charter!.members.filter(m => m.state === 'active'); });
    const outcome = await takeoverTeam(deps(paseo), { teamId: OLD_ID, sessionId: NEW, force: true });
    expect(outcome.status).toBe('taken-over');
    expect(readRequest(store, OLD_ID)!.prompt).toContain('nothing to bring back');
    expect(readRequest(store, OLD_ID)!.prompt).not.toContain('resume_member("');
    expect(describeTakeover(outcome)).toContain('nothing has to be brought back');
  });

  test('the session has to be in the team\'s folder: it says how to move it and changes nothing', async () => {
    const paseo = new FlowPaseo();
    const { dir } = await teamWithMembers(paseo);
    sessions[NEW] = join(root, 'elsewhere');
    const before = snapshot();
    paseo.calls.length = 0;
    const outcome = await takeoverTeam(deps(paseo), { teamId: OLD_ID, sessionId: NEW, force: true });
    expect(outcome).toEqual({ status: 'move-needed', teamId: OLD_ID, directory: dir, sessionId: NEW });
    expect(paseo.mutations).toEqual([]);
    expect(snapshot()).toBe(before);
    expect(describeTakeover(outcome)).toContain('session.move');
    expect(describeTakeover(outcome)).toContain('ateam team adopt');
  });

  test('members on another host are not judged from here', async () => {
    const paseo = new FlowPaseo();
    await teamWithMembers(paseo);
    store.update(OLD_ID, team => { team.members.find(m => m.label === 'coder-2')!.serverId = 'srv_other'; team.members.find(m => m.label === 'coder-2')!.host = 'mac-mini'; });
    const outcome = await takeoverTeam(deps(paseo), { teamId: OLD_ID, sessionId: NEW, dryRun: true });
    if (outcome.status !== 'dry-run') throw new Error(outcome.status);
    expect(outcome.plan.members.find(m => m.label === 'coder-2')).toMatchObject({ state: 'remote', action: 'none' });
  });

  test('a team that has ended, a spawned team, an unknown team and a subagent session are refused with the way on', async () => {
    const paseo = new FlowPaseo();
    await teamWithMembers(paseo);
    await expect(takeoverTeam(deps(paseo), { teamId: 'nope1234', sessionId: NEW })).rejects.toThrow(/no adopted team.*team start --spawn/);
    const deps2 = { ...deps(paseo), readSession: async (id: string) => ({ id, directory: sessions[id]!, parentId: 'ses_parent' }) };
    await expect(takeoverTeam(deps2, { teamId: OLD_ID, sessionId: NEW })).rejects.toThrow(/subagent/);
    store.update(OLD_ID, team => { team.endedAt = 'x'; });
    await expect(takeoverTeam(deps(paseo), { teamId: OLD_ID, sessionId: NEW })).rejects.toThrow(/has ended/);
  });

  test('run again from the new session before the hand-over went out: it is sent again; once sent, there is nothing more to do', async () => {
    const paseo = new FlowPaseo();
    const { oldAgent } = await teamWithMembers(paseo);
    paseo.agents.get(oldAgent)!.status = 'closed';
    await takeoverTeam(deps(paseo), { teamId: OLD_ID, sessionId: NEW });
    helpers.length = 0;
    paseo.calls.length = 0;

    const again = await takeoverTeam(deps(paseo), { teamId: OLD_ID, sessionId: NEW });
    expect(again.status).toBe('hand-over-resent');
    expect(helpers).toEqual([{ id: OLD_ID, sendRequest: true }]);
    expect(paseo.mutations).toEqual([]);

    // the helper runs: the prompt goes out verbatim, once
    await activate({ store, paseo, teamId: OLD_ID, pollMs: 1, timeoutMs: 50, sleep: async () => {} });
    const sent = paseo.calls.filter(c => c.startsWith('send '));
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain(readRequest(store, OLD_ID)!.prompt!);
    expect(readRequest(store, OLD_ID)!.promptSentAt).toBeDefined();
    await expect(takeoverTeam(deps(paseo), { teamId: OLD_ID, sessionId: NEW })).rejects.toThrow(/already is the orchestrator.*attach/);
  });

  test('a takeover that fails in rehome leaves the old orchestrator and the request as they were', async () => {
    const paseo = new FlowPaseo();
    const { oldAgent } = await teamWithMembers(paseo);
    paseo.agents.get(oldAgent)!.status = 'closed';
    paseo.importError = 'boom';
    const before = snapshot();
    const request = readRequest(store, OLD_ID);
    await expect(takeoverTeam(deps(paseo), { teamId: OLD_ID, sessionId: NEW })).rejects.toThrow(/boom/);
    expect(snapshot()).toBe(before);
    expect(readRequest(store, OLD_ID)).toEqual(request);
    expect(helpers).toEqual([]);
    expect(paseo.agents.get(oldAgent)!.archived).toBe(false);
  });

  test('C1: losing the session loses nothing but the chat: everything but the orchestrator binding is as it was, and the tasks too', async () => {
    const paseo = new FlowPaseo();
    const { oldAgent } = await teamWithMembers(paseo);
    paseo.agents.get(oldAgent)!.status = 'closed';
    const unbound = (team: NonNullable<ReturnType<typeof teamOf>>) => { const { orchestrator, ...rest } = team; return { ...rest, members: team.members.filter(m => m.label !== 'orchestrator') }; };
    const before = unbound(teamOf(store, OLD_ID)!);
    const tasks = tasksOf();
    await takeoverTeam(deps(paseo), { teamId: OLD_ID, sessionId: NEW });
    expect(teamOf(store, OLD_ID)!.orchestrator).toMatchObject({ sessionId: NEW });
    expect(unbound(teamOf(store, OLD_ID)!)).toEqual(before);
    expect(tasksOf()).toEqual(tasks);
  });

  test('C5: a member\'s update to the orchestrator sent while none is bound is kept and reaches the new one', async () => {
    const paseo = new FlowPaseo();
    const { oldAgent } = await teamWithMembers(paseo);
    paseo.agents.get(oldAgent)!.status = 'closed';
    paseo.agents.get(oldAgent)!.archived = true;
    new TaskStore(id => store.folder(id)).create(OLD_ID, { from: 'coder-1', to: 'orchestrator', message: 'PR is up' });
    await takeoverTeam(deps(paseo), { teamId: OLD_ID, sessionId: NEW });
    expect(readRequest(store, OLD_ID)!.prompt).toContain('Open tasks addressed to you (members wait for your answer): T-2 T-4');
  });

  test('C6: the hand-over makes the first reply a where-we-are summary from team_state, not a setup dialogue', async () => {
    const paseo = new FlowPaseo();
    const { oldAgent } = await teamWithMembers(paseo);
    paseo.agents.get(oldAgent)!.status = 'closed';
    await takeoverTeam(deps(paseo), { teamId: OLD_ID, sessionId: NEW });
    const prompt = readRequest(store, OLD_ID)!.prompt!;
    expect(prompt).toContain('call team_state');
    expect(prompt).toMatch(/first reply to the user is a where-we-are summary built from team_state/);
    expect(prompt).toContain('not a setup dialogue');
  });

  test('C2: a session opened in the project folder finds the team without knowing the old session id; elsewhere, or when it already leads it, it does not', async () => {
    const paseo = new FlowPaseo();
    const { dir } = await teamWithMembers(paseo);
    expect(teamForDirectory(store, dir, NEW).team?.id).toBe(OLD_ID);
    mkdirSync(join(dir, 'sub'), { recursive: true });
    expect(teamForDirectory(store, join(dir, 'sub'), NEW).team?.id).toBe(OLD_ID);
    expect(teamForDirectory(store, join(root, 'elsewhere'), NEW).candidates).toEqual([]);
    const own = teamForDirectory(store, dir, OLD);
    expect(own.team).toBeUndefined();
    expect(own.own?.id).toBe(OLD_ID);
    store.update(OLD_ID, team => { team.endedAt = 'x'; });
    expect(teamForDirectory(store, dir, NEW).candidates).toEqual([]);
  });

  test('C3: members that are running are not touched: no call reaches their agents, only dead ones are named for resume', async () => {
    const paseo = new FlowPaseo();
    const { oldAgent } = await teamWithMembers(paseo);
    paseo.agents.get(oldAgent)!.status = 'closed';
    paseo.agents.get('ag-coder-1')!.status = 'running';
    paseo.calls.length = 0;
    const outcome = await takeoverTeam(deps(paseo), { teamId: OLD_ID, sessionId: NEW });
    expect(outcome.status).toBe('taken-over');
    expect(paseo.calls.filter(c => c.includes('ag-coder'))).toEqual([]);
    const prompt = readRequest(store, OLD_ID)!.prompt!;
    expect(prompt).toContain('resume_member("coder-2")');
    expect(prompt).not.toContain('resume_member("coder-1")');
    expect(paseo.agents.get('ag-coder-1')).toMatchObject({ status: 'running', archived: false });
  });

  test('a concurrent move back to the old orchestrator while it is being archived: the agent team.json names is never archived', async () => {
    const paseo = new FlowPaseo();
    const { oldAgent } = await teamWithMembers(paseo);
    paseo.agents.get(oldAgent)!.status = 'closed';
    const original = paseo.get.bind(paseo);
    paseo.get = async (id: string) => {
      const found = await original(id);
      // another command (rehome to the old session) commits its binding after this one's, while this one reads the agent
      if (id === oldAgent && teamOf(store, OLD_ID)?.orchestrator?.sessionId === NEW) {
        store.update(OLD_ID, team => { team.orchestrator = { ...team.orchestrator!, sessionId: OLD, agentId: oldAgent }; });
      }
      return found;
    };
    const outcome = await takeoverTeam(deps(paseo), { teamId: OLD_ID, sessionId: NEW });
    expect(outcome).toMatchObject({ status: 'taken-over', rehome: { previous: { archived: false } } });
    if (outcome.status === 'taken-over') expect(outcome.rehome.warnings.join(' ')).toContain('names it as the orchestrator again');
    expect(teamOf(store, OLD_ID)!.orchestrator!.agentId).toBe(oldAgent);
    expect(paseo.agents.get(oldAgent)!.archived).toBe(false);
  });

  test('the hand-over is on disk before team.json changes: a command that stops after the change is finished by a rerun from the new session', async () => {
    const paseo = new FlowPaseo();
    const { oldAgent } = await teamWithMembers(paseo);
    paseo.agents.get(oldAgent)!.status = 'closed';
    const original = paseo.get.bind(paseo);
    paseo.get = async (id: string) => {
      // the last read of rehome, after team.json was written and the old agent archived, fails
      if (teamOf(store, OLD_ID)?.orchestrator?.sessionId === NEW && paseo.agents.get(oldAgent)!.archived) throw new Error('daemon went away');
      return original(id);
    };
    await expect(takeoverTeam(deps(paseo), { teamId: OLD_ID, sessionId: NEW })).rejects.toThrow(/daemon went away/);
    expect(teamOf(store, OLD_ID)!.orchestrator!.sessionId).toBe(NEW);
    expect(readRequest(store, OLD_ID)!.prompt).toContain('[takeover]');
    paseo.get = original;
    helpers.length = 0;
    expect((await takeoverTeam(deps(paseo), { teamId: OLD_ID, sessionId: NEW })).status).toBe('hand-over-resent');
    expect(helpers).toEqual([{ id: OLD_ID, sendRequest: true }]);
  });

  test('what the user said when they opened the session goes with the hand-over', async () => {
    const paseo = new FlowPaseo();
    const { oldAgent } = await teamWithMembers(paseo);
    paseo.agents.get(oldAgent)!.status = 'closed';
    await takeoverTeam(deps(paseo), { teamId: OLD_ID, sessionId: NEW, task: 'pick up G20 where we left it' });
    expect(readRequest(store, OLD_ID)!.prompt).toContain('"pick up G20 where we left it"');
  });

  test('adopt in a folder: a team found there is taken over, this session\'s own pending team is not, a session that already took one over does not make another', async () => {
    const paseo = new FlowPaseo();
    const { dir } = await teamWithMembers(paseo);
    const ownId = teamIdForSession(NEW);
    expect(autoTarget(store, dir, NEW, ownId)).toMatchObject({ kind: 'team', team: { id: OLD_ID } });
    expect(autoTarget(store, join(root, 'elsewhere'), NEW, ownId)).toEqual({ kind: 'none' });
    expect(autoTarget(store, dir, OLD, teamIdForSession(OLD))).toEqual({ kind: 'none' });
    store.update(OLD_ID, team => { team.orchestrator = { ...team.orchestrator!, sessionId: NEW }; });
    expect(autoTarget(store, dir, NEW, ownId)).toMatchObject({ kind: 'team', team: { id: OLD_ID } });
  });

  test('two takeovers at once: the session team.json names sends its own hand-over, never the other one\'s', async () => {
    const paseo = new FlowPaseo();
    const { oldAgent, dir } = await teamWithMembers(paseo);
    sessions[OTHER] = dir;
    paseo.agents.get(oldAgent)!.status = 'closed';
    const original = paseo.get.bind(paseo);
    let raced = false;
    paseo.get = async (id: string) => {
      // the other takeover writes its hand-over into the shared request.json after this one did, before this one commits
      if (!raced && id === oldAgent && readRequest(store, OLD_ID)?.promptFor === NEW) {
        raced = true;
        writeRequest(store, OLD_ID, { ...readRequest(store, OLD_ID)!, sessionId: OTHER, prompt: 'THE OTHER SESSION\'S HAND-OVER', promptFor: OTHER });
      }
      return original(id);
    };
    const outcome = await takeoverTeam(deps(paseo), { teamId: OLD_ID, sessionId: NEW });
    expect(outcome.status).toBe('taken-over');
    expect(raced).toBe(true);
    expect(teamOf(store, OLD_ID)!.orchestrator!.sessionId).toBe(NEW);
    expect(readRequest(store, OLD_ID)).toMatchObject({ sessionId: NEW, promptFor: NEW, prompt: expect.stringContaining('[takeover]') });
    paseo.get = original;
    await activate({ store, paseo, teamId: OLD_ID, pollMs: 1, timeoutMs: 50, sleep: async () => {} });
    const sent = paseo.calls.filter(c => c.startsWith('send '));
    expect(sent).toHaveLength(1);
    expect(sent[0]).not.toContain('THE OTHER SESSION');
  });

  test('activation never sends a hand-over written for another session', async () => {
    const paseo = new FlowPaseo();
    await teamWithMembers(paseo);
    paseo.agents.get(teamOf(store, OLD_ID)!.orchestrator!.agentId)!.status = 'closed';
    await takeoverTeam(deps(paseo), { teamId: OLD_ID, sessionId: NEW });
    writeRequest(store, OLD_ID, { ...readRequest(store, OLD_ID)!, prompt: 'FOR SOMEONE ELSE', promptFor: OTHER });
    paseo.calls.length = 0;
    await activate({ store, paseo, teamId: OLD_ID, pollMs: 1, timeoutMs: 50, sleep: async () => {} });
    expect(paseo.calls.filter(c => c.startsWith('send '))).toEqual([]);
    expect(readRequest(store, OLD_ID)!.promptSentAt).toBeUndefined();
    // a rerun from the session team.json names writes its own hand-over back
    expect((await takeoverTeam(deps(paseo), { teamId: OLD_ID, sessionId: NEW })).status).toBe('hand-over-resent');
    expect(readRequest(store, OLD_ID)).toMatchObject({ promptFor: NEW, prompt: expect.stringContaining('[takeover]') });
  });

  test('a takeover that loses the binding does not undo the winner\'s request', async () => {
    const paseo = new FlowPaseo();
    const { oldAgent, dir } = await teamWithMembers(paseo);
    sessions[OTHER] = dir;
    paseo.agents.get(oldAgent)!.status = 'closed';
    const original = paseo.get.bind(paseo);
    let raced = false;
    paseo.get = async (id: string) => {
      // the winner commits (team.json names it, its hand-over is the request) while this one is still setting up
      if (!raced && id === oldAgent && readRequest(store, OLD_ID)?.promptFor === NEW) {
        raced = true;
        store.update(OLD_ID, team => { team.orchestrator = { ...team.orchestrator!, sessionId: OTHER, agentId: 'ag-winner' }; });
        writeRequest(store, OLD_ID, { ...readRequest(store, OLD_ID)!, sessionId: OTHER, prompt: 'WINNER\'S HAND-OVER', promptFor: OTHER });
      }
      return original(id);
    };
    await expect(takeoverTeam(deps(paseo), { teamId: OLD_ID, sessionId: NEW })).rejects.toThrow();
    expect(raced).toBe(true);
    expect(readRequest(store, OLD_ID)).toMatchObject({ promptFor: OTHER, prompt: 'WINNER\'S HAND-OVER' });
  });
});

describe('a session the daemon opens in the team folder takes the team over by itself', () => {
  const fresh = (dir: string, extra: Partial<SessionTakeoverAgent> = {}): SessionTakeoverAgent => ({ id: 'ag-fresh', provider: 'opencode-team/openrouter/x', cwd: dir, parentAgentId: null, background: false, metadata: {}, ...extra });
  const hook = (paseo: FlowPaseo) => sessionTakeover({ store, connect: async () => paseo, readSession: deps(paseo).readSession, activation: (id, options) => { helpers.push({ id, sendRequest: options.sendRequest }); }, now: deps(paseo).now });

  test('its first turn: the team is named for the new session, the old agent archived, running members left alone, the hand-over scheduled', async () => {
    const paseo = new FlowPaseo();
    const { dir, oldAgent } = await teamWithMembers(paseo);
    paseo.agents.get(oldAgent)!.status = 'closed';
    paseo.agents.set('ag-fresh', agent('ag-fresh', 'running', { cwd: dir, sessionId: NEW }));
    const turn = hook(paseo);
    expect(await turn(fresh(dir))).toBe('taken-over');
    expect(teamOf(store, OLD_ID)!.orchestrator).toMatchObject({ sessionId: NEW, agentId: 'ag-fresh' });
    expect(paseo.agents.get(oldAgent)!.archived).toBe(true);
    expect(paseo.calls.filter(c => c.includes('ag-coder-1'))).toEqual([]);
    expect(helpers).toEqual([{ id: OLD_ID, sendRequest: true }]);
    expect(readRequest(store, OLD_ID)).toMatchObject({ promptFor: NEW, prompt: expect.stringContaining('[takeover]') });
    // the next turn of the same session does nothing
    paseo.calls.length = 0;
    expect(await turn(fresh(dir))).toBe('skipped');
    expect(paseo.calls).toEqual([]);
  });

  test('an orchestrator that answers keeps the team and the session is looked at again on its next turn; a lost one is then taken over', async () => {
    const paseo = new FlowPaseo();
    const { dir, oldAgent } = await teamWithMembers(paseo);
    answering(paseo, oldAgent);
    paseo.agents.set('ag-fresh', agent('ag-fresh', 'idle', { cwd: dir, sessionId: NEW }));
    paseo.calls.length = 0;
    const before = snapshot();
    const turn = hook(paseo);
    expect(await turn(fresh(dir))).toBe('refused');
    expect(snapshot()).toBe(before);
    expect(paseo.mutations).toEqual([]);
    paseo.agents.get(oldAgent)!.status = 'closed';
    expect(await turn(fresh(dir))).toBe('taken-over');
  });

  test('team members, helpers, subagents, other folders, other providers and the orchestrator itself are left alone', async () => {
    const paseo = new FlowPaseo();
    const { dir, oldAgent } = await teamWithMembers(paseo);
    paseo.agents.get(oldAgent)!.status = 'closed';
    paseo.agents.set('ag-fresh', agent('ag-fresh', 'running', { cwd: dir, sessionId: NEW }));
    paseo.calls.length = 0;
    const turn = hook(paseo);
    for (const other of [
      fresh(dir, { metadata: { team: { id: OLD_ID, label: 'coder-1' } } }), fresh(dir, { background: true }), fresh(dir, { parentAgentId: 'ag-x' }),
      fresh(join(dir, 'sub')), fresh(join(root, 'elsewhere')), fresh(dir, { provider: 'claude/claude-opus-5-5' }),
    ]) expect(await turn(other)).toBe('skipped');
    expect(await turn({ ...fresh(dir), id: oldAgent })).toBe('skipped');
    expect(paseo.mutations).toEqual([]);
    expect(teamOf(store, OLD_ID)!.orchestrator!.sessionId).toBe(OLD);
  });
});
