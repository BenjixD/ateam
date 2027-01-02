import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { existsSync, mkdirSync, statSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { activate, unbind, waitIdle } from '../../server/adopt/activate';
import { adoptTeam, ownsPartialImport, type AdoptDeps } from '../../server/adopt/adopt';
import { attachTeam, rollBackTeam } from '../../server/adopt/attach';
import type { AdoptedTeam } from '../../server/adopt/state';
import { checkProjectDir } from '../../server/adopt/dirs';
import { teamIdForSession, uuidv5 } from '../../server/adopt/ids';
import { migrateTeams } from '../../server/adopt/migrate';
import { ADOPT_PROVIDER, type AdoptPaseo, type AgentInfo } from '../../server/adopt/paseo';
import { parseSessionExport } from '../../server/adopt/session';
import { LABEL_NONCE, readRequest, teamOf, writeRequest } from '../../server/adopt/state';
import { TeamBusyError, TeamStore } from '../../server/team/store';

const SES = 'ses_d842d08eaffeaYOKodiI8OaFPf';
const ID = teamIdForSession(SES);

let root: string;
let store: TeamStore;
let project: string;
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'agent-teams-adopt-')));
  store = new TeamStore(join(root, 'teams'));
  project = join(root, 'projects', ID);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

class FakePaseo implements AdoptPaseo {
  agents = new Map<string, AgentInfo>();
  calls: string[] = [];
  providerError?: string;
  importError?: string;
  /** Makes reload fail (the bridge could not bind). */
  reloadError?: string;
  /** The import makes the agent, then fails (a dropped connection). */
  importThenFail?: string;
  /** The next import fails; later ones work. */
  importErrorOnce?: string;
  /** The metadata update fails. */
  metadataError?: string;
  /** The import makes a new agent instead of restoring the old one. */
  importNewAgent = false;
  /** Only the next import makes a new agent; the one after restores the archived record. */
  importNewAgentOnce = false;
  server = 'srv_1';
  next = 1;
  async serverId() { return this.server; }
  async ensureProvider() { if (this.providerError) throw new Error(this.providerError); }
  async listBySession(sessionId: string) { return [...this.agents.values()].filter(a => a.sessionId === sessionId); }
  async findBySession(sessionId: string) {
    const hits = [...this.agents.values()].filter(a => a.sessionId === sessionId);
    return hits.find(a => !a.archived) ?? hits[0];
  }
  closed = false;
  async get(id: string) { await new Promise(r => setTimeout(r, 0)); if (this.closed) throw new Error('Daemon client closed'); return this.agents.get(id); }
  async importSession(input: { sessionId: string; cwd: string; labels: Record<string, string> }) {
    this.calls.push('import');
    if (this.importError) throw new Error(this.importError);
    if (this.importErrorOnce) { const message = this.importErrorOnce; this.importErrorOnce = undefined; throw new Error(message); }
    const makeNew = this.importNewAgent || this.importNewAgentOnce;
    this.importNewAgentOnce = false;
    const old = makeNew ? undefined : [...this.agents.values()].find(a => a.sessionId === input.sessionId);
    const agent: AgentInfo = { ...(old ?? { id: `ag_${this.next++}`, metadata: {} }), provider: ADOPT_PROVIDER, cwd: input.cwd, workspaceId: 'ws_1', status: 'idle', archived: false, sessionId: input.sessionId, labels: input.labels };
    this.agents.set(agent.id, agent);
    if (this.importThenFail) throw new Error(this.importThenFail);
    return agent;
  }
  /** Where each agent's timeline ends; grows when a test says the conversation went on. */
  seqs = new Map<string, number>();
  async timelineSeq(id: string) { return this.seqs.get(id) ?? 7; }
  async setMetadata(id: string, patch: Record<string, unknown>) { this.calls.push('setMetadata'); if (this.metadataError) throw new Error(this.metadataError); const a = this.agents.get(id)!; a.metadata = { ...a.metadata, ...patch }; }
  async setWorkspaceMetadata() { this.calls.push('setWorkspaceMetadata'); }
  async reload(id: string) {
    this.calls.push(`reload ${id}`);
    if (this.reloadError) throw new Error(this.reloadError);
    const agent = this.agents.get(id);
    if (agent && agent.status === 'closed') agent.status = 'idle';
  }
  async archive(id: string) { this.calls.push(`archive ${id}`); this.agents.get(id)!.archived = true; }
  async deleteAgent(id: string) { this.calls.push(`delete ${id}`); this.agents.delete(id); }
  async send(id: string, text: string) { this.calls.push(`send ${id}: ${text}`); }
  async close() { this.calls.push('close'); this.closed = true; }
}

function deps(paseo: FakePaseo, session: { directory: string; parentId?: string }, scheduled: string[] = []): AdoptDeps {
  return {
    readSession: async id => ({ id, ...session }),
    connect: async () => { paseo.closed = false; return paseo; },
    store,
    scheduleActivation: id => { scheduled.push(id); },
    now: () => new Date('2026-12-15T00:00:00Z'),
  };
}

describe('ids', () => {
  test('uuidv5 matches the RFC 4122 test vector and the documented session id', () => {
    expect(uuidv5('www.example.com', '6ba7b810-9dad-11d1-80b4-00c04fd430c8')).toBe('2ed6657d-e927-568b-95e1-2665a8aea6a2');
    expect(uuidv5(SES, '6ba7b811-9dad-11d1-80b4-00c04fd430c8')).toBe('5d40ec89-ef4e-5d4f-a798-49cb0bdf013e');
    expect(teamIdForSession(SES)).toBe(teamIdForSession(SES));
    expect(teamIdForSession(SES)).not.toBe(teamIdForSession('ses_other'));
  });
});

