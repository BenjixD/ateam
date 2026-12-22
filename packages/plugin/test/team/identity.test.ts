import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentToolContext, AgentToolDefinition, PluginSessionOpenRequest } from '@getpaseo/plugin/server';
import { defineAgentTool } from '@getpaseo/plugin/server';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { z } from 'zod';
import type { OrchestratorIdentity, Team } from '../../server/model';
import { orchestratorMember, orchestratorOf } from '../../server/model';
import { Identity } from '../../server/team/identity';
import { launchMemberTool } from '../../server/team/launch';
import { TeamPlugin } from '../../server/team/plugin';
import { endTeamTool, resumeMemberTool, retireMemberTool } from '../../server/team/retireTools';
import { resetMemberTool } from '../../server/team/reset';
import type { Retirer } from '../../server/team/retire';
import { TeamStore } from '../../server/team/store';
import { agentCardTool, taskTools } from '../../server/team/taskTools';
import { approveTeamTool } from '../../server/team/tools';
import { WindowManager } from '../../server/team/windows';
import { TaskService, TaskStore } from '../../server/tasks';
import { NoticeBox } from '../../server/tasks/NoticeBox';
import { fakePaseo, hookAgent, type FakePaseo } from '../helpers/fakes';

let root: string;
let store: TeamStore;
let paseo: FakePaseo;
let identity: Identity;

const ORCH: OrchestratorIdentity = { sessionId: 'ses_user', agentId: 'agent-user', serverId: 'srv_1', adoptedAt: '2026-12-14T10:00:00Z', boundarySeq: 3 };

const adopted = (extra: Partial<Team> = {}): Team => ({
  id: 'uuid-1', name: 'Big change', workspaceId: 'wks_1', directory: '/repo', serverId: 'srv_1', createdAt: 'now', orchestrator: ORCH,
  members: [{ label: 'coder', serverId: 'srv_1', agentId: 'agent-coder', provider: 'claude', addedAt: 'now' }],
  ...extra,
});

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'agent-teams-identity-'));
  store = new TeamStore(join(root, 'teams'));
  paseo = fakePaseo('srv_1');
  paseo.addAgent('agent-user', { sessionId: 'ses_user' });
  identity = new Identity({ store });
  store.save(adopted());
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const meta = (label: string, project = 'uuid-1') => ({ team: { id: project, label } });
const agentOf = (id: string, label: string, project?: string) => hookAgent({ id, metadata: meta(label, project) });

