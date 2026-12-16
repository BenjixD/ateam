// What adopt, attach and activate need from Paseo, as a small interface (the tests fake it) and the implementation over the daemon client.
import { createPaseoApi, type PaseoAgent } from '@getpaseo/client';
import { DaemonClient } from '@getpaseo/client/internal/daemon-client';
import { randomUUID } from 'node:crypto';
import { ensureTeamProviders, teamProviderId } from '../team/providers';

/** The provider an adopted orchestrator runs on: opencode without Paseo's own agent tools. */
export const ADOPT_PROVIDER = teamProviderId('opencode');

export interface AgentInfo {
  id: string;
  provider: string;
  cwd: string;
  workspaceId: string;
  /** Paseo's status: `idle`, `running`, `initializing`, `error`, `closed`. */
  status: string;
  archived: boolean;
  sessionId?: string;
  /** The session id the running provider reports (`runtimeInfo`), when it has one. */
  runtimeSessionId?: string;
  /** The agent's last error text, if Paseo has one. */
  lastError?: string;
  labels: Record<string, string>;
  metadata: Record<string, unknown>;
}

export interface AdoptPaseo {
  serverId(): Promise<string>;
  /** Puts the team providers in the daemon's config and checks that the opencode one is available. Throws with the reason. */
  ensureProvider(): Promise<void>;
  /** The agent whose provider session is `sessionId`: an active one before an archived one. */
  findBySession(sessionId: string): Promise<AgentInfo | undefined>;
  get(agentId: string): Promise<AgentInfo | undefined>;
  /** Imports (or, for an archived record, restores) the session. Throws Paseo's own error text when it is imported or bound already. */
  importSession(input: { sessionId: string; cwd: string; labels: Record<string, string> }): Promise<AgentInfo>;
  /** The highest sequence number in the agent's timeline (`seqEnd` of its newest entry), 0 when it has none: where its history ends right now. */
  timelineSeq(agentId: string): Promise<number>;
  setMetadata(agentId: string, patch: Record<string, unknown>): Promise<void>;
  setWorkspaceMetadata(workspaceId: string, patch: Record<string, unknown>): Promise<void>;
  /** Reopens the provider session: this interrupts a running turn, so never call it from the session's own turn. */
  reload(agentId: string): Promise<void>;
  send(agentId: string, text: string): Promise<void>;
  /** Archives the agent: its provider session closes and the bridge unbinds, so the opencode session is plain again. */
  archive(agentId: string): Promise<void>;
  close(): Promise<void>;
}

export function toAgentInfo(agent: PaseoAgent): AgentInfo {
  return {
    id: agent.id,
    provider: agent.provider,
    cwd: agent.cwd,
    workspaceId: agent.workspaceId ?? '',
    status: agent.status,
    archived: Boolean(agent.archivedAt),
    ...(agent.persistence?.sessionId ? { sessionId: agent.persistence.sessionId } : {}),
    ...(agent.runtimeInfo?.sessionId ? { runtimeSessionId: agent.runtimeInfo.sessionId } : {}),
    ...(agent.lastError ? { lastError: String(typeof agent.lastError === 'string' ? agent.lastError : JSON.stringify(agent.lastError)) } : {}),
    labels: agent.labels ?? {},
    metadata: (agent.metadata ?? {}) as Record<string, unknown>,
  };
}

export async function connectPaseo(url: string, password = process.env.PASEO_PASSWORD): Promise<AdoptPaseo> {
  const daemon = new DaemonClient({ url, clientId: `agent-teams-${randomUUID()}`, clientType: 'cli', ...(password ? { password } : {}) } as ConstructorParameters<typeof DaemonClient>[0]);
  await daemon.connect();
  const paseo = createPaseoApi(daemon);
  const all = async () => (await paseo.agents.list({ filter: { includeArchived: true } } as never)).entries.map(entry => toAgentInfo(entry.agent as PaseoAgent));
  return {
    async serverId() {
      return (await paseo.hosts.list()).self.serverId;
    },
    async ensureProvider() {
      try {
        await ensureTeamProviders(paseo);
      } catch (error) {
        throw new Error(`could not set up the team providers in the Paseo config: ${(error as Error).message}`);
      }
      const { providers } = await paseo.providers.listAvailable();
      const entry = providers.find(p => p.provider === ADOPT_PROVIDER);
      if (!entry?.available) throw new Error(`the Paseo provider ${ADOPT_PROVIDER} is not available${entry?.error ? `: ${entry.error}` : ' (is opencode installed and does Paseo see it?)'}`);
    },
    async findBySession(sessionId) {
      const hits = (await all()).filter(a => a.sessionId === sessionId);
      return hits.find(a => !a.archived) ?? hits[0];
    },
    async get(agentId) {
      return (await all()).find(a => a.id === agentId);
    },
    async importSession({ sessionId, cwd, labels }) {
      const snapshot = await daemon.importAgent({ provider: ADOPT_PROVIDER, sessionId, cwd, labels } as Parameters<DaemonClient['importAgent']>[0]);
      return toAgentInfo(snapshot as PaseoAgent);
    },
    async timelineSeq(agentId) {
      const page = await paseo.agents.ref(agentId).timeline.refetch({ direction: 'tail', limit: 1 });
      const newest = (page.entries as unknown as Array<{ seqStart?: number; seqEnd?: number }>).reduce((top, entry) => Math.max(top, entry.seqEnd ?? entry.seqStart ?? 0), 0);
      return newest;
    },
    async setMetadata(agentId, patch) {
      await paseo.agents.ref(agentId).setMetadata(patch as never);
    },
    async setWorkspaceMetadata(workspaceId, patch) {
      await paseo.workspaces.ref(workspaceId).setMetadata(patch as never);
    },
    async reload(agentId) {
      await paseo.agents.ref(agentId).reload();
    },
    async send(agentId, text) {
      await paseo.agents.ref(agentId).send(text);
    },
    async archive(agentId) {
      await paseo.agents.ref(agentId).archive();
    },
    async close() {
      // Closing is cleanup: its own error ("Daemon client closed" from a pending subscription) must not turn a finished step into a failure.
      await paseo.dispose().catch(() => {});
      await daemon.close().catch(() => {});
    },
  };
}
