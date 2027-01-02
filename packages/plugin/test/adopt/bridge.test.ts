// T-1750: a session with a leftover agent of an ended team is cleared by attach and adopt; attach judges the bridge by the plugin's record
// and the daemon log instead of saying "NOT CHECKED".
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { adoptTeam, type AdoptDeps } from '../../server/adopt/adopt';
import { attachTeam, type AttachDeps } from '../../server/adopt/attach';
import { describeAttach } from '../../server/adopt/command';
import { teamIdForSession } from '../../server/adopt/ids';
import { ADOPT_PROVIDER, type AdoptPaseo } from '../../server/adopt/paseo';
import { archiveSuperseded } from '../../server/adopt/stale';
import type { ToolsRecord } from '../../server/autostart/watchdog';
import { projectDir } from '../../server/shared';
import { TeamStore } from '../../server/team/store';
import { FlowPaseo } from '../helpers/adoptFake';

const SES = 'ses_d842d08eaffeaYOKodiI8OaFPf';
const ID = teamIdForSession(SES);
const OLD = '95ecb5ba-2391-5231-b478-bc130b1aa742';

let root: string;
let env: NodeJS.ProcessEnv;
let store: TeamStore;
let project: string;
let now: number;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'agent-teams-bridge-')));
  env = { AGENT_TEAMS_HOME: join(root, 'home') };
  store = new TeamStore(join(env.AGENT_TEAMS_HOME!, 'teams'));
  project = projectDir(ID, env);
  now = Date.parse('2026-12-15T00:00:00Z');
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const deps = (paseo: AdoptPaseo, directory: string, extra: Partial<AdoptDeps & AttachDeps> = {}) => ({
  readSession: async (id: string) => ({ id, directory }),
  connect: async () => paseo,
  store,
  scheduleActivation: () => undefined,
  now: () => new Date(now),
  timing: { sleep: async () => { now += 500; }, pollMs: 1, timeoutMs: 20 },
  ...extra,
}) as AdoptDeps & AttachDeps;

async function adopted(): Promise<FlowPaseo> {
  const paseo = new FlowPaseo();
  await adoptTeam(deps(paseo, join(root, 'elsewhere')), { sessionId: SES, env });
  await adoptTeam(deps(paseo, project), { sessionId: SES, env });
  paseo.calls.length = 0;
  return paseo;
}

/** The ended team that adopted this session before: its team.json names `agentId`, and Paseo still has that agent active on the session. */
function leftBehind(paseo: FlowPaseo, agentId: string, options: { ended?: boolean; status?: string; provider?: string; teamId?: string } = {}) {
  const current = store.get(ID)!;
  store.save({
    ...structuredClone(current), id: options.teamId ?? OLD, name: 'old team',
    ...(options.ended === false ? { endedAt: undefined } : { endedAt: '2026-12-29T22:36:56.618Z' }),
    orchestrator: { ...current.orchestrator!, agentId }, members: current.members.map(m => m.label === 'orchestrator' ? { ...m, agentId } : m),
  } as never);
  paseo.agents.set(agentId, { ...structuredClone(paseo.agents.get('ag_1')!), id: agentId, archived: false, status: options.status ?? 'idle', provider: options.provider ?? ADOPT_PROVIDER, labels: {} });
}

