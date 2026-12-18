// The "re-instantiating an orchestrator in a new session" bug (drafts/bug-reattach-orchestrator.md): attach said ok for a session that was
// not the team's, adopt made a new team instead of moving the existing one, and the archived import of `team end` blocked importing the
// session in another folder.
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { unbind } from '../../server/adopt/activate';
import { adoptTeam, explainImportError } from '../../server/adopt/adopt';
import { attachTeam } from '../../server/adopt/attach';
import { attachInput, describeAttach, describeRehome } from '../../server/adopt/command';
import { teamIdForSession } from '../../server/adopt/ids';
import { importSessionHere } from '../../server/adopt/import';
import { ADOPT_PROVIDER } from '../../server/adopt/paseo';
import { rehomeTeam } from '../../server/adopt/rehome';
import { teamOf } from '../../server/adopt/state';
import { projectDir } from '../../server/shared';
import { TeamStore } from '../../server/team/store';
import { FlowPaseo } from '../helpers/adoptFake';

const OLD = 'ses_d8087a0aeffeF7R9plmHWOF0SV';
const NEW = 'ses_d76071501ffdisjZaxtKWWb9p8';
const OLD_ID = teamIdForSession(OLD);
const NEW_ID = teamIdForSession(NEW);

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

const deps = (paseo: FlowPaseo) => ({
  readSession: async (id: string) => ({ id, directory: sessions[id] ?? join(root, 'elsewhere') }),
  connect: async () => paseo,
  store,
  scheduleActivation: ((id: string, options?: { sendRequest: boolean }) => { helpers.push({ id, sendRequest: options?.sendRequest ?? true }); }) as never,
  now: () => new Date('2026-12-18T00:00:00Z'),
});

/** The original orchestrator, adopted and idle, as in the report. */
async function adoptOld(paseo: FlowPaseo) {
  const dir = projectDir(OLD_ID, env);
  sessions[OLD] = join(root, 'elsewhere');
  await adoptTeam(deps(paseo), { sessionId: OLD, env });
  sessions[OLD] = dir;
  await adoptTeam(deps(paseo), { sessionId: OLD, env });
  helpers.length = 0;
  return dir;
}

/** The fresh session the user opened: `team adopt` made it a team of its own (steps 1 and 2 of the report). */
async function adoptNew(paseo: FlowPaseo) {
  sessions[NEW] = join(root, 'elsewhere');
  await adoptTeam(deps(paseo), { sessionId: NEW, env });
  sessions[NEW] = projectDir(NEW_ID, env);
  await adoptTeam(deps(paseo), { sessionId: NEW, env });
  helpers.length = 0;
}

