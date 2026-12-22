/**
 * What the plugin knows about each agent's turns, from `agent.turn.before` and `agent.turn.after` and from its own
 * task_wait calls: whether it is running, whether it is blocked in task_wait (and so gets task updates in the tool result),
 * and whether the next turn it starts is one the plugin asked for. All keyed by agent id.
 */
/** What the plugin queued a prompt for: a task, update or note (`task`), or work sent again after it restarted or replaced the agent (`plugin-restart`). */
export type PluginTurn = 'task' | 'plugin-restart';

/** Who the work behind a queued prompt is for (see `TaskOrigin`); merged prompts take the strictest: one autonomous makes the turn autonomous. */
type Origin = 'autonomous' | 'asked';

export class Presence {
  private readonly running = new Set<string>();
  private readonly waiting = new Map<string, number>();
  private readonly expected = new Map<string, PluginTurn>();
  private readonly expectedOrigin = new Map<string, Origin>();
  /** When the agent's current turn began (ms). */
  private readonly turnStart = new Map<string, number>();
  /** When the agent's last turn ended (ms). */
  private readonly turnEnd = new Map<string, number>();
  /** When the agent last called one of the plugin's tools (a task_update with progress, a task_get, any task tool): the only activity inside a turn the plugin sees. */
  private readonly toolCall = new Map<string, number>();
  /** Whether the agent's current turn is one the plugin asked for. */
  private readonly pluginTurn = new Set<string>();

  turnStarted(agentId: string, at: number): { plugin: boolean } {
    this.running.add(agentId);
    this.turnStart.set(agentId, at);
    const plugin = this.expected.delete(agentId);
    this.expectedOrigin.delete(agentId);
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

  /** When each task was sent to its member together with the progress rule (ms), by task id; cleared of its acknowledgement each time it is sent again. */
  private readonly ruleDelivered = new Map<string, number>();
  /** When the member first answered a task it had been sent with the rule (its first task_update on it): only then does the watchdog watch it. */
  private readonly ruleAck = new Map<string, number>();

  ruleSent(taskId: string, at: number): void {
    this.ruleDelivered.set(taskId, at);
    this.ruleAck.delete(taskId);
  }

  /** The assignee's task_update on a task that was sent with the rule: the first one since the last delivery arms the watchdog. */
  ruleAcknowledged(taskId: string, at: number): void {
    if (this.ruleDelivered.has(taskId) && !this.ruleAck.has(taskId)) this.ruleAck.set(taskId, at);
  }

  /** Since when the watchdog may watch the task: the member's acknowledgement of it. Absent: never sent with the rule, or not acknowledged yet (it may still be queued behind a turn). */
  watchedSince(taskId: string): number | undefined {
    return this.ruleAck.get(taskId);
  }

  toolCalled(agentId: string, at: number): void {
    this.toolCall.set(agentId, at);
  }

  /** The agent's last call of a plugin tool (ms); absent: none since the plugin started. */
  lastToolCallAt(agentId: string): number | undefined {
    return this.toolCall.get(agentId);
  }

  isRunning(agentId: string): boolean {
    return this.running.has(agentId);
  }

  /** The plugin queued a prompt for this agent: its next turn is the plugin's. Merged prompts make one turn, so this is a flag, not a count. */
  expectTurn(agentId: string, kind: PluginTurn = 'task', origin?: Origin): void {
    if (origin === 'autonomous' || (origin && !this.expectedOrigin.has(agentId))) this.expectedOrigin.set(agentId, origin);
    // A restart that merges with a task prompt is still the restart: it is what woke the agent.
    if (kind === 'task' && this.expected.get(agentId) === 'plugin-restart') return;
    this.expected.set(agentId, kind);
  }

  /** Who the work queued for the agent's next turn is for, without consuming it; absent: not known. */
  expectedOriginOf(agentId: string): Origin | undefined {
    return this.expectedOrigin.get(agentId);
  }

  /** What the plugin queued for the agent's next turn, without consuming it; absent: nothing. */
  expectedTurn(agentId: string): PluginTurn | undefined {
    return this.expected.get(agentId);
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
