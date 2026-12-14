import type { PaseoApi } from '@getpaseo/client';
import type { PluginHookAgent } from '@getpaseo/plugin/server';
import type { JsonValue } from '@getpaseo/protocol/agent-types';

export interface FakeAgent {
  id: string;
  sessionId: string | null;
  /** Calls to ref().refresh() before the session id shows up. */
  sessionAfter: number;
  refreshes: number;
  metadata: Record<string, JsonValue>;
  setMetadataCalls: Array<Record<string, JsonValue>>;
}

export interface FakePaseo {
  api: PaseoApi;
  agents: Map<string, FakeAgent>;
  workspaces: Map<string, { id: string; name: string; directory: string; metadata: Record<string, JsonValue> }>;
  calls: { configPatch: unknown[]; workspaceCreate: unknown[]; agentCreate: unknown[]; workspaceMetadata: unknown[] };
  config: { orchestration?: boolean };
  /** Make an agent known to the fake, with the session id appearing after `sessionAfter` refreshes. */
  addAgent(id: string, options?: { sessionId?: string | null; sessionAfter?: number }): FakeAgent;
}

export function fakePaseo(serverId = 'srv_test'): FakePaseo {
  const agents = new Map<string, FakeAgent>();
  const workspaces: FakePaseo['workspaces'] = new Map();
  const calls: FakePaseo['calls'] = { configPatch: [], workspaceCreate: [], agentCreate: [], workspaceMetadata: [] };
  const config: FakePaseo['config'] = {};
  let created = 0;

  const agentRef = (id: string) => {
    const agent = agents.get(id) ?? fake.addAgent(id);
    return {
      id,
      get runtimeInfo() { return agent.sessionId && agent.refreshes > agent.sessionAfter ? { sessionId: agent.sessionId } : null; },
      refresh: async () => { agent.refreshes++; return null; },
      setMetadata: async (patch: Record<string, JsonValue>) => { agent.setMetadataCalls.push(patch); agent.metadata = { ...agent.metadata, ...patch }; },
    };
  };
  const workspaceHandle = (id: string) => {
    const ws = workspaces.get(id) ?? { id, name: id, directory: `/ws/${id}`, metadata: {} };
    workspaces.set(id, ws);
    return {
      id: ws.id,
      get name() { return ws.name; },
      get directory() { return ws.directory; },
      get metadata() { return ws.metadata; },
      refresh: async () => null,
      setMetadata: async (patch: Record<string, JsonValue>) => { calls.workspaceMetadata.push(patch); ws.metadata = { ...ws.metadata, ...patch }; },
      agents: {
        create: async (options: unknown) => { calls.agentCreate.push({ workspaceId: id, ...(options as object) }); return { id: `agent-${++created}` }; },
      },
    };
  };

  const api = {
    hosts: { list: async () => ({ self: { serverId, label: 'test' }, hosts: [] }) },
    agents: { ref: agentRef },
    workspaces: {
      ref: workspaceHandle,
      create: async (options: { title?: string; source: { path: string } }) => {
        calls.workspaceCreate.push(options);
        const id = `wks_${workspaces.size + 1}`;
        workspaces.set(id, { id, name: options.title ?? id, directory: options.source.path, metadata: {} });
        return workspaceHandle(id);
      },
    },
    config: {
      get: async () => ({ requestId: 'r', config: { tools: { groups: { orchestration: config.orchestration ?? true } } } }),
      patch: async (patch: { tools?: { groups?: { orchestration?: boolean } } }) => { calls.configPatch.push(patch); config.orchestration = patch.tools?.groups?.orchestration ?? config.orchestration; return { requestId: 'r', config: {} }; },
    },
  } as unknown as PaseoApi;

  const fake: FakePaseo = {
    api, agents, workspaces, calls, config,
    addAgent(id, options = {}) {
      const agent: FakeAgent = { id, sessionId: options.sessionId === undefined ? `ses_${id}` : options.sessionId, sessionAfter: options.sessionAfter ?? 0, refreshes: 0, metadata: {}, setMetadataCalls: [] };
      agents.set(id, agent);
      return agent;
    },
  };
  return fake;
}

export function hookAgent(overrides: Partial<PluginHookAgent> & { id: string }): PluginHookAgent {
  return { workspaceId: 'wks_1', parentAgentId: null, provider: 'opencode', cwd: '/repo', title: null, background: false, metadata: {}, ...overrides };
}
