// A fake Paseo for the adopt/attach flow tests: like the daemon, it refuses to import a session that is already imported.
import { ADOPT_PROVIDER, type AdoptPaseo, type AgentInfo } from '../../server/adopt/paseo';

export class FlowPaseo implements AdoptPaseo {
  agents = new Map<string, AgentInfo>();
  calls: string[] = [];
  server: string;
  /** Replaces ensureProvider (the real one writes the daemon's config). */
  onEnsureProvider?: () => Promise<void>;
  importError?: string;
  reloadError?: string;
  /** The newest timeline sequence number of every agent: where its history ends now. */
  seq = 0;
  closed = false;
  private next = 1;
  private gate?: { count: number; waiting: Array<() => void>; reached: () => void };

  /**
   * Makes imports wait at a barrier: `reached` resolves once `count` of them are waiting, `release` lets them go in the order they
   * arrived. A test decides when the imports interleave instead of leaving it to timers.
   */
  holdImports(count: number): { reached: Promise<void>; release: () => void } {
    let reached!: () => void;
    const promise = new Promise<void>(resolve => { reached = resolve; });
    const gate = { count, waiting: [] as Array<() => void>, reached };
    this.gate = gate;
    return { reached: promise, release: () => { this.gate = undefined; gate.waiting.splice(0).forEach(go => go()); } };
  }

  private async atGate() {
    const gate = this.gate;
    if (!gate) return;
    await new Promise<void>(resolve => {
      gate.waiting.push(resolve);
      if (gate.waiting.length >= gate.count) gate.reached();
    });
  }

  constructor(server = 'srv_1', agents: Iterable<AgentInfo> = []) {
    this.server = server;
    for (const agent of agents) this.agents.set(agent.id, structuredClone(agent));
  }

  /** What changes the daemon: everything but the reads. */
  get mutations() { return this.calls.filter(c => !/^(close|ensureProvider)$/.test(c)); }

  async serverId() { return this.server; }
  async ensureProvider() { this.calls.push('ensureProvider'); await this.onEnsureProvider?.(); }
  async listBySession(sessionId: string) { return [...this.agents.values()].filter(a => a.sessionId === sessionId); }
  async findBySession(sessionId: string) {
    const hits = [...this.agents.values()].filter(a => a.sessionId === sessionId);
    return hits.find(a => !a.archived) ?? hits[0];
  }
  async get(id: string) { await Promise.resolve(); return this.agents.get(id); }
  async importSession(input: { sessionId: string; cwd: string; labels: Record<string, string> }) {
    this.calls.push('import');
    await this.atGate();
    if (this.importError) throw new Error(this.importError);
    const old = [...this.agents.values()].find(a => a.sessionId === input.sessionId);
    if (old && !old.archived) throw new Error(`Provider session is already imported: ${input.sessionId}`);
    // Like the daemon: an archived record is restored only from the folder it was imported from.
    if (old && old.cwd !== input.cwd) throw new Error(`Provider session cwd does not match import cwd: ${input.sessionId}`);
    const agent: AgentInfo = { ...(old ?? { id: `ag_${this.next++}`, metadata: {} }), provider: ADOPT_PROVIDER, cwd: input.cwd, workspaceId: 'ws_1', status: 'idle', archived: false, sessionId: input.sessionId, labels: input.labels };
    this.agents.set(agent.id, agent);
    return agent;
  }
  async timelineSeq(id: string) { this.calls.push(`timelineSeq ${id}`); return this.seq; }
  async setMetadata(id: string, patch: Record<string, unknown>) { this.calls.push(`setMetadata ${id}`); const a = this.agents.get(id)!; a.metadata = { ...a.metadata, ...patch }; }
  async setWorkspaceMetadata(id: string) { this.calls.push(`setWorkspaceMetadata ${id}`); }
  async reload(id: string) {
    this.calls.push(`reload ${id}`);
    if (this.reloadError) throw new Error(this.reloadError);
    const agent = this.agents.get(id);
    if (agent && agent.status === 'closed') agent.status = 'idle';
  }
  async archive(id: string) { this.calls.push(`archive ${id}`); const a = this.agents.get(id)!; a.archived = true; a.status = 'closed'; }
  async deleteAgent(id: string) { this.calls.push(`delete ${id}`); this.agents.delete(id); }
  async send(id: string, text: string) { this.calls.push(`send ${id}: ${text}`); }
  async close() { this.calls.push('close'); this.closed = true; }
}
