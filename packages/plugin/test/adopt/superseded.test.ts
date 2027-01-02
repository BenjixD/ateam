// The fragile link between a session and its Paseo agent: a team that ended left its orchestrator's agent active (its unbind waits for the
// session to be idle, and gives up), and the session was adopted again by another team. attach, adopt and rehome archive that leftover
// themselves, on the proof of team.json (an ended team that names exactly that agent and session), and leave every other agent alone.
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { adoptTeam } from '../../server/adopt/adopt';
import { attachTeam } from '../../server/adopt/attach';
import { describeAdopt, describeAttach, describeRehome } from '../../server/adopt/command';
import { teamIdForSession } from '../../server/adopt/ids';
import { ADOPT_PROVIDER, type AgentInfo } from '../../server/adopt/paseo';
import { rehomeTeam } from '../../server/adopt/rehome';
import { archiveSuperseded } from '../../server/adopt/superseded';
import { teamOf } from '../../server/adopt/state';
import { projectDir } from '../../server/shared';
import { TeamStore } from '../../server/team/store';
import { FlowPaseo } from '../helpers/adoptFake';

const SES = 'ses_d3c0d62b5ffewSj5YbgxnhYMUm';
const OTHER = 'ses_d76071501ffdisjZaxtKWWb9p8';
const ENDED = '5e5e5e5e-2391-5231-b478-bc130b1aa742';
const LIVE = teamIdForSession(OTHER);

let root: string;
let env: NodeJS.ProcessEnv;
let store: TeamStore;
let sessions: Record<string, string>;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'agent-teams-adopt-')));
  env = { AGENT_TEAMS_HOME: join(root, 'home') };
  store = new TeamStore(join(env.AGENT_TEAMS_HOME!, 'teams'));
  sessions = {};
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const deps = (paseo: FlowPaseo) => ({
  readSession: async (id: string) => ({ id, directory: sessions[id] ?? join(root, 'elsewhere') }),
  connect: async () => paseo,
  store,
  scheduleActivation: (() => {}) as never,
  now: () => new Date('2026-12-30T00:00:00Z'),
});

const agent = (id: string, sessionId: string, cwd: string, extra: Partial<AgentInfo> = {}): AgentInfo =>
  ({ id, provider: ADOPT_PROVIDER, cwd, workspaceId: 'ws_1', status: 'idle', archived: false, sessionId, labels: {}, metadata: {}, ...extra });

/** A team that named `agentId` as the orchestrator of `sessionId`, ended or not. */
function team(id: string, agentId: string, sessionId: string, endedAt?: string) {
  store.save({ id, name: `team ${id.slice(0, 4)}`, workspaceId: 'w', directory: '/a', serverId: 'srv_1', createdAt: 'x', ...(endedAt ? { endedAt } : {}),
    members: [{ label: 'orchestrator', serverId: 'srv_1', agentId, provider: 'opencode', addedAt: 'x' }],
    orchestrator: { sessionId, agentId, serverId: 'srv_1', adoptedAt: 'x' } } as never);
}

/**
 * The incident: a team adopted OTHER and was rehomed onto SES (as b042ae78 was), while an ended team (5e5e5e5e) still has its agent active on SES, and it
 * is the one Paseo names first.
 */
async function adoptedWithLeftover(leftover: Partial<AgentInfo> = {}) {
  const dir = projectDir(LIVE, env);
  mkdirSync(dir, { recursive: true });
  const paseo = new FlowPaseo();
  sessions[OTHER] = join(root, 'elsewhere');
  await adoptTeam(deps(paseo), { sessionId: OTHER, env });
  sessions[OTHER] = dir;
  await adoptTeam(deps(paseo), { sessionId: OTHER, env });
  sessions[SES] = dir;
  const made = await rehomeTeam(deps(paseo), { teamId: LIVE, sessionId: SES });
  if (made.status !== 'rehomed') throw new Error('setup');
  const own = made.agentId;
  team(ENDED, 'ag_stale', SES, '2026-12-29T22:36:56.618Z');
  paseo.agents = new Map([['ag_stale', agent('ag_stale', SES, dir, leftover)], ...paseo.agents]);
  paseo.calls.length = 0;
  return { paseo, dir, own };
}

