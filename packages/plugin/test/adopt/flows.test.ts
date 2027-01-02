// Flow tests for "the session you talk to is the orchestrator" (research/decisions.md, package 3), CLI half: adopt, attach, unbind.
// The identity, spoofing, notices and approve_team groups (plugin half) are in test/adopt/identity.test.ts.
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { unbind } from '../../server/adopt/activate';
import { adoptTeam, type AdoptDeps } from '../../server/adopt/adopt';
import { attachTeam, type AttachDeps } from '../../server/adopt/attach';
import { describeAdopt, describeAttach, unbindAfterEnd } from '../../server/adopt/command';
import { teamIdForSession } from '../../server/adopt/ids';
import { ADOPT_PROVIDER, type AdoptPaseo, connectPaseo } from '../../server/adopt/paseo';
import { LABEL_NONCE, readRequest, teamOf } from '../../server/adopt/state';
import { projectDir } from '../../server/shared';
import { endTeamViaDaemon } from '../../server/team/endClient';
import { ensureTeamProviders } from '../../server/team/providers';
import { TeamStore } from '../../server/team/store';
import { FlowPaseo } from '../helpers/adoptFake';
import { fakePaseo } from '../helpers/fakes';

const SES = 'ses_d842d08eaffeaYOKodiI8OaFPf';
const ID = teamIdForSession(SES);

let root: string;
let env: NodeJS.ProcessEnv;
let store: TeamStore;
let project: string;
let scheduled: string[];

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'agent-teams-flow-')));
  env = { AGENT_TEAMS_HOME: join(root, 'home') };
  store = new TeamStore(join(env.AGENT_TEAMS_HOME!, 'teams'));
  project = projectDir(ID, env);
  scheduled = [];
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

/** The session as opencode reports it: in `directory`. */
const deps = (paseo: AdoptPaseo, directory: string, extra: Partial<AdoptDeps & AttachDeps> = {}) => ({
  readSession: async (id: string) => ({ id, directory }),
  connect: async () => paseo,
  store,
  scheduleActivation: (teamId: string) => { scheduled.push(teamId); },
  now: () => new Date('2026-12-15T00:00:00Z'),
  ...extra,
}) as AdoptDeps & AttachDeps;

const adopt = (paseo: AdoptPaseo, directory: string, input: Partial<Parameters<typeof adoptTeam>[1]> = {}) =>
  adoptTeam(deps(paseo, directory), { sessionId: SES, env, ...input });

/** Both runs of `team adopt`: the session is first elsewhere, then in the team's folder. */
async function adoptTwice(paseo: FlowPaseo, input: Partial<Parameters<typeof adoptTeam>[1]> = {}) {
  const first = await adopt(paseo, join(root, 'elsewhere'), input);
  const second = await adopt(paseo, project, input);
  return { first, second };
}

const fileMode = (path: string) => statSync(path).mode & 0o777;
const treeOf = (dir: string): string[] => (existsSync(dir) ? readdirSync(dir, { recursive: true }).map(String).sort() : []);