describe('a leftover agent of an ended team on the session (the fragile link, 1)', () => {
  test('attach archives the agent an ended team left and only it: the team\'s own orchestrator is never touched', async () => {
    const paseo = await adopted();
    leftBehind(paseo, 'ag_old');
    const out = await attachTeam(deps(paseo, project), { sessionId: SES });
    expect(out.ok).toBe(true);
    expect(out.agentId).toBe('ag_1');
    expect(out.archivedLeftovers).toEqual([{ agentId: 'ag_old', team: OLD }]);
    expect(paseo.calls.filter(c => c.startsWith('archive'))).toEqual(['archive ag_old']);
    expect(paseo.agents.get('ag_old')!.archived).toBe(true);
    expect(paseo.agents.get('ag_1')!.archived).toBe(false);
    expect(describeAttach(out)).toContain('Archived agent ag_old: the ended team');
  });

  test('when the team\'s own agent is the archived one and the leftover is the active one, the leftover goes and the team\'s is restored', async () => {
    const paseo = await adopted();
    paseo.agents.get('ag_1')!.archived = true;
    leftBehind(paseo, 'ag_old');
    const out = await attachTeam(deps(paseo, project), { sessionId: SES });
    expect(out.archivedLeftovers).toEqual([{ agentId: 'ag_old', team: OLD }]);
    expect(out.agentId).toBe('ag_1');
    expect(out.action).toBe('restored');
  });

  test('an active agent that no ended team names is not archived: attach goes on with the team\'s own and fails a check that names it and the command', async () => {
    const paseo = await adopted();
    leftBehind(paseo, 'ag_other', { ended: false });
    const out = await attachTeam(deps(paseo, project), { sessionId: SES });
    expect(out.agentId).toBe('ag_1');
    expect(out.ok).toBe(false);
    const failed = out.checks.filter(c => !c.ok);
    expect(failed).toHaveLength(1);
    expect(failed[0]).toMatchObject({ name: 'no other Paseo agent is active on the session' });
    expect(failed[0]!.detail).toMatch(/ag_other: no ended team names it.*paseo archive ag_other/);
    expect(paseo.calls.filter(c => c.startsWith('archive'))).toEqual([]);
  });

  test('when the team\'s own agent is archived, the refusal names the unknown active one, the command, and never the team\'s agent', async () => {
    const paseo = await adopted();
    paseo.agents.get('ag_1')!.archived = true;
    leftBehind(paseo, 'ag_other', { ended: false });
    await expect(attachTeam(deps(paseo, project), { sessionId: SES })).rejects.toThrow(/Paseo agent ag_other, but team.json names ag_1.*no ended team names it.*paseo archive ag_other.*keep it/s);
  });

  test('a leftover that is running a turn is left alone and named', async () => {
    const paseo = await adopted();
    paseo.agents.get('ag_1')!.archived = true;
    leftBehind(paseo, 'ag_old', { status: 'running' });
    await expect(attachTeam(deps(paseo, project), { sessionId: SES })).rejects.toThrow(/ag_old: it is running now, so it was left alone/);
    expect(paseo.calls.filter(c => c.startsWith('archive'))).toEqual([]);
  });

  test('a leftover that cannot be archived is named with the reason', async () => {
    const paseo = await adopted();
    paseo.agents.get('ag_1')!.archived = true;
    leftBehind(paseo, 'ag_old');
    paseo.archive = async () => { throw new Error('daemon said no'); };
    await expect(attachTeam(deps(paseo, project), { sessionId: SES })).rejects.toThrow(/ag_old: it could not be archived \(daemon said no\)/);
  });

  test('archiveSuperseded keeps the agent it was told to keep and leaves an agent of an ended team that names another session', async () => {
    const paseo = await adopted();
    leftBehind(paseo, 'ag_old');
    store.update(OLD, team => { (team.orchestrator as never as { sessionId: string }).sessionId = 'ses_other'; });
    const outcome = await archiveSuperseded(paseo, store, await paseo.listBySession(SES), 'ag_1');
    expect(outcome.archived).toEqual([]);
    expect(outcome.left.map(l => l.agentId)).toEqual(['ag_old']);
  });

  test('an agent that a live team also names, or that sits on another session than the ended team left it on, is not archived', async () => {
    const paseo = await adopted();
    leftBehind(paseo, 'ag_old');
    store.save({ ...structuredClone(store.get(ID)!), id: 'live-two', name: 'live two', endedAt: undefined, orchestrator: { ...store.get(ID)!.orchestrator!, agentId: 'ag_old' } } as never);
    expect((await archiveSuperseded(paseo, store, await paseo.listBySession(SES), 'ag_1')).archived).toEqual([]);
    store.update('live-two', team => { (team.orchestrator as never as { agentId: string }).agentId = 'ag_x'; });
    paseo.agents.get('ag_old')!.sessionId = 'ses_elsewhere';
    expect((await archiveSuperseded(paseo, store, await paseo.listBySession(SES), 'ag_1')).archived).toEqual([]);
    expect(paseo.calls.filter(c => c.startsWith('archive'))).toEqual([]);
  });

  test('adopting a session over the agent an ended team left archives it and the adoption goes on', async () => {
    const paseo = new FlowPaseo();
    paseo.agents.set('ag_old', { id: 'ag_old', provider: ADOPT_PROVIDER, cwd: project, workspaceId: 'ws_old', status: 'idle', archived: false, sessionId: SES, labels: {}, metadata: {} });
    store.save({
      id: OLD, name: 'old team', workspaceId: 'ws_old', directory: project, serverId: 'srv_1', createdAt: 'then', endedAt: '2026-12-29T22:36:56.618Z',
      members: [{ label: 'orchestrator', serverId: 'srv_1', agentId: 'ag_old', provider: 'opencode', addedAt: 'then' }],
      orchestrator: { sessionId: SES, agentId: 'ag_old', serverId: 'srv_1', adoptedAt: 'then', boundarySeq: 1 },
    } as never);
    await adoptTeam(deps(paseo, join(root, 'elsewhere')), { sessionId: SES, env });
    const out = await adoptTeam(deps(paseo, project), { sessionId: SES, env });
    expect(out.status).toBe('adopted');
    expect(paseo.calls).toContain('archive ag_old');
  });
});