describe('the resolver', () => {
  test('the adopted orchestrator is found by its Paseo agent, with no metadata at all', async () => {
    const found = await identity.resolve(paseo.api, hookAgent({ id: 'agent-user', metadata: {} }));
    expect(found).toMatchObject({ kind: 'orchestrator', label: 'orchestrator', team: { id: 'uuid-1' } });
  });

  test('a label is not enough: another agent claiming orchestrator, by name or by id, is nobody', async () => {
    expect(await identity.resolve(paseo.api, agentOf('evil', 'orchestrator'))).toBeUndefined();
    expect(await identity.resolve(paseo.api, agentOf('evil', 'orchestrator', 'Big change'))).toBeUndefined();
    expect(await identity.resolve(paseo.api, agentOf('evil', 'coder'))).toBeUndefined();
  });

  test('a member is found by label and agent together', async () => {
    expect(await identity.resolve(paseo.api, agentOf('agent-coder', 'coder'))).toMatchObject({ kind: 'member', label: 'coder' });
    expect(await identity.resolve(paseo.api, agentOf('agent-coder', 'reviewer'))).toBeUndefined();
  });

  test('a member started when metadata carried the team\'s name is still found by its agent and label, on the team that lists it', async () => {
    store.save(adopted());
    expect(await identity.resolve(paseo.api, agentOf('agent-coder', 'coder', 'Big change'))).toMatchObject({ kind: 'member', label: 'coder', team: { id: 'uuid-1' } });
    expect(await identity.resolve(paseo.api, agentOf('agent-coder', 'reviewer', 'Big change'))).toBeUndefined();
    expect(await identity.resolve(paseo.api, agentOf('stranger', 'coder', 'Big change'))).toBeUndefined();
    store.update('uuid-1', team => { team.endedAt = 'now'; });
    expect(await identity.resolve(paseo.api, agentOf('agent-coder', 'coder', 'Big change'))).toBeUndefined();
  });

  describe('a member whose metadata carries the team name', () => {
    const other = (id: string, name: string, serverId = 'srv_1'): Team => adopted({
      id, name, orchestrator: { ...ORCH, sessionId: `ses_${id}`, agentId: `agent-${id}` },
      members: [{ label: 'coder', serverId, agentId: 'agent-coder', provider: 'claude', addedAt: 'now' }],
    });

    test('is found only on the team of exactly that name, not on another team that lists the same agent and label', async () => {
      store.save(other('uuid-0', 'Aaa older team'));
      expect(await identity.resolve(paseo.api, agentOf('agent-coder', 'coder', 'Big change'))).toMatchObject({ team: { id: 'uuid-1' } });
      expect(await identity.resolve(paseo.api, agentOf('agent-coder', 'coder', 'Aaa older team'))).toMatchObject({ team: { id: 'uuid-0' } });
    });

    test('a project that names no team gives nothing, even though the agent and label are on some team', async () => {
      expect(await identity.resolve(paseo.api, agentOf('agent-coder', 'coder', 'Another name'))).toBeUndefined();
    });

    test('two teams of that name that both list the agent and label are ambiguous: nobody', async () => {
      store.save(other('uuid-2', 'Big change'));
      expect(await identity.resolve(paseo.api, agentOf('agent-coder', 'coder', 'Big change'))).toBeUndefined();
      store.update('uuid-2', team => { team.endedAt = 'now'; });
      expect(await identity.resolve(paseo.api, agentOf('agent-coder', 'coder', 'Big change'))).toMatchObject({ team: { id: 'uuid-1' } });
    });

    test('a roster entry on another server does not match, and one on this server beside it still does', async () => {
      store.save(other('uuid-3', 'Remote team', 'srv_other'));
      expect(await identity.resolve(paseo.api, agentOf('agent-coder', 'coder', 'Remote team'))).toBeUndefined();
      store.save(other('uuid-4', 'Big change', 'srv_other'));
      expect(await identity.resolve(paseo.api, agentOf('agent-coder', 'coder', 'Big change'))).toMatchObject({ team: { id: 'uuid-1' } });
    });
  });

  test('a roster entry labelled orchestrator on an adopted team is nobody', async () => {
    store.update('uuid-1', team => { team.members.push({ label: 'orchestrator', serverId: 'srv_1', agentId: 'evil', provider: 'opencode', addedAt: 'now' }); });
    expect(await identity.resolve(paseo.api, agentOf('evil', 'orchestrator'))).toBeUndefined();
    expect(orchestratorOf(store.get('uuid-1')!)).toEqual({ agentId: 'agent-user', serverId: 'srv_1' });
  });

  test('the server must be this daemon\'s', async () => {
    store.update('uuid-1', team => { team.orchestrator!.serverId = 'srv_other'; });
    expect(await identity.resolve(paseo.api, hookAgent({ id: 'agent-user' }))).toBeUndefined();
    expect(identity.lookup(hookAgent({ id: 'agent-user' }))).toMatchObject({ kind: 'orchestrator' });
  });

  test('with verifySession the agent must run the recorded provider session; an unreadable session fails closed', async () => {
    const ask = () => new Identity({ store }).resolve(paseo.api, hookAgent({ id: 'agent-user' }), { verifySession: true });
    expect(await ask()).toMatchObject({ kind: 'orchestrator' });
    store.update('uuid-1', team => { team.orchestrator!.sessionId = 'ses_other'; });
    expect(await ask()).toBeUndefined();
    store.update('uuid-1', team => { team.orchestrator!.sessionId = 'ses_user'; });
    paseo.agents.get('agent-user')!.sessionId = null;
    expect(await ask()).toBeUndefined();
    const unknown = new Identity({ store });
    store.update('uuid-1', team => { team.orchestrator!.agentId = 'ghost'; });
    expect(await unknown.resolve(paseo.api, hookAgent({ id: 'ghost' }), { verifySession: true })).toBeUndefined();
  });

  test('a passed session check stands for a short while only: after it the agent is read again', async () => {
    let clock = 1_000;
    const timed = new Identity({ store, now: () => clock, verifyTtlMs: 10_000 });
    const ask = () => timed.resolve(paseo.api, hookAgent({ id: 'agent-user' }), { verifySession: true });
    expect(await ask()).toMatchObject({ kind: 'orchestrator' });
    paseo.agents.get('agent-user')!.sessionId = 'ses_restarted_elsewhere';
    clock += 9_000;
    expect(await ask()).toMatchObject({ kind: 'orchestrator' });
    clock += 2_000;
    expect(await ask()).toBeUndefined();
  });

  test('a team from before sessions were adopted: the roster member labelled orchestrator, matched by agent', async () => {
    store.save({ ...adopted({ id: 'old', name: 'Old' }), orchestrator: undefined, members: [{ label: 'orchestrator', serverId: 'srv_1', agentId: 'o1', provider: 'opencode', addedAt: 'now' }] });
    expect(await identity.resolve(paseo.api, agentOf('o1', 'orchestrator', 'Old'))).toMatchObject({ kind: 'orchestrator' });
    expect(await identity.resolve(paseo.api, agentOf('o2', 'orchestrator', 'Old'))).toBeUndefined();
  });

  test('an adopted team that has ended has no orchestrator: the session is plain again', async () => {
    store.update('uuid-1', team => { team.endedAt = '2026-12-15T10:00:00Z'; });
    expect(await identity.resolve(paseo.api, hookAgent({ id: 'agent-user' }))).toBeUndefined();
    store.update('uuid-1', team => { delete team.endedAt; });
    expect(await identity.resolve(paseo.api, hookAgent({ id: 'agent-user' }))).toBeDefined();
  });

  test('an agent on another host is checked against that host\'s server id', async () => {
    store.update('uuid-1', team => { team.members.push({ label: 'remote', serverId: 'srv_far', agentId: 'agent-far', provider: 'claude', addedAt: 'now' }); });
    const far = agentOf('agent-far', 'remote');
    expect(await identity.resolve(paseo.api, far)).toBeUndefined();
    expect(await identity.resolve(paseo.api, far, { server: 'srv_far' })).toMatchObject({ kind: 'member', label: 'remote' });
  });

  test('orchestratorMember makes a roster entry from the identity when the roster has none', () => {
    expect(orchestratorMember(store.get('uuid-1')!)).toMatchObject({ label: 'orchestrator', agentId: 'agent-user', serverId: 'srv_1' });
  });
});