describe('clean install', () => {
  test('adopt on a daemon with no team providers: they are put in the config before the import, and the user\'s own providers stay', async () => {
    const daemon = fakePaseo();
    daemon.config.providers = { mine: { extends: 'claude', label: 'Mine' } };
    const paseo = new FlowPaseo();
    paseo.onEnsureProvider = async () => { await ensureTeamProviders(daemon.api); expect(paseo.calls).not.toContain('import'); };
    await adoptTwice(paseo);
    expect(paseo.calls.indexOf('ensureProvider')).toBeLessThan(paseo.calls.indexOf('import'));
    expect(Object.keys(daemon.config.providers)).toEqual(expect.arrayContaining(['mine', 'opencode-team', 'claude-team', 'codex-team']));
    expect(daemon.config.providers.mine).toEqual({ extends: 'claude', label: 'Mine' });
    expect(paseo.agents.get('ag_1')).toMatchObject({ provider: ADOPT_PROVIDER, cwd: project });
  });

  test('when the provider cannot be set up nothing is written: no folder, no request, no team, no import', async () => {
    const paseo = new FlowPaseo();
    paseo.onEnsureProvider = async () => { throw new Error('opencode-team is not available (is opencode installed?)'); };
    await expect(adopt(paseo, join(root, 'elsewhere'))).rejects.toThrow(/not available/);
    await expect(adopt(paseo, project)).rejects.toThrow(/not available/);
    expect(paseo.mutations).toEqual([]);
    expect(existsSync(project)).toBe(false);
    expect(treeOf(join(env.AGENT_TEAMS_HOME!))).toEqual([]);
    expect(paseo.closed).toBe(true);
  });

  test('the default folder is ~/.agent-teams/projects/<uuid>, never the cwd, $HOME or a temp folder', async () => {
    const paseo = new FlowPaseo();
    const out = await adopt(paseo, join(root, 'elsewhere'), { cwd: root });
    expect(out).toMatchObject({ status: 'move-needed', teamId: ID, directory: project });
    expect(ID).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(project).toBe(join(env.AGENT_TEAMS_HOME!, 'projects', ID));
    expect(project).not.toBe(root);
    expect(project).not.toBe(homedir());
    expect(statSync(project).isDirectory()).toBe(true);
  });

  test('--dir is refused for $HOME, the cwd, a temp folder and /, and nothing is touched; --allow-dir lifts it', async () => {
    const cwd = join(root, 'work');
    mkdirSync(cwd);
    for (const dir of [homedir(), cwd, tmpdir(), join(tmpdir(), 'x'), '/']) {
      const paseo = new FlowPaseo();
      await expect(adopt(paseo, join(root, 'elsewhere'), { dir, cwd })).rejects.toThrow(/a team needs a folder of its own/);
      expect(paseo.calls).toEqual([]);
    }
    expect(treeOf(join(env.AGENT_TEAMS_HOME!))).toEqual([]);
    const allowed = new FlowPaseo();
    expect(await adopt(allowed, join(root, 'elsewhere'), { dir: cwd, cwd, allowDir: true })).toMatchObject({ status: 'move-needed', directory: cwd });
  });

  test('run 1 prepares and imports nothing (the request is private); run 2 imports with --cwd = the folder and records the orchestrator', async () => {
    const paseo = new FlowPaseo();
    const first = await adopt(paseo, join(root, 'elsewhere'), { template: 'feature-team', task: 'build it' });
    expect(first.status).toBe('move-needed');
    expect(paseo.mutations).toEqual([]);
    expect(teamOf(store, ID)).toBeUndefined();
    expect(fileMode(join(store.folder(ID), 'request.json'))).toBe(0o600);
    expect(describeAdopt(first)).toContain('session.move');
    expect(describeAdopt(first)).toContain(`folder: ${project}`);

    const second = await adopt(paseo, project);
    expect(second).toMatchObject({ status: 'adopted', agentId: 'ag_1', activation: 'scheduled' });
    expect(paseo.agents.get('ag_1')!.cwd).toBe(project);
    expect(teamOf(store, ID)?.orchestrator).toMatchObject({ sessionId: SES, agentId: 'ag_1', serverId: 'srv_1' });
    expect(readRequest(store, ID)).toMatchObject({ template: 'feature-team', task: 'build it' });
    expect(readRequest(store, ID)?.nonce).toBeUndefined();
    expect(describeAdopt(second)).toContain('Not checked');
  });

  test('a failed adopt leaves nothing that blocks a retry: one agent, one team, the single-use nonce consumed', async () => {
    const paseo = new FlowPaseo();
    await adopt(paseo, join(root, 'elsewhere'));
    paseo.importError = 'connection reset';
    await expect(adopt(paseo, project)).rejects.toThrow(/connection reset/);
    expect(teamOf(store, ID)).toBeUndefined();
    expect(paseo.agents.size).toBe(0);
    expect(typeof readRequest(store, ID)?.nonce).toBe('string');

    paseo.importError = undefined;
    paseo.calls.length = 0;
    expect(await adopt(paseo, project)).toMatchObject({ status: 'adopted', agentId: 'ag_1' });
    expect(paseo.agents.size).toBe(1);
    expect(store.list().filter(t => t.id === ID)).toHaveLength(1);
    expect(paseo.calls.filter(c => c === 'import')).toHaveLength(1);
    expect(paseo.calls.filter(c => c.startsWith('setWorkspaceMetadata'))).toHaveLength(1);
    expect(readRequest(store, ID)?.nonce).toBeUndefined();
  });

  test('adopting again after it worked is a no-op: no second import, no second activation once the prompt went out', async () => {
    const paseo = new FlowPaseo();
    await adoptTwice(paseo, { task: 'go' });
    expect(scheduled).toEqual([ID]);
    store.update(ID, () => {});
    const request = readRequest(store, ID)!;
    writeFileSync(join(store.folder(ID), 'request.json'), JSON.stringify({ ...request, promptSentAt: '2026-12-15T00:00:01Z' }));
    paseo.calls.length = 0;
    expect(await adopt(paseo, project)).toMatchObject({ status: 'already-adopted', agentId: 'ag_1', activation: 'none' });
    expect(paseo.mutations).toEqual([]);
    expect(scheduled).toEqual([ID]);
  });
});

