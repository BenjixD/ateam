// What adopt, attach and activate need from Paseo, as a small interface (the tests fake it) and the implementation over the daemon client.
import { createPaseoApi, type PaseoAgent } from '@getpaseo/client';
import { redactSecrets, safeMessage } from '../shared/redact';
import { CALL_LIMITS, callTimeoutMs, closeQuietly, connectDaemonClient, withDeadline } from './connect';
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
  /** Every agent whose provider session is `sessionId`, active and archived: a session can have more than one. */
  listBySession(sessionId: string): Promise<AgentInfo[]>;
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
  /** Removes an archived agent's record (the opencode session itself is not touched). Only for a record that blocks an import. */
  deleteAgent(agentId: string): Promise<void>;
  close(): Promise<void>;
}

function toAgentInfo(agent: PaseoAgent): AgentInfo {
  return {
    id: agent.id,
    provider: agent.provider,
    cwd: agent.cwd,
    workspaceId: agent.workspaceId ?? '',
    status: agent.status,
    archived: Boolean(agent.archivedAt),
    ...(agent.persistence?.sessionId ? { sessionId: agent.persistence.sessionId } : {}),
    ...(agent.runtimeInfo?.sessionId ? { runtimeSessionId: agent.runtimeInfo.sessionId } : {}),
    ...(agent.lastError ? { lastError: redactSecrets(String(typeof agent.lastError === 'string' ? agent.lastError : JSON.stringify(agent.lastError))) } : {}),
    labels: agent.labels ?? {},
    metadata: (agent.metadata ?? {}) as Record<string, unknown>,
  };
}

export async function connectPaseo(url: string, password = process.env.PASEO_PASSWORD): Promise<AdoptPaseo> {
  const daemon = await connectDaemonClient(url, password);
  return adoptPaseoOver(daemon, createPaseoApi(daemon), url);
}

/** The daemon pieces `adoptPaseoOver` needs: tests give it stubs. */
interface DaemonPieces {
  importAgent(input: never): Promise<unknown>;
  deleteAgent(agentId: never): Promise<unknown>;
  close(): Promise<unknown>;
}

/** `AdoptPaseo` over a connected daemon. Every call has a deadline (`CALL_LIMITS`): a daemon that stops answering is an error, not a hang. */
export function adoptPaseoOver(daemon: DaemonPieces, paseo: ReturnType<typeof createPaseoApi>, url: string, limit: (kind: keyof typeof CALL_LIMITS) => number = kind => callTimeoutMs(kind)): AdoptPaseo {
  const within = <T>(what: string, work: () => Promise<T>, kind: keyof typeof CALL_LIMITS = 'call') => withDeadline(work, limit(kind), what, url);
  const all = () => within('the agent list', async () => (await paseo.agents.list({ filter: { includeArchived: true } } as never)).entries.map(entry => toAgentInfo(entry.agent as PaseoAgent)));
  return {
    serverId: () => within('the host list', async () => (await paseo.hosts.list()).self.serverId),
    ensureProvider: () => within('the provider setup', async () => {
      try {
        await ensureTeamProviders(paseo);
      } catch (error) {
        throw new Error(`could not set up the team providers in the Paseo config: ${safeMessage(error)}`);
      }
      const { providers } = await paseo.providers.listAvailable();
      const entry = providers.find(p => p.provider === ADOPT_PROVIDER);
      if (!entry?.available) throw new Error(`the Paseo provider ${ADOPT_PROVIDER} is not available${entry?.error ? `: ${redactSecrets(entry.error)}` : ' (is opencode installed and does Paseo see it?)'}`);
    }, 'import'),
    async findBySession(sessionId) {
      const hits = (await all()).filter(a => a.sessionId === sessionId);
      return hits.find(a => !a.archived) ?? hits[0];
    },
    async listBySession(sessionId) {
      return (await all()).filter(a => a.sessionId === sessionId);
    },
    async get(agentId) {
      return (await all()).find(a => a.id === agentId);
    },
    importSession: ({ sessionId, cwd, labels }) => within('the import', async () => toAgentInfo((await daemon.importAgent({ provider: ADOPT_PROVIDER, sessionId, cwd, labels } as never)) as PaseoAgent), 'import'),
    timelineSeq: agentId => within('the timeline read', async () => {
      const page = await paseo.agents.ref(agentId).timeline.refetch({ direction: 'tail', limit: 1 });
      return (page.entries as unknown as Array<{ seqStart?: number; seqEnd?: number }>).reduce((top, entry) => Math.max(top, entry.seqEnd ?? entry.seqStart ?? 0), 0);
    }),
    setMetadata: (agentId, patch) => within('the metadata update', async () => { await paseo.agents.ref(agentId).setMetadata(patch as never); }),
    setWorkspaceMetadata: (workspaceId, patch) => within('the metadata update', async () => { await paseo.workspaces.ref(workspaceId).setMetadata(patch as never); }),
    reload: agentId => within('the reload', async () => { await paseo.agents.ref(agentId).reload(); }, 'import'),
    send: (agentId, text) => within('the message', async () => { await paseo.agents.ref(agentId).send(text); }),
    archive: agentId => within('the archive', async () => { await paseo.agents.ref(agentId).archive(); }),
    deleteAgent: agentId => within('the delete', async () => { await daemon.deleteAgent(agentId as never); }),
    async close() {
      // Cleanup: its own errors ("Daemon client closed" from a pending subscription) and a stalled close must not hold up or fail a finished step.
      await closeQuietly(() => paseo.dispose());
      await closeQuietly(() => daemon.close());
    },
  };
}
