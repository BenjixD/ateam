// Compaction at idle (G7): an always-on team's member or orchestrator that ends a turn with a large context is compacted right away,
// while the provider's prompt cache (about 5 minutes) is still warm. Otherwise the next wake, minutes or hours later, writes the whole
// history to the cache again at the cache-write price; the researcher found those cold calls were half of the pilot's spend.
//
// Rules, each of them tested:
//   * only a team marked always-on, and not one whose definition opted out (`alwaysOn.compact: false`);
//   * only after a turn that completed, and only when the session's last prompt is above the team's threshold (`compactAt`, default 60000);
//   * never while a task is in progress for that member (a `submitted` or `working` task addressed to it): its next turn needs the details;
//   * never mid-turn: the compaction is queued (opencode's `delivery: queue` waits for the session to finish what it is doing) and is not
//     asked for while an earlier one of the same session is still running or after a compaction that is newer than the last model call;
//   * the compaction is a turn in the metrics (trigger `compaction`, counted as autonomous), with its own tokens and cost.
// It never throws into the turn hooks: a failure is logged, and the member simply keeps its long context.
import type { PaseoApi } from '@getpaseo/client';
import type { PluginHookAgent } from '@getpaseo/plugin/server';
import { baseProvider } from '../team/providers';
import { compactionOf } from '../team/alwaysOn';
import type { Identity } from '../team/identity';
import type { Compact, ContextSource } from './opencodeSession';

export interface CompactorDeps {
  identity: Pick<Identity, 'lookup'>;
  /** The team's tasks addressed to a label (the task store). */
  openTasks: (teamId: string, label: string) => Array<{ status: { state: string } }>;
  context: ContextSource;
  compact: Compact;
  record: (paseo: PaseoApi, agent: PluginHookAgent, compaction: { id: string; model?: string; activeMs?: number }) => Promise<void>;
  /** Whether the team is still always-on and not ended, read fresh (a team can be changed between the hook and the check). */
  team: (teamId: string) => { alwaysOn?: { compact?: boolean; compactAt?: number }; endedAt?: string } | undefined;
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
    const team = this.deps.team(found.team.id);
    if (!team?.alwaysOn || team.endedAt) return 'skipped';
    const { enabled, at } = compactionOf(team as never);
    if (!enabled) return 'skipped';
    if (this.deps.openTasks(found.team.id, found.label).some(task => IN_PROGRESS.has(task.status.state))) return 'skipped';
    this.inFlight.add(agent.id);
    try {
      const session = await this.sessionOf(paseo, agent);
      if (!session) return 'skipped';
      const before = await this.deps.context(session);
      if (!before?.promptTokens || before.promptTokens < at) return 'skipped';
      // A compaction newer than the last model call has already shrunk it (the next call has not been made yet), or is still running.
      if (before.compaction && (before.compaction.status === 'running' || before.compaction.seq > (before.assistantSeq ?? 0))) return 'skipped';
      const started = (this.deps.now ?? Date.now)();
      const { id } = await this.deps.compact(session);
      log(`compaction: ${found.label} ended a turn with ${before.promptTokens} tokens of context (limit ${at}): compacting session ${session}`);
      const done = await this.waitFor(session, id);
      if (!done || done.status === 'failed') {
        log(`compaction: ${found.label}: the compaction ${done ? 'failed' : 'did not finish in time'}`);
        return 'failed';
      }
      await this.deps.record(paseo, agent, { id, activeMs: Math.max(0, (this.deps.now ?? Date.now)() - started), ...(done.model ? { model: done.model } : {}) });
      return 'compacted';
    } catch (error) {
      log(`compaction: ${found.label}: ${(error as Error).message}`);
      return 'failed';
    } finally {
      this.inFlight.delete(agent.id);
    }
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