describe('restart and attach', () => {
  async function adopted() {
    const paseo = new FlowPaseo();
    await adoptTwice(paseo);
    paseo.calls.length = 0;
    return paseo;
  }

  test('after a Paseo restart (a new daemon connection, same agent): attach reopens it, verifies, and says the bridge and tools are NOT CHECKED', async () => {
    const before = await adopted();
    const restarted = new FlowPaseo('srv_1', before.agents.values());
    const out = await attachTeam(deps(restarted, project), { sessionId: SES });
    expect(out).toMatchObject({ action: 'reloaded', ok: true, agentId: 'ag_1' });
    expect(restarted.calls).toContain('reload ag_1');
    expect(restarted.calls).not.toContain('import');
    const text = describeAttach(out);
    expect(text).toMatch(/n\/a {2}the Paseo bridge is bound and the session has its orchestrator tools: NOT CHECKED/);
    expect(text).not.toMatch(/ok {2}the Paseo bridge/);
    expect(text).toContain('could not confirm it');
  });

  test('"already imported" alone is not success: an active agent that is not the recorded one is refused and nothing is changed', async () => {
    const paseo = await adopted();
    paseo.agents.get('ag_1')!.id = 'ag_1';
    const other = { ...paseo.agents.get('ag_1')!, id: 'ag_9' };
    paseo.agents.clear();
    paseo.agents.set('ag_9', other);
    await expect(attachTeam(deps(paseo, project), { sessionId: SES })).rejects.toThrow(/team.json names ag_1/);
    expect(paseo.mutations).toEqual([]);
  });

  test('the whole life: adopt, team end unbinds, attach restores the same agent and the same adoption time', async () => {
    const paseo = await adopted();
    const adoptedAt = teamOf(store, ID)!.orchestrator!.adoptedAt;
    expect(await unbind({ store, paseo, teamId: ID, sleep: async () => {}, pollMs: 1, timeoutMs: 20 })).toBe('unbound');
    expect(paseo.agents.get('ag_1')!.archived).toBe(true);
    paseo.calls.length = 0;

    const out = await attachTeam(deps(paseo, project), { sessionId: SES });
    expect(out).toMatchObject({ action: 'restored', agentId: 'ag_1', ok: true });
    expect(paseo.calls.filter(c => c === 'import')).toHaveLength(1);
    expect(paseo.agents.get('ag_1')).toMatchObject({ archived: false, provider: ADOPT_PROVIDER });
    expect(teamOf(store, ID)!.orchestrator).toMatchObject({ agentId: 'ag_1', adoptedAt });
    expect(paseo.agents.get('ag_1')!.metadata).toHaveProperty('team');
  });

  test('a busy session is not reloaded from here: a helper is scheduled and the output says to attach again', async () => {
    const paseo = await adopted();
    paseo.agents.get('ag_1')!.status = 'running';
    const helpers: string[] = [];
    const out = await attachTeam(deps(paseo, project, { scheduleActivation: ((id: string, options?: { sendRequest: boolean }) => { helpers.push(`${id}:${options?.sendRequest}`); }) as never }), { sessionId: SES });
    expect(out.action).toBe('reload-scheduled');
    expect(helpers).toEqual([`${ID}:false`]);
    expect(paseo.calls.some(c => c.startsWith('reload'))).toBe(false);
    expect(describeAttach(out)).toContain('Run attach again');
  });

  test('a team from before adoption (no orchestrator record) is not attachable: it says to adopt, and the file is untouched', async () => {
    store.save({ id: 'old-team', name: 'old team', workspaceId: 'w', directory: '/x', serverId: 'srv_1', members: [{ label: 'orchestrator', serverId: 'srv_1', agentId: 'ag_old', provider: 'opencode', addedAt: 'x' }], createdAt: 'x' } as never);
    const before = readFileSync(join(store.folder('old-team'), 'team.json'), 'utf8');
    const paseo = new FlowPaseo();
    await expect(attachTeam(deps(paseo, project), { teamId: 'old-team' })).rejects.toThrow(/no adopted team old-team/);
    await expect(attachTeam(deps(paseo, project), { sessionId: SES })).rejects.toThrow(/no adopted team|has no adopted team/);
    expect(paseo.calls).toEqual([]);
    expect(readFileSync(join(store.folder('old-team'), 'team.json'), 'utf8')).toBe(before);
  });

  test('attach from another session is refused: the team belongs to the one that adopted it', async () => {
    const paseo = await adopted();
    await expect(attachTeam(deps(paseo, project), { teamId: ID, sessionId: 'ses_other000000000000000000' })).rejects.toThrow(/belongs to session/);
  });

  test('a new daemon (another server id) fails the host checks and does not rewrite team.json', async () => {
    const before = await adopted();
    const record = readFileSync(join(store.folder(ID), 'team.json'), 'utf8');
    const other = new FlowPaseo('srv_new', before.agents.values());
    const out = await attachTeam(deps(other, project), { sessionId: SES });
    expect(out.ok).toBe(false);
    expect(out.checks.filter(c => !c.ok).map(c => c.name)).toEqual(expect.arrayContaining([expect.stringMatching(/Paseo host/)]));
    expect(readFileSync(join(store.folder(ID), 'team.json'), 'utf8')).toBe(record);
  });
});