describe('a forged orchestrator label gets no privileged tool', () => {
  const evil = () => hookAgent({ id: 'evil', metadata: meta('orchestrator') });
  const context = (agent = evil()): AgentToolContext => ({ agent, paseo: paseo.api, signal: new AbortController().signal });
  const deny = (result: { isError?: boolean; text?: string }) => expect(result).toMatchObject({ isError: true });

  test('approve_team, launch_member, retire_member, resume_member, end_team', async () => {
    const templates = async () => root;
    deny(await approveTeamTool(store, templates, undefined, identity).execute({ template: 'solo-review' }, context()));
    deny(await launchMemberTool({ store, tasks: {} as never, remote: {} as never, identity }).execute({ member: 'coder' } as never, context()));
    const retirer = {} as Retirer;
    deny(await retireMemberTool(store, retirer, identity).execute({ member: 'coder' }, context()));
    deny(await resumeMemberTool(store, retirer, identity).execute({ member: 'coder' }, context()));
    deny(await resetMemberTool(store, {} as never, identity).execute({ member: 'coder' }, context()));
    deny(await endTeamTool(store, retirer, undefined, identity).execute({} as never, context()));
  });

  test('the real orchestrator passes the check (and is refused only for what it asks)', async () => {
    const result = await approveTeamTool(store, async () => root, undefined, identity).execute({ template: 'nope' }, context(hookAgent({ id: 'agent-user', metadata: {} })));
    expect(result.text).not.toContain('Only the orchestrator');
  });

  describe('the task tools', () => {
    let service: TaskService;
    let tools: Map<string, AgentToolDefinition>;
    const run = async (agent: ReturnType<typeof evil>, tool: string, input: object = {}) => tools.get(tool)!.execute(tools.get(tool)!.input.parse(input), context(agent));
    beforeEach(() => {
      service = new TaskService({ store: new TaskStore(id => store.folder(id)), teams: store, identity, pollMs: 5 });
      tools = new Map([...taskTools(service), agentCardTool(service)].map(t => [t.name, t]));
    });

    test('task_send, task_list, task_get and agent_card refuse it', async () => {
      for (const tool of ['task_send', 'task_list', 'task_wait', 'task_cancel', 'agent_card']) {
        const result = await run(evil(), tool, tool === 'task_send' ? { to: 'coder', message: 'x' } : tool === 'task_cancel' ? { taskId: 'T-1' } : {});
        expect(result).toMatchObject({ isError: true, text: expect.stringContaining('not') });
      }
      expect(paseo.sends).toEqual([]);
    });

    test('the real orchestrator can send, and the member can reply to it', async () => {
      const orchestrator = hookAgent({ id: 'agent-user', metadata: {} });
      const sent = await run(orchestrator, 'task_send', { to: 'coder', message: 'go' });
      expect(JSON.parse(sent.text!)).toEqual([expect.objectContaining({ taskId: 'T-1', to: 'coder' })]);
    });
  });
});

