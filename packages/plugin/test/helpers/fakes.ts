import type { PaseoApi } from '@getpaseo/client';
import type { PluginHookAgent } from '@getpaseo/plugin/server';
import type { JsonValue } from '@getpaseo/protocol/agent-types';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';

interface FakeAgent {
  id: string;
  sessionId: string | null;
  /** Calls to ref().refresh() before the session id shows up. */
  sessionAfter: number;
  refreshes: number;
  metadata: Record<string, JsonValue>;
  setMetadataCalls: Array<Record<string, JsonValue>>;
  /** What `timeline.refetch` returns, oldest first. */
  timeline: Array<{ type: string; text?: string; messageId?: string }>;
  archivedAt: string | null;
  provider: string;
  cwd: string | null;
  status: string;
  pendingPermissions: Array<Record<string, unknown>>;
  lastError: string | null;
  /** The agent's `updatedAt` as Paseo reports it. */
  updatedAt?: string;
  /** Runs when `ref(id).reload()` is called: a test makes the agent come back (or not). */
  onReload?: () => void;
  reloadError?: Error;
}

export interface FakePaseo {
  api: PaseoApi;
  agents: Map<string, FakeAgent>;
  workspaces: Map<string, { id: string; name: string; directory: string; metadata: Record<string, JsonValue> }>;
  calls: { configPatch: unknown[]; workspaceCreate: unknown[]; agentCreate: unknown[]; workspaceMetadata: unknown[]; workspaceArchive: string[]; archive: string[]; unarchive: string[]; reload: string[] };
  /** Where `workspaces.create` puts a worktree it is asked for (made with real git): `<root>/<slug>`. Without it such a create fails. */
  worktreeRoot?: string;
  /** Makes `agents.ref().archive()` fail with this error. */
  archiveError?: Error;
  /** Every `ref(id).send(text, options)`. */
  sends: Array<{ agentId: string; text: string; options: Record<string, unknown> | undefined }>;
  /** Every `ref(id).respondToPermission(...)`. */
  permissionResponses: Array<{ agentId: string; requestId: string; response: unknown }>;
  /** Makes `send` fail with this error. */
  sendError?: Error;
  /** The daemon config as the plugin can see it. */
  config: { providers: Record<string, unknown>; tools?: unknown; patchError?: Error };
  /** Connected hosts, as `hosts.list()` shows them and `hosts.client(serverId)` reaches them. */
  peers: Map<string, { label: string | null; status: string; fake: FakePaseo }>;
  /** Every `agents.create(...)` (an agent made without a workspace handle: what a launch on another host does). */
  created: Array<Record<string, any>>;
  /** Makes `timeline.subscribe(...).ready` reject with this error. */
  subscribeError?: Error;
  /** Makes `agents.create` fail with this error. */
  createError?: Error;
  /** Timeline subscriptions that are live, by agent. */
  subscriptions: Map<string, number>;
  /** Delivers a timeline stream event to the agent's subscribers, as `{ event }` (what the host streams). */
  emit(agentId: string, event: Record<string, unknown>): void;
  /** Make an agent known to the fake, with the session id appearing after `sessionAfter` refreshes. */
  addAgent(id: string, options?: { sessionId?: string | null; sessionAfter?: number; provider?: string }): FakeAgent;
}