describe('the adoption boundary (where the user\'s earlier conversation ends)', () => {
  test('adopt records the newest timeline sequence number at the import, and a repeat leaves it', async () => {
    const paseo = new FlowPaseo();
    paseo.seq = 7;
    await adoptTwice(paseo);
    expect(teamOf(store, ID)!.orchestrator?.boundarySeq).toBe(7);
    paseo.seq = 12;
    await adopt(paseo, project);
    expect(teamOf(store, ID)!.orchestrator?.boundarySeq).toBe(7);
  });

  test('a restore after team end keeps the old boundary: the history since then is not turned into the past', async () => {
    const paseo = new FlowPaseo();
    paseo.seq = 7;
    await adoptTwice(paseo);
    await unbind({ store, paseo, teamId: ID, sleep: async () => {}, pollMs: 1, timeoutMs: 20 });
    paseo.seq = 30;
    await attachTeam(deps(paseo, project), { sessionId: SES });
    expect(teamOf(store, ID)!.orchestrator?.boundarySeq).toBe(7);
  });

  test('a record from before boundarySeq gets one from attach (the end of the timeline today)', async () => {
    const paseo = new FlowPaseo();
    await adoptTwice(paseo);
    store.update(ID, team => { delete team.orchestrator!.boundarySeq; });
    paseo.seq = 9;
    await attachTeam(deps(paseo, project), { sessionId: SES });
    expect(teamOf(store, ID)!.orchestrator?.boundarySeq).toBe(9);
  });
});