describe('attach archives the agent of an ended team that holds the session', () => {
  test('the incident: the leftover is archived, the team\'s own agent is reloaded, the checks pass, and the output says what was done', async () => {
    const { paseo, own } = await adoptedWithLeftover();
    const outcome = await attachTeam(deps(paseo), { teamId: LIVE });
    expect(outcome).toMatchObject({ ok: true, agentId: own, action: 'reloaded', superseded: [{ agentId: 'ag_stale', teamId: ENDED }] });
    expect(paseo.agents.get('ag_stale')!.archived).toBe(true);
    expect(paseo.agents.get(own)!.archived).toBe(false);
    expect(paseo.calls).toContain('archive ag_stale');
    expect(paseo.calls).not.toContain(`archive ${own}`);
    expect(describeAttach(outcome)).toMatch(/Archived agent ag_stale: it was still the orchestrator of team 5e5e5e5e, which has ended/);
  });

  test('an attach that has nothing to clear says nothing of it, and touches nothing it did not before', async () => {
    const { paseo } = await adoptedWithLeftover();
    paseo.agents.delete('ag_stale');
    const outcome = await attachTeam(deps(paseo), { teamId: LIVE });
    expect(outcome.superseded).toBeUndefined();
    expect(paseo.calls.filter(c => c.startsWith('archive'))).toEqual([]);
  });

  test('a leftover that is running a turn is not archived (it may be the session running this command): refused, naming it and the command', async () => {
    const { paseo } = await adoptedWithLeftover({ status: 'running' });
    const error = await attachTeam(deps(paseo), { teamId: LIVE }).catch(e => e as Error);
    expect((error as Error).message).toMatch(/Paseo agent ag_stale, but team.json names ag_2.*orchestrator of team 5e5e5e5e, which has ended, but it is running a turn.*paseo archive ag_stale/s);
    expect(paseo.mutations).toEqual([]);
  });

  test('an agent of a team that has NOT ended, or of no team, is refused as before, and the message names the command to archive it', async () => {
    const { paseo } = await adoptedWithLeftover();
    store.update(ENDED, t => { delete t.endedAt; });
    const error = await attachTeam(deps(paseo), { teamId: LIVE }).catch(e => e as Error);
    expect((error as Error).message).toMatch(/team.json names ag_2: left as it is\. Archive the one that should not be the orchestrator \(`paseo archive ag_stale`\)/);
    expect(paseo.mutations).toEqual([]);
  });

  test('the ended team of the attach itself is never treated as a leftover: its own agent stays', async () => {
    const { paseo, own } = await adoptedWithLeftover();
    paseo.agents.delete('ag_stale');
    store.update(LIVE, t => { t.endedAt = '2026-12-29T00:00:00Z'; });
    const outcome = await attachTeam(deps(paseo), { teamId: LIVE });
    expect(outcome.superseded).toBeUndefined();
    expect(paseo.agents.get(own)!.archived).toBe(false);
  });
});

