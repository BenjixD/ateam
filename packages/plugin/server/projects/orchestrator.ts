// Who a team's orchestrator is: the one place that answers it, so that no check goes by a label.
import { ORCHESTRATOR_LABEL } from '../shared';
import type { RosterMember, Team } from './types';

/** The Paseo agent that is the team's orchestrator: `team.orchestrator`, else (a team from before sessions were adopted) the roster member labelled `orchestrator`. */
export function orchestratorOf(team: Team): { serverId: string; agentId: string } | undefined {
  if (team.orchestrator) return { serverId: team.orchestrator.serverId, agentId: team.orchestrator.agentId };
  const legacy = team.members.find(m => m.label === ORCHESTRATOR_LABEL);
  return legacy ? { serverId: legacy.serverId, agentId: legacy.agentId } : undefined;
}

/** The orchestrator as a roster member, to deliver to: its roster entry, or one made from its identity when the roster has none. */
export function orchestratorMember(team: Team): RosterMember | undefined {
  const identity = orchestratorOf(team);
  if (!identity) return undefined;
  const rostered = team.members.find(m => m.agentId === identity.agentId && m.serverId === identity.serverId);
  return rostered ?? { label: ORCHESTRATOR_LABEL, serverId: identity.serverId, agentId: identity.agentId, provider: 'opencode', addedAt: team.orchestrator?.adoptedAt ?? team.createdAt };
}

/**
 * Whether the orchestrator is the user's own session (adopted): nothing may start a turn in it, because the user may be typing
 * in it. Whatever is for it waits until the user's next turn or its next `task_wait`.
 */
export const isAdopted = (team: Team): boolean => Boolean(team.orchestrator);
