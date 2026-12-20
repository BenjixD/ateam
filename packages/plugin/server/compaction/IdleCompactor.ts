// Compaction at idle (G7): an always-on team's member or orchestrator that ends a turn with a large context is compacted right away,
// while the provider's prompt cache (about 5 minutes) is still warm. Otherwise the next wake, minutes or hours later, writes the whole
// history to the cache again at the cache-write price; the researcher found those cold calls were half of the pilot's spend.
//
// What it costs: a compaction is one model call (a summary of the history, on the model the session runs: opencode's compact request takes no
// other), so it adds a turn by nature, and the cold wake it saves is rewritten at the cache-write price. The turn is never hidden: it is a
// `compaction` turn in the metrics (autonomous, counted by the daily budget, also when it fails or times out) and `aoo status` shows what the
// compactions cost on their own line.
//
// Rules, each of them tested:
//   * only a team marked always-on, not ended, not paused, and not one whose definition opted out (`alwaysOn.compact: false`);
//   * only after a turn that completed, and only when the session's last prompt is above the team's threshold (`compactAt`, default 60000);
//   * only when the whole team is idle: no task of the team is `submitted` or `working` (for anyone), and no other member's agent is running
//     or waits for a permission. This is read fresh after the slow reads and once more, synchronously, just before the request goes out;
//   * never mid-turn: the compaction is queued (opencode's `delivery: queue` waits for the session to finish what it is doing; it does not know
//     about the team, which is why the checks above are ours) and is not asked for while an earlier one of the session is running or after a
//     compaction that is newer than the last model call. What cannot be closed: a task sent in the few milliseconds after the request is
//     delivered after the compaction (seconds), not mid-turn;
//   * the compaction is a turn in the metrics (trigger `compaction`, counted as autonomous), with its own tokens and cost.
// It never throws into the turn hooks: a failure is logged, and the member simply keeps its long context.
import type { PaseoApi } from '@getpaseo/client';
import type { PluginHookAgent } from '@getpaseo/plugin/server';
import { baseProvider } from '../team/providers';
import { compactionOf } from '../team/alwaysOn';
import type { Identity } from '../team/identity';
import { type Compact, type ContextSource, NotIdleError } from './opencodeSession';

export interface CompactorDeps {
  identity: Pick<Identity, 'lookup'>;
  /** The tasks of the team, to anyone (the task store). */
  openTasks: (teamId: string) => Array<{ status: { state: string } }>;
  context: ContextSource;
  compact: Compact;
  record: (paseo: PaseoApi, agent: PluginHookAgent, compaction: { id: string; model?: string; activeMs?: number; status: 'completed' | 'failed' | 'timeout' }) => Promise<void>;
  /** The team as it is now (read fresh: it can change between the hook and the request): always-on, ended, paused, and who is on it. */
  team: (teamId: string) => { alwaysOn?: { compact?: boolean; compactAt?: number; pausedAt?: string }; endedAt?: string; members?: Array<{ agentId: string; label: string }> } | undefined;
  log?: (message: string) => void;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** How often, and for how long, the compaction is watched until it is done (default every 2 s for 3 minutes). */
  pollMs?: number;
  waitMs?: number;
}

export type CompactOutcome = 'compacted' | 'skipped' | 'failed';

const IN_PROGRESS = new Set(['TASK_STATE_SUBMITTED', 'TASK_STATE_WORKING']);

export class IdleCompactor {
  private readonly inFlight = new Set<string>();

  constructor(private readonly deps: CompactorDeps) {}