export function fakePaseo(serverId = 'srv_test'): FakePaseo {
  const agents = new Map<string, FakeAgent>();
  const workspaces: FakePaseo['workspaces'] = new Map();
  const calls: FakePaseo['calls'] = { configPatch: [], workspaceCreate: [], agentCreate: [], workspaceMetadata: [], workspaceArchive: [], archive: [], unarchive: [], reload: [] };
  const config: FakePaseo['config'] = { providers: {} };
  const sends: FakePaseo['sends'] = [];
  const permissionResponses: FakePaseo['permissionResponses'] = [];
  const handlers = new Map<string, Set<(update: unknown) => void>>();
  const subscriptions = new Map<string, number>();
  const makes: Array<Record<string, any>> = [];
  const peers: FakePaseo['peers'] = new Map();
  let created = 0;
  const worktreeOf = new Map<string, { path: string; repo: string }>();

  const agentRef = (id: string) => {
    const agent = agents.get(id) ?? fake.addAgent(id);
    return {
      id,
      get cwd() { return agent.cwd; },
      get archivedAt() { return agent.archivedAt; },
      get status() { return agent.status; },
      get pendingPermissions() { return agent.pendingPermissions; },
      get lastError() { return agent.lastError; },
      reload: async () => {
        calls.reload.push(id);
        if (agent.reloadError) throw agent.reloadError;
        agent.onReload?.();
        return null;
      },
      current: () => ({ provider: agent.provider, ...(agent.updatedAt ? { updatedAt: agent.updatedAt } : {}) }),
      archive: async () => {
        if (fake.archiveError) throw fake.archiveError;
        agent.archivedAt = '2026-12-14T10:00:00Z';
        calls.archive.push(id);
      },
      get runtimeInfo() { return agent.sessionId && agent.refreshes > agent.sessionAfter ? { sessionId: agent.sessionId } : null; },
      refresh: async () => { agent.refreshes++; return null; },
      setMetadata: async (patch: Record<string, JsonValue>) => { agent.setMetadataCalls.push(patch); agent.metadata = { ...agent.metadata, ...patch }; },
      send: async (text: string, options?: Record<string, unknown>) => {
        if (fake.sendError) throw fake.sendError;
        // As in Paseo: a message to an archived agent unarchives it.
        if (agent.archivedAt) { agent.archivedAt = null; calls.unarchive.push(id); }
        sends.push({ agentId: id, text, options });
      },
      timeline: {
        refetch: async () => ({ entries: agent.timeline.map((item, index) => ({ item, seqStart: index + 1, seqEnd: index + 1 })) }),
        subscribe: (handler: (update: unknown) => void) => {
          const set = handlers.get(id) ?? new Set();
          handlers.set(id, set);
          set.add(handler);
          subscriptions.set(id, (subscriptions.get(id) ?? 0) + 1);
          return {
            ready: fake.subscribeError ? Promise.reject(fake.subscribeError) : Promise.resolve(),
            release: () => { set.delete(handler); subscriptions.set(id, (subscriptions.get(id) ?? 1) - 1); },
          };
        },
      },
      respondToPermission: async ({ requestId, response }: { requestId: string; response: unknown }) => { permissionResponses.push({ agentId: id, requestId, response }); },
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
    hosts: {
      list: async () => ({
        self: { serverId, label: 'test' },
        hosts: [...peers].map(([peerId, peer]) => ({ registrationId: `hst_${peerId}`, serverId: peerId, label: peer.label, status: peer.status })),
      }),
      client: async (peerId: string) => {
        const peer = peers.get(peerId);
        if (!peer || peer.status !== 'online') throw new Error(`host ${peerId} is not reachable`);
        return peer.fake.api;
      },
    },
    dispose: async () => undefined,
    agents: {
      ref: agentRef,
      create: async (options: Record<string, any>) => {
        if (fake.createError) throw fake.createError;
        makes.push(options);
        const id = `${serverId}-agent-${makes.length}`;
        const agent = fake.addAgent(id, { provider: String(options.config?.provider ?? 'opencode').split('/')[0] });
        agent.cwd = options.cwd ?? null;
        agent.metadata = options.metadata ?? {};
        return agentRef(id);
      },
    },
    workspaces: {
      ref: workspaceHandle,
      create: async (options: { title?: string; metadata?: Record<string, JsonValue>; source: { kind?: string; path?: string; cwd?: string; action?: string; refName?: string; branchName?: string; worktreeSlug?: string } }) => {
        calls.workspaceCreate.push(options);
        const id = `wks_${workspaces.size + 1}`;
        const { source } = options;
        if (source.kind === 'worktree') {
          if (!fake.worktreeRoot) throw new Error('the fake has no worktreeRoot');
          const path = join(fake.worktreeRoot, source.worktreeSlug!);
          const args = source.action === 'checkout' ? ['worktree', 'add', path, source.refName!] : ['worktree', 'add', '-b', source.branchName!, path, source.refName!];
          execFileSync('git', args, { cwd: source.cwd, stdio: 'pipe' });
          workspaces.set(id, { id, name: options.title ?? id, directory: path, metadata: options.metadata ?? {} });
          worktreeOf.set(id, { path, repo: source.cwd! });
        } else {
          workspaces.set(id, { id, name: options.title ?? id, directory: source.path!, metadata: options.metadata ?? {} });
        }
        return workspaceHandle(id);
      },
      // As in Paseo: a worktree workspace's directory is removed, unless git sees uncommitted changes.
      archive: async (id: string) => {
        calls.workspaceArchive.push(id);
        const worktree = worktreeOf.get(id);
        if (!worktree) return { requestId: 'r', workspaceId: id, archivedAt: 'now', error: null, removedDirectory: false };
        try {
          execFileSync('git', ['worktree', 'remove', worktree.path], { cwd: worktree.repo, stdio: 'pipe' });
        } catch {
          return { requestId: 'r', workspaceId: id, archivedAt: 'now', error: null, removedDirectory: false, directoryLeftBehind: { path: worktree.path, reason: 'The worktree has uncommitted changes.' } };
        }
        return { requestId: 'r', workspaceId: id, archivedAt: 'now', error: null, removedDirectory: true };
      },
    },
    providers: {
      listModels: async (provider: string) => ({ provider, models: provider === 'codex' ? [{ id: 'gpt-old', label: 'old', legacy: true }, { id: 'gpt-1', label: 'one' }] : [] }),
    },
    config: {
      get: async () => ({ requestId: 'r', config: { tools: { groups: { orchestration: true } }, providers: config.providers } }),
      patch: async (patch: { providers?: Record<string, unknown> }) => {
        calls.configPatch.push(patch);
        if (config.patchError) throw config.patchError;
        config.providers = { ...config.providers, ...patch.providers };
        return { requestId: 'r', config: { providers: config.providers } };
      },
    },
  } as unknown as PaseoApi;

  const fake: FakePaseo = {
    api, agents, workspaces, calls, config, sends, permissionResponses, peers, created: makes, subscriptions,
    emit(agentId, event) { for (const handler of [...(handlers.get(agentId) ?? [])]) handler({ event }); },
    addAgent(id, options = {}) {
      const agent: FakeAgent = { id, sessionId: options.sessionId === undefined ? `ses_${id}` : options.sessionId, sessionAfter: options.sessionAfter ?? 0, refreshes: 0, metadata: {}, setMetadataCalls: [], timeline: [], archivedAt: null, provider: options.provider ?? 'opencode', cwd: null, status: 'idle', pendingPermissions: [], lastError: null };
      agents.set(id, agent);
      return agent;
    },
  };
  return fake;
}

export function hookAgent(overrides: Partial<PluginHookAgent> & { id: string }): PluginHookAgent {
  return { workspaceId: 'wks_1', parentAgentId: null, provider: 'opencode', cwd: '/repo', title: null, background: false, metadata: {}, ...overrides };
}
