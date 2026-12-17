// What the plugin does when an agent's turn ends, in this order: the tasks (reminders, unread updates), then the turn is recorded
// (metrics), then the member may retire. The record comes before the retire because a retired member is no longer on the roster, and
// the last turn of a member that retires at the end of it is the one that finished its task.
import type { PaseoApi } from '@getpaseo/client';
import type { PluginHookAgent } from '@getpaseo/plugin/server';
import type { Metrics } from '../metrics';
import type { TaskService } from '../tasks';
import type { Retirer } from './retire';

export interface TurnEndDeps {
  tasks: Pick<TaskService, 'turnAfter'>;
  metrics: Pick<Metrics, 'turnEnded'>;
  retirer: Pick<Retirer, 'onTurnEnd'>;
  /** Runs a step and logs its failure: no step may stop the next. */
  safely: (name: string, run: () => Promise<unknown>) => Promise<unknown>;
}

export async function onTurnEnd(deps: TurnEndDeps, paseo: PaseoApi, agent: PluginHookAgent, outcome: 'completed' | 'failed' | 'canceled', turnId: string | null): Promise<void> {
  await deps.safely('agent.turn.after', () => deps.tasks.turnAfter(paseo, agent, outcome));
  await deps.safely('metrics', () => deps.metrics.turnEnded(paseo, agent, turnId));
  await deps.safely('agent.turn.after (retire)', () => deps.retirer.onTurnEnd(paseo, agent));
}