  /** `agent.turn.after`, after the turn is recorded. Resolves when the compaction (if any) is done and recorded. */
  async afterTurn(paseo: PaseoApi, agent: PluginHookAgent, outcome: 'completed' | 'failed' | 'canceled'): Promise<CompactOutcome> {
    const log = this.deps.log ?? (() => {});
    if (outcome !== 'completed' || baseProvider(agent.provider) !== 'opencode' || this.inFlight.has(agent.id)) return 'skipped';
    const found = this.deps.identity.lookup(agent);
    if (!found) return 'skipped';
    this.inFlight.add(agent.id);
    try {
      if ((await this.busy(paseo, found.team.id, agent.id)) !== undefined) return 'skipped';
      const at = compactionOf(this.deps.team(found.team.id) as never).at;
      const session = await this.sessionOf(paseo, agent);
      if (!session) return 'skipped';
      const before = await this.deps.context(session);
      if (!before?.promptTokens || before.promptTokens < at) return 'skipped';
      // A compaction newer than the last model call has already shrunk it (the next call has not been made yet), or is still running.
      if (before.compaction && (before.compaction.status === 'running' || before.compaction.seq > (before.assistantSeq ?? 0))) return 'skipped';
      // The reads above took time: look at the team again, and once more (without waiting) as the request is about to go out.
      if ((await this.busy(paseo, found.team.id, agent.id)) !== undefined) return 'skipped';
      const started = (this.deps.now ?? Date.now)();
      const { id } = await this.deps.compact(session, () => this.busySync(found.team.id) === undefined);
      log(`compaction: ${found.label} ended a turn with ${before.promptTokens} tokens of context (limit ${at}): compacting session ${session}`);
      const done = await this.waitFor(session, id);
      const status = !done ? 'timeout' : done.status === 'failed' ? 'failed' : 'completed';
      if (status !== 'completed') log(`compaction: ${found.label}: the compaction ${status === 'failed' ? 'failed' : 'did not finish in time'} (its cost so far is recorded)`);
      // Failed or not, the model may have been called: the turn is recorded either way, so the budget sees what it cost.
      await this.deps.record(paseo, agent, { id, status, activeMs: Math.max(0, (this.deps.now ?? Date.now)() - started), ...(done?.model ? { model: done.model } : {}) });
      return status === 'completed' ? 'compacted' : 'failed';
    } catch (error) {
      if (error instanceof NotIdleError) return 'skipped';
      log(`compaction: ${found.label}: ${(error as Error).message}`);
      return 'failed';
    } finally {
      this.inFlight.delete(agent.id);
    }
  }

  /** Why the team is not idle (or may not be compacted), or undefined when it is: what a look at the team's records says. */
  private busySync(teamId: string): string | undefined {
    const team = this.deps.team(teamId);
    if (!team?.alwaysOn) return 'the team is not always-on';
    if (team.endedAt) return 'the team has ended';
    if (team.alwaysOn.pausedAt) return 'the team is paused';
    if (!compactionOf(team as never).enabled) return 'the definition opted out';
    const open = this.deps.openTasks(teamId).find(task => IN_PROGRESS.has(task.status.state));
    return open ? 'a task of the team is in progress' : undefined;
  }

  /** `busySync`, and what the other members' agents are doing now (asked of Paseo): a member that is running or waits for a permission is not idle. */
  private async busy(paseo: PaseoApi, teamId: string, selfId: string): Promise<string | undefined> {
    const reason = this.busySync(teamId);
    if (reason) return reason;
    for (const member of this.deps.team(teamId)?.members ?? []) {
      if (member.agentId === selfId) continue;
      try {
        const ref = paseo.agents.ref(member.agentId);
        await ref.refresh();
        if (ref.status === 'running' || (ref.pendingPermissions ?? []).length > 0) return `${member.label} is not idle`;
      } catch {
        // A member whose agent cannot be read is gone or closed: it is not running anything.
      }
    }
    return undefined;
  }

  private async sessionOf(paseo: PaseoApi, agent: PluginHookAgent): Promise<string | undefined> {
    const ref = paseo.agents.ref(agent.id);
    if (!ref.runtimeInfo?.sessionId) await ref.refresh();
    return ref.runtimeInfo?.sessionId ?? undefined;
  }

  private async waitFor(session: string, id: string): Promise<{ status: string; model?: string } | undefined> {
    const sleep = this.deps.sleep ?? ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)));
    const now = this.deps.now ?? Date.now;
    const deadline = now() + (this.deps.waitMs ?? 180_000);
    for (;;) {
      const current = (await this.deps.context(session))?.compaction;
      if (current?.id === id && current.status !== 'running') return current;
      if (now() >= deadline) return undefined;
      await sleep(this.deps.pollMs ?? 2_000);
    }
  }
}