describe('checkProjectDir', () => {
  const opts = { home: '/Users/x', cwd: '/Users/x/work', tmpRoots: ['/tmp'] };
  test('refuses /, home, the cwd and temp folders; --allow-dir lifts it', () => {
    for (const dir of ['/', '/Users/x', '/Users/x/work', '/tmp/a']) expect(() => checkProjectDir(dir, opts)).toThrow(/needs a folder of its own/);
    expect(checkProjectDir('/Users/x/work', { ...opts, allowDir: true })).toContain('work');
    expect(checkProjectDir('/Users/x/.agent-teams/projects/a', opts)).toContain('projects/a');
  });
});

describe('parseSessionExport', () => {
  test('reads the directory, the parent and the title', () => {
    const text = JSON.stringify({ info: { id: SES, parentID: 'ses_p', title: 'T', location: { directory: '/d' } }, messages: [] });
    expect(parseSessionExport(text, SES)).toEqual({ id: SES, directory: '/d', parentId: 'ses_p', title: 'T' });
    expect(() => parseSessionExport('{"info":{}}', SES)).toThrow(/did not report a directory/);
  });
});

describe('adopt', () => {
  test('run 1: the session is elsewhere: prepares the folder and asks for the move, imports nothing', async () => {
    const paseo = new FakePaseo();
    const out = await adoptTeam(deps(paseo, { directory: root }), { sessionId: SES, dir: project, task: 'do it', allowDir: true });
    expect(out).toMatchObject({ status: 'move-needed', teamId: ID, directory: project });
    expect(existsSync(project)).toBe(true);
    expect(readRequest(store, ID)).toMatchObject({ task: 'do it', directory: project });
    expect(paseo.calls).not.toContain('import');
    expect(teamOf(store, ID)).toBeUndefined();
  });

  test('run 2: imports into the session folder, records team.json, sets metadata, schedules the activation', async () => {
    mkdirSync(project, { recursive: true });
    const paseo = new FakePaseo();
    const scheduled: string[] = [];
    const first = await adoptTeam(deps(paseo, { directory: root }, scheduled), { sessionId: SES, dir: project, task: 'do it', allowDir: true });
    expect(first.status).toBe('move-needed');
    const out = await adoptTeam(deps(paseo, { directory: project }, scheduled), { sessionId: SES });
    expect(out).toMatchObject({ status: 'adopted', teamId: ID, agentId: 'ag_1', activation: 'scheduled' });
    if (out.status === 'move-needed') throw new Error('unreachable');
    expect(out.checks.filter(c => !c.ok)).toEqual([]);
    const team = teamOf(store, ID)!;
    expect(team.orchestrator).toEqual({ sessionId: SES, agentId: 'ag_1', serverId: 'srv_1', adoptedAt: '2026-12-15T00:00:00.000Z', boundarySeq: 7 });
    expect(team.directory).toBe(project);
    expect(team.members.map(m => m.label)).toEqual(['orchestrator']);
    expect(paseo.agents.get('ag_1')!.metadata).toEqual({ team: expect.objectContaining({ id: ID, label: 'orchestrator' }) });
    expect(paseo.agents.get('ag_1')!.labels).toEqual({ 'agent-teams.team': ID, 'agent-teams.role': 'orchestrator', [LABEL_NONCE]: expect.stringMatching(/^[0-9a-f]{48}$/) });
    expect(readRequest(store, ID)?.nonce).toBeUndefined();
    expect(paseo.calls.filter(c => c.startsWith('reload'))).toEqual([]);
    expect(scheduled).toEqual([ID]);
    expect(existsSync(store.teamFilePath(ID))).toBe(true);
  });

  test('a repeat is idempotent: no second import, same agent, no second activation once the prompt went out', async () => {
    const paseo = new FakePaseo();
    const scheduled: string[] = [];
    const d = deps(paseo, { directory: project }, scheduled);
    mkdirSync(project, { recursive: true });
    await adoptTeam(d, { sessionId: SES, dir: project, allowDir: true });
    expect(await adoptTeam(d, { sessionId: SES })).toMatchObject({ status: 'already-adopted', agentId: 'ag_1', activation: 'none' });
    expect(paseo.calls.filter(c => c === 'import')).toHaveLength(1);
    expect(scheduled).toHaveLength(1);
  });

  test('the boundary is where the timeline ended at import; a repeat keeps it, a record without one gets it from the timeline', async () => {
    const paseo = new FakePaseo();
    const d = deps(paseo, { directory: project }, []);
    mkdirSync(project, { recursive: true });
    await adoptTeam(d, { sessionId: SES, dir: project, allowDir: true });
    paseo.seqs.set('ag_1', 40);
    await adoptTeam(d, { sessionId: SES });
    expect(teamOf(store, ID)!.orchestrator!.boundarySeq).toBe(7);
    store.update(ID, team => { delete team.orchestrator!.boundarySeq; });
    await adoptTeam(d, { sessionId: SES });
    expect(teamOf(store, ID)!.orchestrator!.boundarySeq).toBe(40);
  });

  test('a subagent session is refused before anything is touched', async () => {
    const paseo = new FakePaseo();
    await expect(adoptTeam(deps(paseo, { directory: project, parentId: 'ses_parent' }), { sessionId: SES })).rejects.toThrow(/subagent/);
    expect(paseo.calls).toEqual([]);
    expect(teamOf(store, ID)).toBeUndefined();
  });

  test('a missing provider stops it with the reason', async () => {
    const paseo = new FakePaseo();
    paseo.providerError = 'opencode-team is not available';
    await expect(adoptTeam(deps(paseo, { directory: project }), { sessionId: SES })).rejects.toThrow(/not available/);
    expect(paseo.calls).not.toContain('import');
    expect(paseo.calls).toContain('close');
  });

  test('another agent on the session is never taken over', async () => {
    const paseo = new FakePaseo();
    paseo.agents.set('ag_x', { id: 'ag_x', provider: 'opencode', cwd: project, workspaceId: 'w', status: 'idle', archived: false, sessionId: SES, labels: {}, metadata: {} });
    mkdirSync(project, { recursive: true });
    await expect(adoptTeam(deps(paseo, { directory: project }), { sessionId: SES })).rejects.toThrow(/left as it is/);
    expect(paseo.calls).not.toContain('import');
    expect(teamOf(store, ID)).toBeUndefined();
  });

  test('a session bound to another bridge: Paseo\'s refusal is explained and nothing is recorded', async () => {
    const paseo = new FakePaseo();
    paseo.importError = 'Provider session is already bound to a Paseo agent';
    mkdirSync(project, { recursive: true });
    await expect(adoptTeam(deps(paseo, { directory: project }), { sessionId: SES, env: { AGENT_TEAMS_HOME: root } })).rejects.toThrow(/another Paseo bridge or agent/);
    expect(teamOf(store, ID)).toBeUndefined();
  });

  test('an archived agent of the session is restored by the import and keeps its id', async () => {
    const paseo = new FakePaseo();
    paseo.agents.set('ag_old', { id: 'ag_old', provider: ADOPT_PROVIDER, cwd: project, workspaceId: 'w', status: 'closed', archived: true, sessionId: SES, labels: {}, metadata: {} });
    mkdirSync(project, { recursive: true });
    const out = await adoptTeam(deps(paseo, { directory: project }), { sessionId: SES, env: { AGENT_TEAMS_HOME: root } });
    expect(out).toMatchObject({ status: 'adopted', agentId: 'ag_old' });
  });

  test('--dir to a refused folder fails before Paseo is contacted', async () => {
    const paseo = new FakePaseo();
    await expect(adoptTeam(deps(paseo, { directory: root }), { sessionId: SES, dir: '/', cwd: root })).rejects.toThrow(/root folder/);
    expect(paseo.calls).toEqual([]);
  });
});