describe('bridge failure', () => {
  test('a session bound to another bridge is never stolen: the refusal names it, its own single-use nonce is not printed, nothing is archived, reloaded or recorded, and a retry after it is released works', async () => {
    const paseo = new FlowPaseo();
    await adopt(paseo, join(root, 'elsewhere'));
    paseo.importError = 'OpenCode session ses_x is already bound to another Paseo bridge (token tok_secret_123)';
    const error = await adopt(paseo, project).catch(e => e as Error);
    expect((error as Error).message).toMatch(/another Paseo bridge or agent/);
    expect(paseo.calls.filter(c => /^(archive|reload|send|setMetadata|setWorkspaceMetadata)/.test(c))).toEqual([]);
    expect(teamOf(store, ID)).toBeUndefined();
    const nonce = readRequest(store, ID)!.nonce!;
    expect((error as Error).message).not.toContain(nonce);

    paseo.importError = undefined;
    expect(await adopt(paseo, project)).toMatchObject({ status: 'adopted' });
  });

  test('a token inside the daemon\'s refusal is not printed', async () => {
    const paseo = new FlowPaseo();
    await adopt(paseo, join(root, 'elsewhere'));
    paseo.importError = 'OpenCode session ses_x is already bound to another Paseo bridge (token tok_secret_123)';
    const error = await adopt(paseo, project).catch(e => e as Error);
    expect((error as Error).message).toMatch(/another Paseo bridge or agent/);
    expect((error as Error).message).not.toContain('tok_secret_123');
  });

  test('another Paseo agent already on the session is never taken over or archived', async () => {
    const paseo = new FlowPaseo('srv_1', [{ id: 'ag_x', provider: 'opencode', cwd: project, workspaceId: 'w', status: 'running', archived: false, sessionId: SES, labels: {}, metadata: {} }]);
    mkdirSync(project, { recursive: true });
    await expect(adopt(paseo, project)).rejects.toThrow(/left as it is/);
    await expect(attachTeam(deps(paseo, project), { sessionId: SES })).rejects.toThrow();
    expect(paseo.mutations).toEqual([]);
    expect(paseo.agents.get('ag_x')!.archived).toBe(false);
  });

  test('with the daemon unreachable, adopt and attach fail with the connection error and change nothing', async () => {
    const unreachable = deps(new FlowPaseo(), project, { connect: async () => { throw new Error('connect ECONNREFUSED 127.0.0.1:6767'); } });
    await expect(adoptTeam(unreachable, { sessionId: SES, env })).rejects.toThrow(/ECONNREFUSED/);
    expect(treeOf(env.AGENT_TEAMS_HOME!)).toEqual([]);

    const paseo = new FlowPaseo();
    await adoptTwice(paseo);
    const files = treeOf(env.AGENT_TEAMS_HOME!);
    const team = readFileSync(join(store.folder(ID), 'team.json'), 'utf8');
    await expect(attachTeam({ ...unreachable, store }, { sessionId: SES })).rejects.toThrow(/ECONNREFUSED/);
    expect(treeOf(env.AGENT_TEAMS_HOME!)).toEqual(files);
    expect(readFileSync(join(store.folder(ID), 'team.json'), 'utf8')).toBe(team);
  });

  test('team end with the daemon failing mid-unbind: it throws for the CLI to report, and the team record is untouched', async () => {
    const paseo = new FlowPaseo();
    await adoptTwice(paseo);
    const team = readFileSync(join(store.folder(ID), 'team.json'), 'utf8');
    paseo.archive = async () => { throw new Error('socket closed'); };
    await expect(unbind({ store, paseo, teamId: ID, sleep: async () => {}, pollMs: 1, timeoutMs: 20 })).rejects.toThrow(/socket closed/);
    expect(readFileSync(join(store.folder(ID), 'team.json'), 'utf8')).toBe(team);
    expect(paseo.agents.get('ag_1')!.archived).toBe(false);
  });

  test('adopt, attach and team end with the daemon down fail within seconds naming the URL, and change nothing', async () => {
    const server = createServer();
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const url = `ws://127.0.0.1:${(server.address() as { port: number }).port}/ws`;
    await new Promise(resolve => server.close(resolve));
    const saved = process.env.AGENT_TEAMS_CONNECT_TIMEOUT_MS;
    process.env.AGENT_TEAMS_CONNECT_TIMEOUT_MS = '1500';
    try {
      const down = { connect: () => connectPaseo(url) };
      const started = Date.now();
      await expect(adoptTeam(deps(new FlowPaseo(), project, down), { sessionId: SES, env })).rejects.toThrow(new RegExp(`cannot reach Paseo at ${url.replace(/[.*+?^${}()|[\\]\\\\]/g, '\\\\$&')}: is the daemon running`));
      expect(treeOf(env.AGENT_TEAMS_HOME!)).toEqual([]);
      await adoptTwice(new FlowPaseo());
      const files = treeOf(env.AGENT_TEAMS_HOME!);
      await expect(attachTeam({ ...deps(new FlowPaseo(), project, down), store }, { sessionId: SES })).rejects.toThrow(/cannot reach Paseo/);
      await expect(endTeamViaDaemon('p', url)).rejects.toThrow(/cannot reach Paseo/);
      expect(Date.now() - started).toBeLessThan(8000);
      expect(treeOf(env.AGENT_TEAMS_HOME!)).toEqual(files);
    } finally {
      if (saved === undefined) delete process.env.AGENT_TEAMS_CONNECT_TIMEOUT_MS; else process.env.AGENT_TEAMS_CONNECT_TIMEOUT_MS = saved;
    }
  }, 20000);

  test('from the orchestrator\'s own turn the unbind is deferred to a helper, never done inside the turn', async () => {
    const paseo = new FlowPaseo();
    await adoptTwice(paseo);
    const message = await unbindAfterEnd(ID, { env: { ...env, OPENCODE_SESSION_ID: SES }, cwd: root, url: 'ws://127.0.0.1:1/ws' });
    expect(message).toBeUndefined();
    expect(paseo.calls.some(c => c.startsWith('archive'))).toBe(false);
  });
});

