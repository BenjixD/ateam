/**
 * What the plugin knows about each agent's turns, from `agent.turn.before` and `agent.turn.after` and from its own
 * task_wait calls: whether it is running, whether it is blocked in task_wait (and so gets task updates in the tool result),
 * and whether the next turn it starts is one the plugin asked for. All keyed by agent id.
 */
export class Presence {
  private readonly running = new Set<string>();
  private readonly waiting = new Map<string, number>();
  private readonly expected = new Set<string>();
  /** When the agent's current turn began (ms). */
  private readonly turnStart = new Map<string, number>();
  /** When the agent's last turn ended (ms). */
  private readonly turnEnd = new Map<string, number>();
  /** Whether the agent's current turn is one the plugin asked for. */
  private readonly pluginTurn = new Set<string>();

  turnStarted(agentId: string, at: number): { plugin: boolean } {
    this.running.add(agentId);
    this.turnStart.set(agentId, at);
    const plugin = this.expected.delete(agentId);
    if (plugin) this.pluginTurn.add(agentId);
    else this.pluginTurn.delete(agentId);
    return { plugin };
  }

  /** The turn's start, and whether the plugin asked for it. */
  turnEnded(agentId: string, at?: number): { startedAt?: number; plugin: boolean } {
    this.running.delete(agentId);
    if (at !== undefined) this.turnEnd.set(agentId, at);
    const startedAt = this.turnStart.get(agentId);
    this.turnStart.delete(agentId);
    const plugin = this.pluginTurn.delete(agentId);
    return { startedAt, plugin };
  }

  /** When the agent's last turn ended that this process saw; absent: none since the plugin started. */
  lastTurnEndedAt(agentId: string): number | undefined {
    return this.turnEnd.get(agentId);
  }

  /** The last time a turn of the agent started or ended that this process saw (ms); absent: none yet. */
  lastSeenAt(agentId: string): number | undefined {
    const times = [this.turnStart.get(agentId), this.turnEnd.get(agentId)].filter((t): t is number => t !== undefined);
    return times.length ? Math.max(...times) : undefined;
  }

  isRunning(agentId: string): boolean {
    return this.running.has(agentId);
  }

  /** The plugin queued a prompt for this agent: its next turn is the plugin's. Merged prompts make one turn, so this is a flag, not a count. */
  expectTurn(agentId: string): void {
    this.expected.add(agentId);
  }

  waitStarted(agentId: string): void {
    this.waiting.set(agentId, (this.waiting.get(agentId) ?? 0) + 1);
  }

  waitEnded(agentId: string): void {
    const left = (this.waiting.get(agentId) ?? 1) - 1;
    if (left > 0) this.waiting.set(agentId, left);
    else this.waiting.delete(agentId);
  }

  isWaiting(agentId: string): boolean {
    return this.waiting.has(agentId);
  }
}