describe('attach judges the bridge instead of "NOT CHECKED" (the fragile link, 4)', () => {
  const record = (at: number, tools = ['task_send', 'tell_user']): ToolsRecord => ({ agentId: 'ag_1', at: new Date(at).toISOString(), tools });

  test('tools handed out after the reopen and no failure logged since: the check passes and says when', async () => {
    const paseo = await adopted();
    const out = await attachTeam(deps(paseo, project, { readBridge: () => ({ record: record(now + 1_000) }) }), { sessionId: SES });
    const bridge = out.checks.find(c => c.name.includes('bridge'))!;
    expect(bridge).toMatchObject({ ok: true });
    expect(bridge.notChecked).toBeUndefined();
    expect(bridge.detail).toContain('no bridge failure since');
    expect(describeAttach(out)).not.toMatch(/NOT CHECKED/);
    expect(out.ok).toBe(true);
  });

  test('a bridge failure logged after the tools were handed out fails the check and says how to reopen', async () => {
    const paseo = await adopted();
    const out = await attachTeam(deps(paseo, project, { readBridge: () => ({ record: record(now + 1_000), failedAt: now + 5_000 }) }), { sessionId: SES });
    const bridge = out.checks.find(c => c.name.includes('bridge'))!;
    expect(bridge.ok).toBe(false);
    expect(bridge.detail).toMatch(/lost its paseo_\* tools.*paseo agent reload ag_1/);
    expect(out.ok).toBe(false);
  });

  test('no record of tools (the plugin did not open the session) fails the check, naming the plugin', async () => {
    const paseo = await adopted();
    const out = await attachTeam(deps(paseo, project, { readBridge: () => ({}), bridgeWaitMs: 1_000 }), { sessionId: SES });
    expect(out.checks.find(c => c.name.includes('bridge'))).toMatchObject({ ok: false, detail: expect.stringContaining('no record of handing tools') });
  });

  test('a record older than the reopen is waited for, and when it never changes the check fails', async () => {
    const paseo = await adopted();
    let reads = 0;
    const out = await attachTeam(deps(paseo, project, { bridgeWaitMs: 2_000, readBridge: () => { reads++; return { record: record(now - 60_000) }; } }), { sessionId: SES });
    expect(reads).toBeGreaterThan(1);
    expect(out.checks.find(c => c.name.includes('bridge'))).toMatchObject({ ok: false, detail: expect.stringContaining('before this attach reopened the session') });
  });

  test('a record that turns up during the wait passes', async () => {
    const paseo = await adopted();
    let reads = 0;
    const out = await attachTeam(deps(paseo, project, { readBridge: () => ({ record: reads++ < 2 ? record(now - 60_000) : record(now + 2_000) }) }), { sessionId: SES });
    expect(out.checks.find(c => c.name.includes('bridge'))).toMatchObject({ ok: true });
    expect(reads).toBe(3);
  });

  test('a busy orchestrator (reload scheduled) says the check waits for a second attach, and is not a failure', async () => {
    const paseo = await adopted();
    paseo.agents.get('ag_1')!.status = 'running';
    const out = await attachTeam(deps(paseo, project, { readBridge: () => ({}) }), { sessionId: SES });
    expect(out.action).toBe('reload-scheduled');
    expect(out.checks.find(c => c.name.includes('bridge'))?.notChecked).toMatch(/running a turn.*ateam team attach .* again/);
    expect(out.ok).toBe(true);
  });

  test('without the readers the bridge is still reported as not checked, with how to check it', async () => {
    const paseo = await adopted();
    const out = await attachTeam(deps(paseo, project), { sessionId: SES });
    expect(out.checks.find(c => c.name.includes('bridge'))?.notChecked).toMatch(/list its paseo_\* tools/);
  });
});