describe('attach says what it checked', () => {
  test('--session with a team id is kept (it was dropped), the team\'s own session is the only one that passes', () => {
    expect(attachInput({ team: OLD_ID, session: NEW }, {})).toMatchObject({ teamId: OLD_ID, sessionId: NEW });
    expect(attachInput({ team: OLD_ID }, { OPENCODE_SESSION_ID: NEW })).toMatchObject({ teamId: OLD_ID, sessionId: undefined, callerSessionId: NEW });
    expect(attachInput({}, { OPENCODE_SESSION_ID: NEW })).toMatchObject({ sessionId: NEW, teamId: undefined });
    expect(attachInput({ session: OLD }, { OPENCODE_SESSION_ID: NEW })).toMatchObject({ sessionId: OLD });
  });

  test('attach <team> --session <another session> fails loudly: it names the live original and the way back, and changes nothing', async () => {
    const paseo = new FlowPaseo();
    const dir = await adoptOld(paseo);
    paseo.calls.length = 0;
    const before = readFileSync(join(store.folder(OLD_ID), 'team.json'), 'utf8');
    const error = await attachTeam(deps(paseo), attachInput({ team: OLD_ID, session: NEW, recover: true }, {})).catch(e => e as Error);
    expect(error).toBeInstanceOf(Error);
    const text = (error as Error).message;
    expect(text).toContain(`belongs to session ${OLD}, not ${NEW}`);
    expect(text).toContain(`cd ${dir} && opencode -s ${OLD}`);
    expect(text).toContain(`team rehome ${OLD_ID} --session ${NEW}`);
    expect(paseo.mutations).toEqual([]);
    expect(readFileSync(join(store.folder(OLD_ID), 'team.json'), 'utf8')).toBe(before);
  });

  test('a team id may be a unique prefix, as the CLI prints it', async () => {
    const paseo = new FlowPaseo();
    await adoptOld(paseo);
    expect(teamOf(store, OLD_ID.slice(0, 8))?.id).toBe(OLD_ID);
    const out = await attachTeam(deps(paseo), attachInput({ team: OLD_ID.slice(0, 8) }, {}));
    expect(out.teamId).toBe(OLD_ID);
  });

  test('run from another session, attach works on the team\'s own session and says the tools arrive there', async () => {
    const paseo = new FlowPaseo();
    await adoptOld(paseo);
    const out = await attachTeam(deps(paseo), attachInput({ team: OLD_ID }, { OPENCODE_SESSION_ID: NEW }));
    expect(out).toMatchObject({ sessionId: OLD, callerSessionId: NEW, ok: true });
    expect(describeAttach(out)).toContain(`the orchestrator of team ${OLD_ID} is session ${OLD}: the tools arrive THERE`);
    const same = await attachTeam(deps(paseo), attachInput({ team: OLD_ID }, { OPENCODE_SESSION_ID: OLD }));
    expect(describeAttach(same)).not.toContain('arrive THERE');
  });

  test('a session with no team is not sent to adopt: the teams that exist are listed with rehome', async () => {
    const paseo = new FlowPaseo();
    await adoptOld(paseo);
    const error = await attachTeam(deps(paseo), { sessionId: NEW }).catch(e => e as Error);
    expect((error as Error).message).toContain('NEW team');
    expect((error as Error).message).toContain('team rehome <team id>');
    expect((error as Error).message).toContain(`${OLD_ID.slice(0, 8)} "`);
    expect((error as Error).message).toContain(`session ${OLD}`);
  });
});

describe('an archived import does not block the session in another folder', () => {
  test('importSessionHere deletes our archived record made in another folder and imports again; the opencode session is not touched', async () => {
    const paseo = new FlowPaseo();
    await adoptNew(paseo);
    await unbind({ store, paseo, teamId: NEW_ID, sleep: async () => {}, pollMs: 1, timeoutMs: 20 });
    const archived = [...paseo.agents.values()].find(a => a.sessionId === NEW)!;
    expect(archived.archived).toBe(true);
    const elsewhere = join(root, 'b042-folder');
    await expect(paseo.importSession({ sessionId: NEW, cwd: elsewhere, labels: {} })).rejects.toThrow(/cwd does not match/);
    const imported = await importSessionHere(paseo, { sessionId: NEW, cwd: elsewhere, labels: { 'agent-teams.team': 'x' } });
    expect(imported).toMatchObject({ archived: false, cwd: elsewhere });
    expect(paseo.calls).toContain(`delete ${archived.id}`);
    expect([...paseo.agents.values()].filter(a => a.sessionId === NEW)).toHaveLength(1);
  });

  test('a record that is not ours (another provider, or no team label) is never deleted', async () => {
    const paseo = new FlowPaseo('srv_1', [
      { id: 'ag_x', provider: 'claude', cwd: '/a', workspaceId: 'w', status: 'closed', archived: true, sessionId: NEW, labels: { 'agent-teams.team': 't' }, metadata: {} },
    ]);
    await expect(importSessionHere(paseo, { sessionId: NEW, cwd: '/b', labels: {} })).rejects.toThrow(/cwd does not match/);
    const plain = new FlowPaseo('srv_1', [
      { id: 'ag_y', provider: ADOPT_PROVIDER, cwd: '/a', workspaceId: 'w', status: 'closed', archived: true, sessionId: NEW, labels: {}, metadata: {} },
    ]);
    await expect(importSessionHere(plain, { sessionId: NEW, cwd: '/b', labels: {} })).rejects.toThrow(/cwd does not match/);
    expect(paseo.calls.some(c => c.startsWith('delete'))).toBe(false);
    expect(plain.calls.some(c => c.startsWith('delete'))).toBe(false);
  });

  test('when the record cannot be removed the error names it and the command that removes it', async () => {
    const paseo = new FlowPaseo('srv_1', [
      { id: 'ag_z', provider: ADOPT_PROVIDER, cwd: '/a', workspaceId: 'w', status: 'closed', archived: true, sessionId: NEW, labels: { 'agent-teams.team': 't' }, metadata: {} },
    ]);
    paseo.deleteAgent = async () => { throw new Error('refused'); };
    await expect(importSessionHere(paseo, { sessionId: NEW, cwd: '/b', labels: {} })).rejects.toThrow(/paseo delete ag_z/);
  });

  test('the raw folder error is explained, with the folder the session is in and the command to open it', () => {
    const text = explainImportError(new Error(`Provider session cwd does not match import cwd: ${NEW}`), NEW, '/some/where').message;
    expect(text).toContain('/some/where');
    expect(text).toContain(`opencode -s ${NEW}`);
    expect(text).not.toBe(`Provider session cwd does not match import cwd: ${NEW}`);
  });

  test('adopt in a new folder after team end succeeds (it failed with the raw cwd error)', async () => {
    const paseo = new FlowPaseo();
    await adoptNew(paseo);
    await unbind({ store, paseo, teamId: NEW_ID, sleep: async () => {}, pollMs: 1, timeoutMs: 20 });
    sessions[NEW] = join(root, 'my-own-folder');
    const outcome = await adoptTeam(deps(paseo), { sessionId: NEW, env, dir: join(root, 'my-own-folder'), allowDir: true });
    expect(outcome.status).toBe('adopted');
  });
});

