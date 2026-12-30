// What the plugin does when an agent's turn ends, in this order: the tasks (reminders, unread updates), then the turn is recorded
// (metrics), then the member may retire, then (not waited for) an always-on team's long context is compacted. The record comes before the retire because a retired member is no longer on the roster, and
// the last turn of a member that retires at the end of it is the one that finished its task.
import type { PaseoApi } from '@getpaseo/client';
import type { PluginHookAgent } from '@getpaseo/plugin/server';
import type { IdleCompactor } from '../compaction';
import type { Metrics } from '../metrics';
import type { TaskService } from '../tasks';
import type { Health } from './health';
import type { Retirer } from './retire';

export interface TurnEndDeps {
  tasks: Pick<TaskService, 'turnAfter'>;
  metrics: Pick<Metrics, 'turnEnded'>;
  retirer: Pick<Retirer, 'onTurnEnd'>;
  /** Learns of a turn that failed on a provider budget or quota, so the agent is not restarted into the same failure. */
  health?: Pick<Health, 'turnEnded'> & Partial<Pick<Health, 'turnOver'>>;
  /** Compacts the session of an always-on team's member that ends a turn with a large context (G7). Not waited for: a compaction takes seconds. */
  compactor?: Pick<IdleCompactor, 'afterTurn'>;
  /** Runs a step and logs its failure: no step may stop the next. */
  safely: (name: string, run: () => Promise<unknown>) => Promise<unknown>;
}

export async function onTurnEnd(deps: TurnEndDeps, paseo: PaseoApi, agent: PluginHookAgent, outcome: 'completed' | 'failed' | 'canceled', turnId: string | null, errorMessage?: string): Promise<void> {
  await deps.safely('agent.turn.after', () => deps.tasks.turnAfter(paseo, agent, outcome));
  await deps.safely('agent.turn.after (orchestrator turn)', async () => deps.health?.turnOver?.(agent));
  await deps.safely('agent.turn.after (health)', async () => deps.health?.turnEnded(paseo, agent, { kind: outcome, ...(errorMessage ? { message: errorMessage } : {}) }));
  await deps.safely('metrics', () => deps.metrics.turnEnded(paseo, agent, turnId));
  await deps.safely('agent.turn.after (retire)', () => deps.retirer.onTurnEnd(paseo, agent));
  if (deps.compactor) void deps.safely('agent.turn.after (compaction)', () => deps.compactor!.afterTurn(paseo, agent, outcome));
}