describe('agent.open.before', () => {
  let plugin: TeamPlugin;
  beforeEach(() => {
    plugin = new TeamPlugin({
      store, identity,
      windows: new WindowManager({ run: async () => '', poll: { attempts: 1, intervalMs: 0 }, sleep: async () => {} }),
      templatesDir: async () => join(root, 'templates'),
      memberTools: () => [defineAgentTool({ name: 'task_send', description: 'x', input: z.object({}), execute: () => ({ text: '' }) })],
      orchestratorTools: () => [defineAgentTool({ name: 'approve_team', description: 'x', input: z.object({}), execute: () => ({ text: '' }) })],
      now: () => new Date('2026-12-14T10:00:00Z'),
    });
  });
  const open = (overrides: Partial<PluginSessionOpenRequest>): PluginSessionOpenRequest => ({
    agentId: 'agent-user', workspaceId: 'wks_1', provider: 'opencode', cwd: '/repo', reason: 'import', purpose: 'interactive', title: null,
    background: false, labels: {}, metadata: {}, appendSystemPrompt: [], tools: [], env: {}, mcpServers: {}, ...overrides,
  });

  test('an imported session (no metadata) gets the orchestrator\'s tools once the team records it', async () => {
    const out = await plugin.onOpenBefore(open({}), paseo.api);
    expect(out.tools.map(t => t.name)).toEqual(['task_send', 'approve_team']);
    expect(out.appendSystemPrompt!.at(-1)).toContain('the orchestrator of the team "Big change"');
    expect(out.appendSystemPrompt!.at(-1)).toContain('task_wait with timeoutSeconds 0');
  });

  test('another agent with orchestrator metadata gets neither the tools nor the text', async () => {
    const forged = open({ agentId: 'evil', reason: 'create', metadata: meta('orchestrator') });
    expect(await plugin.onOpenBefore(forged, paseo.api)).toBe(forged);
    const resumed = open({ agentId: 'evil', reason: 'resume', metadata: meta('orchestrator', 'Big change') });
    expect(await plugin.onOpenBefore(resumed, paseo.api)).toBe(resumed);
  });

  test('a session that is not recorded as the orchestrator gets nothing, whatever its labels say', async () => {
    const other = open({ agentId: 'agent-stranger', labels: { orchestrator: 'true' } });
    expect(await plugin.onOpenBefore(other, paseo.api)).toBe(other);
  });

  test('creating an agent that claims orchestrator on an adopted team is refused; recording it too', async () => {
    paseo.workspaces.set('wks_1', { id: 'wks_1', name: 'Big change', directory: '/repo', metadata: { team: { id: 'uuid-1' } } });
    await expect(plugin.onCreateBefore({ config: { provider: 'claude' }, workspaceId: 'wks_1', metadata: meta('orchestrator') } as never, paseo.api)).rejects.toThrow('user\'s own session');
    paseo.addAgent('evil');
    await plugin.onCreateAfter(hookAgent({ id: 'evil', provider: 'claude', metadata: meta('orchestrator') }), paseo.api);
    expect(store.get('uuid-1')!.members.map(m => m.label)).toEqual(['coder']);
  });

  test('an adopted or imported session is not set up with forced asks: only a spawned orchestrator is', async () => {
    const out = await plugin.onOpenBefore(open({}), paseo.api);
    expect(out).not.toHaveProperty('config');
    expect(paseo.calls.configPatch).toEqual([]);
  });
});