describe('a half-done adoption', () => {
  test('an import that makes the agent and then throws is picked up in the same run', async () => {
    const paseo = new FakePaseo();
    paseo.importThenFail = 'socket closed';
    mkdirSync(project, { recursive: true });
    const out = await adoptTeam(deps(paseo, { directory: project }), { sessionId: SES, env: { AGENT_TEAMS_HOME: root } });
    expect(out).toMatchObject({ status: 'adopted', agentId: 'ag_1' });
    expect(teamOf(store, ID)?.orchestrator?.agentId).toBe('ag_1');
    expect(paseo.agents.get('ag_1')!.metadata).toHaveProperty('team');
  });

  /** What a run that died after the import leaves: team.json without the orchestrator, the metadata gone, the nonce still pending. */
  const crashAfterImport = async (paseo: FakePaseo) => {
    mkdirSync(project, { recursive: true });
    const d = deps(paseo, { directory: project });
    await adoptTeam(d, { sessionId: SES, dir: project, allowDir: true });
    const nonce = paseo.agents.get('ag_1')!.labels[LABEL_NONCE];
    store.update(ID, t => { delete (t as any).orchestrator; });
    paseo.agents.get('ag_1')!.metadata = {};
    writeRequest(store, ID, { ...readRequest(store, ID)!, nonce });
    paseo.calls.length = 0;
    return { d, nonce };
  };

  test('a run that died between the import and team.json is finished by the next adopt, without a second import', async () => {
    const paseo = new FakePaseo();
    const { d } = await crashAfterImport(paseo);
    expect(await adoptTeam(d, { sessionId: SES })).toMatchObject({ status: 'adopted', agentId: 'ag_1' });
    expect(paseo.calls).not.toContain('import');
    expect(teamOf(store, ID)?.orchestrator?.agentId).toBe('ag_1');
    expect(paseo.agents.get('ag_1')!.metadata).toHaveProperty('team');
  });

  test('the nonce is random, in the request file (0600) and on the import labels, and is consumed when team.json is committed', async () => {
    const paseo = new FakePaseo();
    mkdirSync(project, { recursive: true });
    paseo.importThenFail = 'socket closed';
    const seen: Array<string | undefined> = [];
    const original = paseo.importSession.bind(paseo);
    paseo.importSession = async input => {
      seen.push(readRequest(store, ID)?.nonce);
      expect(statSync(join(root, 'teams', ID, 'request.json')).mode & 0o777).toBe(0o600);
      expect(input.labels[LABEL_NONCE]).toBe(seen[0]);
      return original(input);
    };
    await adoptTeam(deps(paseo, { directory: project }), { sessionId: SES, env: { AGENT_TEAMS_HOME: root } });
    expect(seen[0]).toMatch(/^[0-9a-f]{48}$/);
    expect(readRequest(store, ID)?.nonce).toBeUndefined();
    expect(statSync(join(root, 'teams', ID, 'request.json')).mode & 0o777).toBe(0o600);
  });

  test('every predictable field matches but the capability does not: the agent is refused, never adopted, no metadata written', async () => {
    const paseo = new FakePaseo();
    const { d, nonce } = await crashAfterImport(paseo);
    const agent = paseo.agents.get('ag_1')!;
    for (const labels of [{ ...agent.labels, [LABEL_NONCE]: 'f'.repeat(nonce.length) }, { ...agent.labels, [LABEL_NONCE]: '' }, (({ [LABEL_NONCE]: _n, ...rest }) => rest)(agent.labels)]) {
      agent.labels = labels;
      await expect(adoptTeam(d, { sessionId: SES })).rejects.toThrow(/not this team's orchestrator/);
      expect(teamOf(store, ID)?.orchestrator).toBeUndefined();
      expect(agent.metadata).toEqual({});
    }
    expect(paseo.calls.filter(c => c === 'import' || c === 'setMetadata')).toEqual([]);
  });

  test('without a pending nonce (never started, or already consumed) nothing is recoverable', async () => {
    const paseo = new FakePaseo();
    const { d } = await crashAfterImport(paseo);
    writeRequest(store, ID, { ...readRequest(store, ID)!, nonce: undefined });
    await expect(adoptTeam(d, { sessionId: SES })).rejects.toThrow(/not this team's orchestrator/);
  });

  test('team.json comes before the metadata: if the metadata call fails, no agent is an orchestrator by its metadata alone', async () => {
    const paseo = new FakePaseo();
    paseo.setMetadata = async () => { throw new Error('boom'); };
    mkdirSync(project, { recursive: true });
    await expect(adoptTeam(deps(paseo, { directory: project }), { sessionId: SES, env: { AGENT_TEAMS_HOME: root } })).rejects.toThrow(/attach/);
    expect(teamOf(store, ID)?.orchestrator?.agentId).toBe('ag_1');
    expect(paseo.agents.get('ag_1')!.metadata).toEqual({});
  });

  test('an agent that is not exactly ours is still refused', async () => {
    const paseo = new FakePaseo();
    mkdirSync(project, { recursive: true });
    await adoptTeam(deps(paseo, { directory: project }), { sessionId: SES, dir: project, allowDir: true });
    store.update(ID, t => { delete (t as any).orchestrator; });
    const agent = paseo.agents.get('ag_1')!;
    const nonce = agent.labels[LABEL_NONCE];
    const expected = { sessionId: SES, teamId: ID, directory: project, nonce };
    expect(ownsPartialImport(agent, expected)).toBe(true);
    expect(ownsPartialImport(agent, { ...expected, nonce: undefined })).toBe(false);
    expect(ownsPartialImport(agent, { ...expected, nonce: nonce.replace(/.$/, c => (c === '0' ? '1' : '0')) })).toBe(false);
    expect(ownsPartialImport({ ...agent, labels: {} }, expected)).toBe(false);
    expect(ownsPartialImport({ ...agent, labels: { ...agent.labels, 'agent-teams.team': 'x' } }, expected)).toBe(false);
    expect(ownsPartialImport({ ...agent, provider: 'opencode' }, expected)).toBe(false);
    expect(ownsPartialImport({ ...agent, cwd: root }, expected)).toBe(false);
    expect(ownsPartialImport({ ...agent, sessionId: 'ses_other' }, expected)).toBe(false);
  });

  test('attach says an unfinished adoption is finished by adopt', async () => {
    const paseo = new FakePaseo();
    mkdirSync(project, { recursive: true });
    await adoptTeam(deps(paseo, { directory: project }), { sessionId: SES, dir: project, allowDir: true });
    rmSync(join(root, 'teams', ID, 'team.json'));
    await expect(attachTeam(deps(paseo, { directory: project }), { sessionId: SES })).rejects.toThrow(/unfinished.*team adopt/);
  });
});

describe('attach', () => {
  const adopted = async (paseo: FakePaseo) => {
    mkdirSync(project, { recursive: true });
    await adoptTeam(deps(paseo, { directory: project }), { sessionId: SES, dir: project, allowDir: true });
    paseo.calls.length = 0;
  };

  test('an idle active agent is reloaded and verified', async () => {
    const paseo = new FakePaseo();
    await adopted(paseo);
    const out = await attachTeam({ ...deps(paseo, { directory: project }), scheduleActivation: () => { throw new Error('no'); } }, { sessionId: SES });
    expect(out).toMatchObject({ action: 'reloaded', ok: true });
    expect(paseo.calls).toContain('reload ag_1');
  });

  test('a busy agent is not reloaded: a helper is scheduled instead', async () => {
    const paseo = new FakePaseo();
    await adopted(paseo);
    paseo.agents.get('ag_1')!.status = 'running';
    const scheduled: string[] = [];
    const out = await attachTeam({ ...deps(paseo, { directory: project }), scheduleActivation: id => { scheduled.push(id); } }, { sessionId: SES });
    expect(out.action).toBe('reload-scheduled');
    expect(scheduled).toEqual([ID]);
    expect(paseo.calls.some(c => c.startsWith('reload'))).toBe(false);
  });

  test('a closed (not archived) agent is reopened at once, not waited for', async () => {
    const paseo = new FakePaseo();
    await adopted(paseo);
    paseo.agents.get('ag_1')!.status = 'closed';
    const out = await attachTeam({ ...deps(paseo, { directory: project }), scheduleActivation: () => { throw new Error('no helper: nothing is running'); }, timing: { sleep: async () => {}, pollMs: 1, timeoutMs: 50 } }, { sessionId: SES });
    expect(out).toMatchObject({ action: 'reloaded', agentId: 'ag_1', ok: true });
    expect(paseo.calls).toContain('reload ag_1');
  });

  const closedWithBrokenBridge = async () => {
    const paseo = new FakePaseo();
    await adopted(paseo);
    paseo.agents.get('ag_1')!.status = 'closed';
    paseo.reloadError = 'agent_refresh_failed: Cannot connect the Paseo tool bridge to OpenCode';
    return paseo;
  };
  const recovering = (paseo: FakePaseo) => attachTeam({ ...deps(paseo, { directory: project }), scheduleActivation: () => { throw new Error('no'); }, timing: { sleep: async () => {}, pollMs: 1, timeoutMs: 50 } }, { sessionId: SES, recover: true });
  const recordBefore = () => readFileSync(join(store.folder(ID), 'team.json'), 'utf8');

  test('a closed agent whose reload fails is left alone unless the user asks for recovery', async () => {
    const paseo = await closedWithBrokenBridge();
    const before = recordBefore();
    await expect(attachTeam(deps(paseo, { directory: project }), { sessionId: SES })).rejects.toThrow(/Nothing was changed.*attach --recover/s);
    expect(paseo.calls.filter(c => /^(archive|import)/.test(c))).toEqual([]);
    expect(paseo.agents.get('ag_1')!.archived).toBe(false);
    expect(recordBefore()).toBe(before);
  });

  test('with --recover a closed agent whose reload fails is archived and restored by importing the session again', async () => {
    const paseo = await closedWithBrokenBridge();
    const out = await recovering(paseo);
    expect(out).toMatchObject({ action: 'restored', agentId: 'ag_1', ok: true });
    expect(paseo.calls.filter(c => /^(reload|archive|import)/.test(c))).toEqual(['reload ag_1', 'archive ag_1', 'import']);
  });

  test('recovery archives nothing when the agent started running after the check: it is left as it is', async () => {
    const paseo = await closedWithBrokenBridge();
    const before = recordBefore();
    paseo.reload = async id => { paseo.calls.push(`reload ${id}`); paseo.agents.get(id)!.status = 'running'; throw new Error('agent_refresh_failed: Cannot connect the Paseo tool bridge to OpenCode'); };
    await expect(recovering(paseo)).rejects.toThrow(/it is running now, so it was left alone.*Nothing was changed/s);
    expect(paseo.calls.filter(c => /^(archive|import|delete)/.test(c))).toEqual([]);
    expect(paseo.agents.get('ag_1')).toMatchObject({ archived: false, status: 'running' });
    expect(recordBefore()).toBe(before);
  });

  test('recovery whose import fails puts the archived record back and leaves team.json as it was', async () => {
    const paseo = await closedWithBrokenBridge();
    const before = recordBefore();
    paseo.importErrorOnce = 'import refused';
    await expect(recovering(paseo)).rejects.toThrow(/reload failed.*restoring it failed too \(import refused\).*ag_1 is active again and team.json is as it was/s);
    expect(paseo.calls.filter(c => /^(archive|import)/.test(c))).toEqual(['archive ag_1', 'import', 'import']);
    expect(paseo.agents.get('ag_1')!.archived).toBe(false);
    expect(recordBefore()).toBe(before);
  });

  test('recovery that fails after the import, in the metadata, leaves team.json as it was and the agent restored', async () => {
    const paseo = await closedWithBrokenBridge();
    const before = recordBefore();
    paseo.metadataError = 'metadata refused';
    await expect(recovering(paseo)).rejects.toThrow(/metadata refused/);
    expect(recordBefore()).toBe(before);
    expect(paseo.agents.get('ag_1')!.archived).toBe(false);
  });

  test('recovery that fails before it wrote team.json writes nothing back: an update committed meanwhile survives', async () => {
    const paseo = await closedWithBrokenBridge();
    const other = new TeamStore((store as unknown as { dir: string }).dir);
    paseo.metadataError = 'metadata refused';
    const refuse = paseo.setMetadata.bind(paseo);
    paseo.setMetadata = async (...args: Parameters<typeof refuse>) => {
      other.update(ID, t => { t.description = 'committed during recovery'; t.project = { goals: [{ id: 'G1', text: 'Kept' }], outcomes: [], changes: [] }; });
      return refuse(...args);
    };
    await expect(recovering(paseo)).rejects.toThrow(/metadata refused.*ag_1 is active again and team.json is as it was/s);
    expect(teamOf(store, ID)).toMatchObject({ description: 'committed during recovery', project: { goals: [{ id: 'G1', text: 'Kept' }] } });
  });

  test('recovery that fails after it wrote team.json puts back only what attach wrote: the project, members and other updates committed meanwhile stay', async () => {
    const paseo = await closedWithBrokenBridge();
    const other = new TeamStore((store as unknown as { dir: string }).dir);
    const orchestratorBefore = structuredClone(teamOf(store, ID)!.orchestrator);
    const write = store.upsert.bind(store);
    store.upsert = ((...args: Parameters<typeof write>) => {
      write(...args);
      other.update(ID, t => {
        t.description = 'committed after the write';
        t.project = { goals: [{ id: 'G1', text: 'Kept' }], outcomes: [], changes: [] };
        t.members.push({ label: 'coder-1', serverId: 'srv_test', agentId: 'w1', provider: 'opencode', addedAt: 'now' } as never);
        t.directory = '/moved/meanwhile';
      });
      throw new Error('disk full after the write');
    }) as typeof store.upsert;
    await expect(recovering(paseo)).rejects.toThrow(/disk full after the write.*team.json is as it was, apart from what was written to it since/s);
    const now = teamOf(store, ID)!;
    expect(now.orchestrator).toEqual(orchestratorBefore);
    expect(now).toMatchObject({ directory: '/moved/meanwhile', description: 'committed after the write', project: { goals: [{ id: 'G1', text: 'Kept' }] } });
    expect(now.members.map(m => m.label).sort()).toEqual(['coder-1', 'orchestrator']);
  });

  test('recovery whose team write fails before it writes (the lock stays held) rolls nothing back: a newer value of a field attach owns survives', async () => {
    const paseo = await closedWithBrokenBridge();
    const other = new TeamStore((store as unknown as { dir: string }).dir);
    store.upsert = (() => {
      other.update(ID, t => { t.name = 'renamed meanwhile'; t.directory = '/moved/meanwhile'; t.project = { goals: [{ id: 'G1', text: 'Kept' }], outcomes: [], changes: [] }; });
      throw new TeamBusyError(ID);
    }) as typeof store.upsert;
    await expect(recovering(paseo)).rejects.toThrow(/being changed by something else.*team.json is as it was\)?/s);
    expect(teamOf(store, ID)).toMatchObject({ name: 'renamed meanwhile', directory: '/moved/meanwhile', project: { goals: [{ id: 'G1', text: 'Kept' }] } });
  });

  test('recovery that fails after its write restores what the write read under the lock, so a field committed while attach worked is not put back to its old value', async () => {
    const paseo = await closedWithBrokenBridge();
    const other = new TeamStore((store as unknown as { dir: string }).dir);
    const old = teamOf(store, ID)!;
    const setMetadata = paseo.setMetadata.bind(paseo);
    paseo.setMetadata = async (...args: Parameters<typeof setMetadata>) => {
      other.update(ID, t => { t.name = 'committed-before-builder'; t.directory = '/committed-before-builder'; });
      return setMetadata(...args);
    };
    const write = store.upsert.bind(store);
    store.upsert = ((...args: Parameters<typeof write>) => { write(...args); throw new Error('disk full after the write'); }) as typeof store.upsert;
    await expect(recovering(paseo)).rejects.toThrow(/disk full after the write/);
    const now = teamOf(store, ID)!;
    expect(old.directory).not.toBe('/committed-before-builder');
    expect(now).toMatchObject({ name: 'committed-before-builder', directory: '/committed-before-builder' });
  });

  test('rollBackTeam puts back a field only while it still holds what attach wrote, and touches nothing when attach built no record', async () => {
    await adopted(new FakePaseo());
    const base = structuredClone(teamOf(store, ID)!) as AdoptedTeam;
    const orchestrator = (agentId: string) => ({ ...base.orchestrator!, agentId });
    const before: AdoptedTeam = { ...base, name: 'old', directory: '/old', serverId: 'srv_old', orchestrator: orchestrator('ag_old') };
    const wrote: AdoptedTeam = { ...base, name: 'new', directory: '/new', serverId: 'srv_new', orchestrator: orchestrator('ag_new') };
    store.save({ ...wrote, name: 'renamed later', description: 'later' });
    expect(rollBackTeam(store, before, undefined)).toBe('is as it was');
    expect(teamOf(store, ID)!.directory).toBe('/new');
    rollBackTeam(store, before, wrote);
    expect(teamOf(store, ID)).toMatchObject({ name: 'renamed later', directory: '/old', serverId: 'srv_old', orchestrator: { agentId: 'ag_old' }, description: 'later' });
  });

  test('an import that returns a different agent whose setup fails is archived, the old record is active again and team.json names it', async () => {
    const paseo = await closedWithBrokenBridge();
    const before = recordBefore();
    paseo.importNewAgentOnce = true;
    paseo.metadataError = 'metadata refused';
    await expect(recovering(paseo)).rejects.toThrow(/metadata refused.*ag_1 is active again and team.json is as it was/s);
    expect(recordBefore()).toBe(before);
    expect(teamOf(store, ID)!.orchestrator!.agentId).toBe('ag_1');
    expect(paseo.agents.get('ag_1')!.archived).toBe(false);
    expect(paseo.agents.get('ag_2')!.archived).toBe(true);
    expect(paseo.agents.has('ag_3')).toBe(false);
  });

  test('when Paseo keeps importing the session as new agents, every stray is archived and the error says the old record stays archived', async () => {
    const paseo = await closedWithBrokenBridge();
    const before = recordBefore();
    paseo.importNewAgent = true;
    paseo.metadataError = 'metadata refused';
    await expect(recovering(paseo)).rejects.toThrow(/metadata refused.*recovery is only partial.*ag_1 stays archived.*another agent \(ag_3\).*attach/s);
    expect(recordBefore()).toBe(before);
    expect(teamOf(store, ID)!.orchestrator!.agentId).toBe('ag_1');
    expect([...paseo.agents.values()].filter(a => !a.archived).map(a => a.id)).toEqual([]);
    expect(paseo.agents.size).toBe(3);
  });

  test('a recovery that cannot archive the old record changes nothing', async () => {
    const paseo = await closedWithBrokenBridge();
    paseo.archive = async () => { throw new Error('archive refused'); };
    await expect(recovering(paseo)).rejects.toThrow(/could not be archived either \(archive refused\)\. Nothing was changed/);
    expect(paseo.calls.filter(c => c === 'import')).toEqual([]);
  });

  test('an import that returns a different agent, set up fully, becomes the orchestrator', async () => {
    const paseo = await closedWithBrokenBridge();
    paseo.importNewAgent = true;
    const out = await recovering(paseo);
    expect(out).toMatchObject({ action: 'imported', agentId: 'ag_2' });
    expect(teamOf(store, ID)!.orchestrator!.agentId).toBe('ag_2');
  });

  test('a closed agent that cannot be reopened either way says why, with both reasons', async () => {
    const paseo = new FakePaseo();
    await adopted(paseo);
    paseo.agents.get('ag_1')!.status = 'closed';
    paseo.reloadError = 'bridge bind failed';
    paseo.importError = 'import refused';
    await expect(recovering(paseo)).rejects.toThrow(/ag_1 is closed.*reload failed \(bridge bind failed\).*restoring it failed too/s);
  });

  test('an archived agent is restored by importing it again, and the record is repaired', async () => {
    const paseo = new FakePaseo();
    await adopted(paseo);
    paseo.agents.get('ag_1')!.archived = true;
    const out = await attachTeam(deps(paseo, { directory: project }), { sessionId: SES });
    expect(out).toMatchObject({ action: 'restored', agentId: 'ag_1', ok: true });
  });

  test('a different agent on the session is refused, not stolen', async () => {
    const paseo = new FakePaseo();
    await adopted(paseo);
    paseo.agents.get('ag_1')!.archived = true;
    paseo.agents.set('ag_2', { id: 'ag_2', provider: ADOPT_PROVIDER, cwd: project, workspaceId: 'w', status: 'idle', archived: false, sessionId: SES, labels: {}, metadata: {} });
    await expect(attachTeam(deps(paseo, { directory: project }), { sessionId: SES })).rejects.toThrow(/team.json names ag_1/);
  });

  test('a session that adopted nothing says so', async () => {
    await expect(attachTeam(deps(new FakePaseo(), { directory: project }), { sessionId: SES })).rejects.toThrow(/no adopted team|has no adopted team/);
  });

  test('a team.json that names another Paseo host fails the check', async () => {
    const paseo = new FakePaseo();
    await adopted(paseo);
    store.update(ID, t => { (t as any).orchestrator.serverId = 'srv_other'; });
    const out = await attachTeam(deps(paseo, { directory: project }), { sessionId: SES });
    expect(out.ok).toBe(false);
    expect(out.checks.find(c => !c.ok)?.name).toMatch(/Paseo host/);
  });

  test('the wrong workspace, a different running session and an agent error each fail', async () => {
    const paseo = new FakePaseo();
    await adopted(paseo);
    const agent = paseo.agents.get('ag_1')!;
    agent.workspaceId = 'ws_other';
    agent.runtimeSessionId = 'ses_other';
    agent.lastError = 'bridge: bind failed';
    const out = await attachTeam(deps(paseo, { directory: project }), { sessionId: SES });
    expect(out.ok).toBe(false);
    const failed = out.checks.filter(c => !c.ok).map(c => c.name);
    expect(failed).toEqual(expect.arrayContaining([expect.stringMatching(/workspace/), expect.stringMatching(/session's$/), expect.stringMatching(/healthy/)]));
  });

  test('an agent whose last turn failed on its model provider (x-api-key, no connection) is healthy: a reopen cannot change it, so it does not fail the attach (G7)', async () => {
    for (const text of ['[System Error] x-api-key header is required', "Can't reach api.anthropic.com (ENOTFOUND)", 'Model unavailable: anthropic/claude-sonnet-5-5']) {
      const paseo = new FakePaseo();
      await adopted(paseo);
      paseo.agents.get('ag_1')!.lastError = text;
      const out = await attachTeam(deps(paseo, { directory: project }), { sessionId: SES });
      expect(out.checks.filter(c => !c.ok)).toEqual([]);
      expect(out.checks.find(c => /healthy/.test(c.name))?.detail).toContain('its model provider refuses the turns');
    }
  });

  test('a reopened session that never settles fails; success never claims the bridge or the tools', async () => {
    const paseo = new FakePaseo();
    await adopted(paseo);
    paseo.reload = async id => { paseo.agents.get(id)!.status = 'running'; };
    const stuck = await attachTeam({ ...deps(paseo, { directory: project }), timing: { sleep: async () => {}, pollMs: 1, timeoutMs: 5 } }, { sessionId: SES });
    expect(stuck.ok).toBe(false);
    expect(stuck.checks[0]).toMatchObject({ ok: false, name: expect.stringMatching(/came back idle/) });

    const good = new FakePaseo();
    await adopted(good);
    const out = await attachTeam(deps(good, { directory: project }), { sessionId: SES });
    expect(out.ok).toBe(true);
    const bridge = out.checks.find(c => c.notChecked);
    expect(bridge?.name).toMatch(/bridge is bound.*tools/);
    const { describeAttach } = await import('../../server/adopt/command');
    expect(describeAttach(out)).toMatch(/NOT CHECKED/);
  });

  test('a changed folder shows up as a failed check', async () => {
    const paseo = new FakePaseo();
    await adopted(paseo);
    const out = await attachTeam(deps(paseo, { directory: root }), { sessionId: SES });
    expect(out.ok).toBe(false);
    expect(out.checks.find(c => !c.ok)?.name).toMatch(/folder/);
  });
});

describe('activate', () => {
  const fast = { sleep: async () => {}, pollMs: 1, timeoutMs: 20 };

  test('waits for idle, reloads, sends the saved request once', async () => {
    const paseo = new FakePaseo();
    mkdirSync(project, { recursive: true });
    await adoptTeam(deps(paseo, { directory: project }), { sessionId: SES, task: 'build it', env: { AGENT_TEAMS_HOME: root } });
    paseo.calls.length = 0;
    paseo.closed = false;
    paseo.agents.get('ag_1')!.status = 'running';
    let polls = 0;
    const get = paseo.get.bind(paseo);
    paseo.get = async id => { if (++polls > 3) paseo.agents.get('ag_1')!.status = 'idle'; return get(id); };
    expect(await activate({ store, paseo, teamId: ID, ...fast, timeoutMs: 100 })).toBe('activated');
    expect(paseo.calls.filter(c => c.startsWith('reload'))).toHaveLength(1);
    expect(paseo.calls.filter(c => c.startsWith('send ag_1'))).toHaveLength(1);
    expect(readRequest(store, ID)?.promptSentAt).toBeDefined();
    await activate({ store, paseo, teamId: ID, ...fast, timeoutMs: 100 });
    expect(paseo.calls.filter(c => c.startsWith('send ag_1'))).toHaveLength(1);
  });

  test('a closed orchestrator is reloaded straight away, not waited for', async () => {
    const paseo = new FakePaseo();
    mkdirSync(project, { recursive: true });
    await adoptTeam(deps(paseo, { directory: project }), { sessionId: SES, task: 'x', env: { AGENT_TEAMS_HOME: root } });
    paseo.agents.get('ag_1')!.status = 'closed';
    paseo.calls.length = 0;
    paseo.closed = false;
    expect(await activate({ store, paseo, teamId: ID, ...fast })).toBe('activated');
    expect(paseo.calls.filter(c => c.startsWith('reload'))).toHaveLength(1);
  });

  test('never reloads a session that stays busy', async () => {
    const paseo = new FakePaseo();
    mkdirSync(project, { recursive: true });
    await adoptTeam(deps(paseo, { directory: project }), { sessionId: SES, task: 'x', env: { AGENT_TEAMS_HOME: root } });
    paseo.agents.get('ag_1')!.status = 'running';
    paseo.calls.length = 0;
    paseo.closed = false;
    expect(await activate({ store, paseo, teamId: ID, ...fast })).toBe('not-idle');
    expect(paseo.calls).toEqual([]);
  });

  test('waitIdle gives up when the agent is gone', async () => {
    expect(await waitIdle(new FakePaseo(), 'nope', fast)).toBe(false);
  });
});

describe('unbind (team end)', () => {
  const fast = { sleep: async () => {}, pollMs: 1, timeoutMs: 20 };
  const adopted = async (paseo: FakePaseo) => {
    mkdirSync(project, { recursive: true });
    await adoptTeam(deps(paseo, { directory: project }), { sessionId: SES, env: { AGENT_TEAMS_HOME: root } });
    paseo.closed = false;
    paseo.calls.length = 0;
  };

  test('archives the idle orchestrator agent, once', async () => {
    const paseo = new FakePaseo();
    await adopted(paseo);
    expect(await unbind({ store, paseo, teamId: ID, ...fast })).toBe('unbound');
    expect(paseo.calls).toEqual(['archive ag_1']);
    expect(await unbind({ store, paseo, teamId: ID, ...fast })).toBe('already');
  });

  test('a busy session is not archived; an unknown team is reported', async () => {
    const paseo = new FakePaseo();
    await adopted(paseo);
    paseo.agents.get('ag_1')!.status = 'running';
    expect(await unbind({ store, paseo, teamId: ID, ...fast })).toBe('not-idle');
    expect(paseo.calls).toEqual([]);
    expect(await unbind({ store, paseo, teamId: 'nope', ...fast })).toBe('no-team');
  });
});

describe('migrate and symlinks', () => {
  const teamIn = (from: string, id: string) => { mkdirSync(join(from, id), { recursive: true }); writeFileSync(join(from, id, 'team.json'), '{}'); };

  test('a symlinked team folder, a symlink inside a team, and symlinked roots are refused, and the legacy data is untouched', () => {
    const from = join(root, 'old');
    const to = join(root, 'new');
    const outside = join(root, 'outside');
    teamIn(from, 'real');
    teamIn(outside, 'elsewhere');
    writeFileSync(join(outside, 'secret.txt'), 's');
    symlinkSync(join(outside, 'elsewhere'), join(from, 'linked'));
    teamIn(from, 'inner');
    symlinkSync(join(outside, 'secret.txt'), join(from, 'inner', 'secret.txt'));
    const results = migrateTeams({ from, to, ids: ['real', 'linked', 'inner'] });
    expect(results.map(r => [r.id, r.action])).toEqual([['real', 'copied'], ['linked', 'unsafe'], ['inner', 'unsafe']]);
    expect(results[1].reason).toMatch(/symlink/);
    expect(existsSync(join(to, 'linked'))).toBe(false);
    expect(existsSync(join(to, 'inner'))).toBe(false);
    expect(readdirSync(to).filter(n => n.startsWith('.migrating'))).toEqual([]);
    expect(existsSync(join(from, 'inner', 'team.json'))).toBe(true);
    expect(existsSync(join(outside, 'secret.txt'))).toBe(true);
    expect(migrateTeams({ from, to, ids: ['real'] })).toEqual([{ id: 'real', action: 'exists' }]);

    const linkedFrom = join(root, 'old-link');
    symlinkSync(from, linkedFrom);
    expect(migrateTeams({ from: linkedFrom, to: join(root, 'new2'), ids: ['real'] })[0]).toMatchObject({ action: 'unsafe' });
    const linkedTo = join(root, 'to-link');
    symlinkSync(outside, linkedTo);
    expect(migrateTeams({ from, to: linkedTo, ids: ['real'] })[0]).toMatchObject({ action: 'unsafe' });
    expect(existsSync(join(outside, 'real'))).toBe(false);
  });

  test('a target without a team.json is not overwritten', () => {
    const from = join(root, 'old');
    const to = join(root, 'new');
    teamIn(from, 'a');
    mkdirSync(join(to, 'a'), { recursive: true });
    expect(migrateTeams({ from, to })[0]).toMatchObject({ action: 'unsafe' });
  });
});

describe('migrate', () => {
  test('copies a legacy team, leaves the source, skips existing, reports missing, dry-run copies nothing', () => {
    const from = join(root, 'old');
    const to = join(root, 'new');
    mkdirSync(join(from, 'alpha'), { recursive: true });
    writeFileSync(join(from, 'alpha', 'team.json'), '{"id":"alpha"}');
    writeFileSync(join(from, 'alpha', 'TEAM.md'), 'x');
    expect(migrateTeams({ from, to, dryRun: true })).toEqual([{ id: 'alpha', action: 'would-copy' }]);
    expect(existsSync(to)).toBe(false);
    expect(migrateTeams({ from, to })).toEqual([{ id: 'alpha', action: 'copied' }]);
    expect(readFileSync(join(to, 'alpha', 'TEAM.md'), 'utf8')).toBe('x');
    expect(existsSync(join(from, 'alpha', 'team.json'))).toBe(true);
    expect(migrateTeams({ from, to })).toEqual([{ id: 'alpha', action: 'exists' }]);
    expect(migrateTeams({ from, to, ids: ['nope', '../x'] })).toEqual([{ id: 'nope', action: 'missing' }, { id: '../x', action: 'missing' }]);
  });
});

describe('what adopt prints', () => {
  test('run 1 names the team and the folder on lines of their own, and the move', async () => {
    const { describeAdopt } = await import('../../server/adopt/command');
    const text = describeAdopt({ status: 'move-needed', teamId: ID, directory: project });
    expect(text.split('\n').slice(0, 2)).toEqual([`team: ${ID}`, `folder: ${project}`]);
    expect(text).toMatch(/session\.move/);
    expect(text).toMatch(/end this turn/i);
  });
});