describe('two clients (CLI)', () => {
  test('two terminals running adopt at once, both inside the import: one agent, one team, one imported session; the loser is refused', async () => {
    const paseo = new FlowPaseo();
    await adopt(paseo, join(root, 'elsewhere'));
    const gate = paseo.holdImports(2);
    const runs = [adopt(paseo, project), adopt(paseo, project)];
    await gate.reached;
    expect(paseo.calls.filter(c => c === 'import')).toHaveLength(2);
    gate.release();
    const results = await Promise.allSettled(runs);
    expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
    const lost = results.find(r => r.status === 'rejected') as PromiseRejectedResult;
    expect(String(lost.reason.message)).toMatch(/already/);
    expect(paseo.agents.size).toBe(1);
    expect(store.list().filter(t => t.id === ID)).toHaveLength(1);
    expect(teamOf(store, ID)?.orchestrator?.agentId).toBe('ag_1');
    expect(paseo.agents.get('ag_1')!.labels[LABEL_NONCE]).toBeDefined();
  });

  test('adopt and attach at the same time do not make a second agent either', async () => {
    const paseo = new FlowPaseo();
    await adoptTwice(paseo);
    await Promise.allSettled([adopt(paseo, project), attachTeam(deps(paseo, project), { sessionId: SES })]);
    expect(paseo.agents.size).toBe(1);
    expect(teamOf(store, ID)?.orchestrator?.agentId).toBe('ag_1');
  });
});