describe('notices for an orchestrator that is the user\'s session', () => {
  const setup = (adoptedTeam: boolean) => {
    const notices = new NoticeBox(id => store.folder(id));
    if (!adoptedTeam) store.update('uuid-1', team => { delete team.orchestrator; team.members.push({ label: 'orchestrator', serverId: 'srv_1', agentId: 'agent-user', provider: 'opencode', addedAt: 'now' }); });
    const service = new TaskService({ store: new TaskStore(id => store.folder(id)), teams: store, identity, notices, pollMs: 5 });
    const tools = new Map(taskTools(service).map(t => [t.name, t]));
    const call = async (id: string, label: string, tool: string, input: object = {}) => {
      const agent = hookAgent({ id, metadata: meta(label) });
      const result = await tools.get(tool)!.execute(tools.get(tool)!.input.parse(input), { agent, paseo: paseo.api, signal: new AbortController().signal });
      return { ...result, json: result.text ? JSON.parse(result.text) : undefined };
    };
    return { service, notices, call };
  };

  test('a task for it, an update from a member and a notice start no turn; the orchestrator reads them in its task tools', async () => {
    const { service, notices, call } = setup(true);
    await call('agent-coder', 'coder', 'task_send', { to: 'orchestrator', message: 'question' });
    await service.notifyOrchestrator(paseo.api, store.get('uuid-1')!, '[team] coder finished');
    expect(paseo.sends).toEqual([]);
    expect(notices.pending('uuid-1')).toEqual(['[team] coder finished']);
    const list = await call('agent-user', 'orchestrator', 'task_list');
    expect(list.json.notices).toEqual(['[team] coder finished']);
    expect(list.json.tasks).toHaveLength(1);
    expect((await call('agent-user', 'orchestrator', 'task_list')).json.notices).toBeUndefined();
  });

  test('notices persist across a restart until they are read', async () => {
    const { notices } = setup(true);
    notices.add('uuid-1', 'one');
    notices.add('uuid-1', 'one');
    expect(readFileSync(join(store.folder('uuid-1'), 'notices.json'), 'utf8')).toContain('one');
    const again = new NoticeBox(id => store.folder(id));
    expect(again.pending('uuid-1')).toEqual(['one']);
    expect(again.drain('uuid-1')).toEqual(['one']);
    expect(new NoticeBox(id => store.folder(id)).pending('uuid-1')).toEqual([]);
  });

  test('task_wait hands over what is waiting without waiting for the timeout', async () => {
    const { notices, call } = setup(true);
    notices.add('uuid-1', 'coder is waiting for your approval');
    const started = Date.now();
    const waited = await call('agent-user', 'orchestrator', 'task_wait', { timeoutSeconds: 30 });
    expect(Date.now() - started).toBeLessThan(5000);
    expect(waited.json.notes).toEqual(['coder is waiting for your approval']);
  });

  test('a team that is not adopted (spawned) still gets its prompts', async () => {
    const { call } = setup(false);
    await call('agent-coder', 'coder', 'task_send', { to: 'orchestrator', message: 'question' });
    expect(paseo.sends.map(s => s.agentId)).toEqual(['agent-user']);
  });

  test('only the orchestrator drains the notices', async () => {
    const { notices, call } = setup(true);
    notices.add('uuid-1', 'secret');
    const list = await call('agent-coder', 'coder', 'task_list');
    expect(list.json.notices).toBeUndefined();
    expect(notices.pending('uuid-1')).toEqual(['secret']);
  });
});

describe('the store', () => {
  test('a team only in the legacy folder is read from there and moves with its next save', () => {
    const legacy = join(root, 'legacy');
    mkdirSync(join(legacy, 'old'), { recursive: true });
    writeFileSync(join(legacy, 'old', 'team.json'), JSON.stringify({ ...adopted({ id: 'old', name: 'Old' }), orchestrator: undefined }));
    const s = new TeamStore(join(root, 'fresh'), legacy);
    expect(s.get('old')?.name).toBe('Old');
    expect(s.list().map(t => t.id)).toEqual(['old']);
    expect(s.legacyFolder('old')).toBe(join(legacy, 'old'));
    s.update('old', team => { team.name = 'Renamed'; });
    expect(s.get('old')?.name).toBe('Renamed');
    expect(JSON.parse(readFileSync(join(legacy, 'old', 'team.json'), 'utf8')).name).toBe('Old');
    expect(s.legacyFolder('old')).toBeUndefined();
    expect(readFileSync(join(root, 'fresh', 'old', 'team.json'), 'utf8')).toContain('Renamed');
  });

  test('findByOrchestrator finds the team from what was recorded', () => {
    expect(store.findByOrchestrator('agent-user')?.id).toBe('uuid-1');
    expect(store.findByOrchestrator('evil')).toBeUndefined();
  });
});