describe('what counts as a leftover is team.json, not a label', () => {
  test('an agent that only carries the ended team\'s label, one the ended team names for another session, and one it names as another agent, are left', async () => {
    const { paseo, dir } = await adoptedWithLeftover();
    paseo.agents.get('ag_stale')!.labels = { 'agent-teams.team': ENDED };
    store.update(ENDED, t => { t.orchestrator!.agentId = 'ag_other'; });
    expect((await archiveSuperseded(store, paseo, SES)).archived).toEqual([]);
    store.update(ENDED, t => { t.orchestrator!.agentId = 'ag_stale'; t.orchestrator!.sessionId = OTHER; });
    expect((await archiveSuperseded(store, paseo, SES)).archived).toEqual([]);
    store.update(ENDED, t => { t.orchestrator!.sessionId = SES; });
    expect((await archiveSuperseded(store, paseo, SES)).archived).toEqual([{ agentId: 'ag_stale', teamId: ENDED }]);
    expect(dir).toBeTruthy();
  });

  test('an ended record is no proof while a team that has not ended names the same agent (a restored import keeps its agent id)', async () => {
    const { paseo, own } = await adoptedWithLeftover();
    store.update(ENDED, t => { t.orchestrator!.agentId = own; });
    paseo.agents.get('ag_stale')!.id = own;
    paseo.agents.delete(own);
    paseo.agents.set(own, { ...paseo.agents.get('ag_stale')!, id: own });
    expect((await archiveSuperseded(store, paseo, SES)).archived).toEqual([]);
    expect(paseo.calls.filter(c => c.startsWith('archive'))).toEqual([]);
  });

  test('another Paseo host, a runtime session that differs, and an agent that is gone or archived when asked again, are not archived', async () => {
    const { paseo } = await adoptedWithLeftover();
    expect((await archiveSuperseded(store, paseo, SES, { serverId: 'srv_other' })).archived).toEqual([]);
    paseo.agents.get('ag_stale')!.runtimeSessionId = OTHER;
    expect((await archiveSuperseded(store, paseo, SES, { serverId: 'srv_1' })).archived).toEqual([]);
    delete paseo.agents.get('ag_stale')!.runtimeSessionId;
    const get = paseo.get.bind(paseo);
    paseo.get = async (id: string) => (id === 'ag_stale' ? undefined : get(id));
    expect((await archiveSuperseded(store, paseo, SES, { serverId: 'srv_1' })).archived).toEqual([]);
    paseo.get = async (id: string) => { const found = await get(id); return found && id === 'ag_stale' ? { ...found, sessionId: OTHER } : found; };
    expect((await archiveSuperseded(store, paseo, SES, { serverId: 'srv_1' })).archived).toEqual([]);
    paseo.get = async (id: string) => { const found = await get(id); return found && id === 'ag_stale' ? { ...found, archived: true } : found; };
    expect((await archiveSuperseded(store, paseo, SES, { serverId: 'srv_1' })).archived).toEqual([]);
    paseo.get = get;
    expect((await archiveSuperseded(store, paseo, SES, { serverId: 'srv_1' })).archived).toEqual([{ agentId: 'ag_stale', teamId: ENDED }]);
  });

  test('an archive that does not take, and one that fails, are reported with the command, not looped on', async () => {
    const { paseo } = await adoptedWithLeftover();
    paseo.archive = async (id: string) => { paseo.calls.push(`archive ${id}`); };
    const stuck = await archiveSuperseded(store, paseo, SES);
    expect(stuck.left).toMatchObject({ agentId: 'ag_stale', teamId: ENDED, reason: expect.stringContaining('still active after the archive') });
    expect(paseo.calls.filter(c => c === 'archive ag_stale')).toHaveLength(1);
    paseo.archive = async () => { throw new Error('daemon said no'); };
    const failing = await archiveSuperseded(store, paseo, SES);
    expect(failing.left?.reason).toMatch(/could not be archived \(daemon said no\).*paseo archive ag_stale/);
  });
});

describe('a live team of the legacy roster format still owns its agent', () => {
  test('a live team that names the orchestrator only in its roster (no team.orchestrator) vetoes the archive', async () => {
    const { paseo } = await adoptedWithLeftover();
    store.save({ id: 'legacy', name: 'legacy', workspaceId: 'w', directory: '/a', serverId: 'srv_1', createdAt: 'x',
      members: [{ label: 'orchestrator', serverId: 'srv_1', agentId: 'ag_stale', provider: 'opencode', addedAt: 'x' }] } as never);
    expect((await archiveSuperseded(store, paseo, SES)).archived).toEqual([]);
    expect(paseo.calls.filter(c => c.startsWith('archive'))).toEqual([]);
  });
});

