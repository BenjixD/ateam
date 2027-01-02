// A session can end up with two unarchived Paseo agents: the orchestrator of the team that holds it now, and the one an ended team left
// behind (`team end` archives the workspace, not always the agent; a team that adopted the session again names a new agent). Attach then
// refused with "archive the one that should not be the orchestrator" and the user had to know which. team.json decides: an agent that an
// ENDED team names as its orchestrator, for this session, is a leftover and is archived here. Any other agent is left as it is and named.
import { safeMessage } from '../shared/redact';
import type { TeamStore } from '../team/store';
import type { AdoptPaseo, AgentInfo } from './paseo';
import type { AdoptedTeam } from './state';

const BUSY = new Set(['running', 'initializing']);

/**
 * The ended team whose team.json names this agent as its orchestrator, for the agent's session. None when the session is unknown or differs,
 * and none when a LIVE team names the same agent (Paseo can restore an agent id): an agent that anything alive still owns is never a leftover.
 */
export function endedOwner(store: TeamStore, agent: Pick<AgentInfo, 'id' | 'sessionId'>): AdoptedTeam | undefined {
  if (!agent.sessionId) return undefined;
  const teams = store.list() as AdoptedTeam[];
  if (teams.some(team => !team.endedAt && team.orchestrator?.agentId === agent.id)) return undefined;
  return teams.find(team => team.endedAt && team.orchestrator?.agentId === agent.id && team.orchestrator.sessionId === agent.sessionId);
}

export interface SupersededOutcome {
  /** Archived: each with the ended team that left it. */
  archived: Array<{ agentId: string; team: string }>;
  /** Not archived, each with the reason and what to do. */
  left: Array<{ agentId: string; why: string }>;
}

/** Archives the active agents of `agents` (one session's) that an ended team left, except `keep`. Never throws; what it did not do is in `left`. */
export async function archiveSuperseded(paseo: AdoptPaseo, store: TeamStore, agents: AgentInfo[], keep: string | undefined, log?: (line: string) => void): Promise<SupersededOutcome> {
  const out: SupersededOutcome = { archived: [], left: [] };
  for (const agent of agents.filter(a => !a.archived && a.id !== keep)) {
    const owner = endedOwner(store, agent);
    if (!owner) {
      out.left.push({ agentId: agent.id, why: `no ended team names it as its orchestrator (provider ${agent.provider}${agent.labels['agent-teams.team'] ? `, team label ${agent.labels['agent-teams.team']}` : ''})` });
      continue;
    }
    try {
      // Asked again right before the archive: it may be in use since the list was read.
      const now = await paseo.get(agent.id);
      if (!now || now.archived) continue;
      // The proof is checked again on what Paseo says now: the same session, and still no live owner.
      if (!endedOwner(store, now)) {
        out.left.push({ agentId: agent.id, why: 'it is no longer on the session an ended team left it on, or a live team names it' });
        continue;
      }
      if (BUSY.has(now.status)) {
        out.left.push({ agentId: agent.id, why: `it is ${now.status} now, so it was left alone` });
        continue;
      }
      await paseo.archive(agent.id);
      out.archived.push({ agentId: agent.id, team: owner.id });
      log?.(`archived ${agent.id}, the orchestrator agent that the ended team ${owner.id} left on session ${agent.sessionId ?? owner.orchestrator?.sessionId}`);
    } catch (error) {
      out.left.push({ agentId: agent.id, why: `it could not be archived (${safeMessage(error)})` });
    }
  }
  return out;
}

/** The sentence that names the leftovers and how to clear each by hand. */
export const leftoverHelp = (left: SupersededOutcome['left']): string => left.map(l => `${l.agentId}: ${l.why}; archive it with \`paseo archive ${l.agentId}\` if it should not be the orchestrator`).join('; ');