describe('rehome moves the existing team onto a new session', () => {
  test('the whole story of the report: adopt made a stray team, it was ended, the session moved, rehome moves the original team here', async () => {
    const paseo = new FlowPaseo();
    const dir = await adoptOld(paseo);
    const oldAgent = teamOf(store, OLD_ID)!.orchestrator!.agentId;
    await adoptNew(paseo);
    await unbind({ store, paseo, teamId: NEW_ID, sleep: async () => {}, pollMs: 1, timeoutMs: 20 });
    sessions[NEW] = dir;
    paseo.calls.length = 0;

    const outcome = await rehomeTeam(deps(paseo), { teamId: OLD_ID.slice(0, 8), sessionId: NEW });
    expect(outcome).toMatchObject({ status: 'rehomed', teamId: OLD_ID, sessionId: NEW, directory: dir, previous: { sessionId: OLD, agentId: oldAgent, archived: true }, warnings: [] });
    if (outcome.status !== 'rehomed') return;
    expect(outcome.checks.filter(c => !c.ok)).toEqual([]);
    const team = teamOf(store, OLD_ID)!;
    expect(team.orchestrator).toMatchObject({ sessionId: NEW, agentId: outcome.agentId });
    expect(team.members.filter(m => m.label === 'orchestrator')).toEqual([expect.objectContaining({ agentId: outcome.agentId })]);
    expect(team.name).toBe(teamOf(store, OLD_ID)!.name);
    expect(paseo.agents.get(oldAgent)).toMatchObject({ archived: true });
    expect(paseo.agents.get(outcome.agentId)).toMatchObject({ archived: false, cwd: dir, sessionId: NEW });
    expect(paseo.agents.get(outcome.agentId)!.metadata).toHaveProperty('team');
    expect(helpers).toEqual([{ id: OLD_ID, sendRequest: false }]);
    const order = paseo.calls.filter(c => /^(import|archive|delete)/.test(c));
    expect(order.indexOf('import')).toBeLessThan(order.findIndex(c => c === `archive ${oldAgent}`));
    expect(teamOf(store, NEW_ID)!.endedAt).toBeDefined();
    const text = describeRehome(outcome);
    expect(text).toContain(`now has session ${NEW} as its orchestrator`);
    expect(text).toContain('plain session again');
  });

  test('a session that is still the live agent of a stray team in another folder is refused, with the way out', async () => {
    const paseo = new FlowPaseo();
    const dir = await adoptOld(paseo);
    await adoptNew(paseo);
    sessions[NEW] = dir;
    const error = await rehomeTeam(deps(paseo), { teamId: OLD_ID, sessionId: NEW }).catch(e => e as Error);
    expect((error as Error).message).toMatch(/in .*not in this team's folder/);
    expect(teamOf(store, OLD_ID)!.orchestrator!.sessionId).toBe(OLD);
  });

  test('the session has to be in the team\'s folder first: it says how to move it and changes nothing', async () => {
    const paseo = new FlowPaseo();
    const dir = await adoptOld(paseo);
    sessions[NEW] = join(root, 'elsewhere');
    paseo.calls.length = 0;
    const outcome = await rehomeTeam(deps(paseo), { teamId: OLD_ID, sessionId: NEW });
    expect(outcome).toEqual({ status: 'move-needed', teamId: OLD_ID, directory: dir, sessionId: NEW });
    expect(paseo.mutations).toEqual([]);
    expect(describeRehome(outcome)).toContain('session.move');
    expect(describeRehome(outcome)).toContain(`team rehome ${OLD_ID.slice(0, 8)}`);
  });

  test('refused with nothing changed: the old orchestrator is running a turn, the session is the team\'s own, the team ended, a stray team has members', async () => {
    const paseo = new FlowPaseo();
    const dir = await adoptOld(paseo);
    sessions[NEW] = dir;
    const oldAgent = teamOf(store, OLD_ID)!.orchestrator!.agentId;
    paseo.agents.get(oldAgent)!.status = 'running';
    paseo.calls.length = 0;
    await expect(rehomeTeam(deps(paseo), { teamId: OLD_ID, sessionId: NEW })).rejects.toThrow(/running a turn/);
    expect(paseo.mutations).toEqual([]);
    paseo.agents.get(oldAgent)!.status = 'idle';
    await expect(rehomeTeam(deps(paseo), { teamId: OLD_ID, sessionId: OLD })).rejects.toThrow(/already is the orchestrator/);
    await expect(rehomeTeam(deps(paseo), { teamId: 'nope', sessionId: NEW })).rejects.toThrow(/no adopted team/);
    store.save({ id: NEW_ID, name: 'stray', workspaceId: 'w', directory: '/x', serverId: 'srv_1', createdAt: 'x', members: [
      { label: 'orchestrator', serverId: 'srv_1', agentId: 'ag_s', provider: 'opencode', addedAt: 'x' },
      { label: 'coder-1', serverId: 'srv_1', agentId: 'ag_c', provider: 'opencode', addedAt: 'x' },
    ], orchestrator: { sessionId: NEW, agentId: 'ag_s', serverId: 'srv_1', adoptedAt: 'x' } } as never);
    await expect(rehomeTeam(deps(paseo), { teamId: OLD_ID, sessionId: NEW })).rejects.toThrow(/has members of its own/);
    expect(paseo.mutations).toEqual([]);
    store.update(OLD_ID, t => { t.endedAt = 'x'; });
    await expect(rehomeTeam(deps(paseo), { teamId: OLD_ID, sessionId: NEW })).rejects.toThrow(/has ended/);
  });

  test('when the old agent cannot be archived the team already names the new session, and the warning says what to run', async () => {
    const paseo = new FlowPaseo();
    const dir = await adoptOld(paseo);
    sessions[NEW] = dir;
    const oldAgent = teamOf(store, OLD_ID)!.orchestrator!.agentId;
    const archive = paseo.archive.bind(paseo);
    paseo.archive = async id => { if (id === oldAgent) throw new Error('daemon said no'); return archive(id); };
    const outcome = await rehomeTeam(deps(paseo), { teamId: OLD_ID, sessionId: NEW });
    expect(outcome.status === 'rehomed' && outcome.warnings.join()).toContain(`paseo archive ${oldAgent}`);
    expect(teamOf(store, OLD_ID)!.orchestrator!.sessionId).toBe(NEW);
  });

  test('a failure before team.json changes leaves the team on its old orchestrator', async () => {
    const paseo = new FlowPaseo();
    const dir = await adoptOld(paseo);
    sessions[NEW] = dir;
    const oldAgent = teamOf(store, OLD_ID)!.orchestrator!.agentId;
    paseo.importError = 'Provider session is bound to another bridge: already bound';
    await expect(rehomeTeam(deps(paseo), { teamId: OLD_ID, sessionId: NEW })).rejects.toThrow(/bound to another/);
    expect(teamOf(store, OLD_ID)!.orchestrator).toMatchObject({ sessionId: OLD, agentId: oldAgent });
    expect(paseo.agents.get(oldAgent)!.archived).toBe(false);
    expect(helpers).toEqual([]);
  });
});