describe('adopt and rehome over a session an ended team left active', () => {
  const ADOPTED = teamIdForSession(SES);

  test('adopt archives the leftover, imports the session again, and says so', async () => {
    const dir = projectDir(ADOPTED, env);
    mkdirSync(dir, { recursive: true });
    sessions[SES] = dir;
    const paseo = new FlowPaseo('srv_1', [agent('ag_stale', SES, dir)]);
    team(ENDED, 'ag_stale', SES, '2026-12-29T22:36:56.618Z');
    const outcome = await adoptTeam(deps(paseo), { sessionId: SES, env });
    expect(outcome).toMatchObject({ status: 'adopted', teamId: ADOPTED, superseded: [{ agentId: 'ag_stale', teamId: ENDED }] });
    expect(paseo.calls.indexOf('archive ag_stale')).toBeLessThan(paseo.calls.indexOf('import'));
    expect(describeAdopt(outcome)).toMatch(/Archived agent ag_stale/);
  });

  test('adopt in the session\'s old folder archives the leftover and still tells so on the move-needed turn, in both texts', async () => {
    const dir = projectDir(ADOPTED, env);
    sessions[SES] = join(root, 'elsewhere');
    const paseo = new FlowPaseo('srv_1', [agent('ag_stale', SES, join(root, 'elsewhere'))]);
    team(ENDED, 'ag_stale', SES, '2026-12-29T22:36:56.618Z');
    const outcome = await adoptTeam(deps(paseo), { sessionId: SES, env });
    expect(outcome).toMatchObject({ status: 'move-needed', directory: dir, superseded: [{ agentId: 'ag_stale', teamId: ENDED }] });
    expect(describeAdopt(outcome)).toMatch(/Archived agent ag_stale/);
    expect(describeAdopt(outcome, { helper: true })).toMatch(/Archived agent ag_stale/);
  });

  test('adopt still refuses an agent of a team that has not ended', async () => {
    const dir = projectDir(ADOPTED, env);
    mkdirSync(dir, { recursive: true });
    sessions[SES] = dir;
    const paseo = new FlowPaseo('srv_1', [agent('ag_live', SES, dir)]);
    team(ENDED, 'ag_live', SES);
    await expect(adoptTeam(deps(paseo), { sessionId: SES, env })).rejects.toThrow(/already the Paseo agent ag_live.*archive that agent first/);
    expect(paseo.mutations).toEqual([]);
  });

  test('rehome archives the leftover of an ended team in another folder, where it used to refuse', async () => {
    const dir = projectDir(LIVE, env);
    mkdirSync(dir, { recursive: true });
    const paseo = new FlowPaseo();
    sessions[OTHER] = join(root, 'elsewhere');
    await adoptTeam(deps(paseo), { sessionId: OTHER, env });
    sessions[OTHER] = dir;
    await adoptTeam(deps(paseo), { sessionId: OTHER, env });
    paseo.agents.set('ag_stale', agent('ag_stale', SES, join(root, 'elsewhere'), { labels: { 'agent-teams.team': ENDED } }));
    team(ENDED, 'ag_stale', SES, '2026-12-29T22:36:56.618Z');
    sessions[SES] = dir;
    const outcome = await rehomeTeam(deps(paseo), { teamId: LIVE, sessionId: SES });
    expect(outcome).toMatchObject({ status: 'rehomed', sessionId: SES, superseded: [{ agentId: 'ag_stale', teamId: ENDED }] });
    expect(describeRehome(outcome)).toMatch(/Archived agent ag_stale/);
    expect(paseo.calls.indexOf('archive ag_stale')).toBeLessThan(paseo.calls.lastIndexOf('import'));
    if (outcome.status === 'rehomed') expect(paseo.agents.get(outcome.agentId)).toMatchObject({ cwd: dir, archived: false, sessionId: SES });
    expect([...paseo.agents.values()].filter(x => x.sessionId === SES && !x.archived)).toHaveLength(1);
  });

  test('rehome archives a leftover in another folder, and stops at the next agent that is in the team\'s folder: that one it reuses', async () => {
    const dir = projectDir(LIVE, env);
    mkdirSync(dir, { recursive: true });
    const paseo = new FlowPaseo();
    sessions[OTHER] = join(root, 'elsewhere');
    await adoptTeam(deps(paseo), { sessionId: OTHER, env });
    sessions[OTHER] = dir;
    await adoptTeam(deps(paseo), { sessionId: OTHER, env });
    paseo.agents.set('ag_far', agent('ag_far', SES, join(root, 'elsewhere')));
    paseo.agents.set('ag_near', agent('ag_near', SES, dir));
    team(ENDED, 'ag_far', SES, '2026-12-29T22:36:56.618Z');
    team('6f6f6f6f-2391-5231-b478-bc130b1aa742', 'ag_near', SES, '2026-12-29T22:00:00.000Z');
    sessions[SES] = dir;
    const outcome = await rehomeTeam(deps(paseo), { teamId: LIVE, sessionId: SES });
    expect(outcome).toMatchObject({ status: 'rehomed', agentId: 'ag_near', superseded: [{ agentId: 'ag_far', teamId: ENDED }] });
    expect(paseo.agents.get('ag_near')!.archived).toBe(false);
  });

  test('rehome still refuses an agent of a team that has not ended in another folder', async () => {
    const dir = projectDir(LIVE, env);
    mkdirSync(dir, { recursive: true });
    const paseo = new FlowPaseo();
    sessions[OTHER] = join(root, 'elsewhere');
    await adoptTeam(deps(paseo), { sessionId: OTHER, env });
    sessions[OTHER] = dir;
    await adoptTeam(deps(paseo), { sessionId: OTHER, env });
    paseo.agents.set('ag_live', agent('ag_live', SES, join(root, 'elsewhere')));
    team(ENDED, 'ag_live', SES);
    sessions[SES] = dir;
    await expect(rehomeTeam(deps(paseo), { teamId: LIVE, sessionId: SES })).rejects.toThrow(/not in this team's folder/);
    expect(paseo.agents.get('ag_live')!.archived).toBe(false);
  });
});
