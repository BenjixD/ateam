// An agent left behind on a session that a team has moved on from: its team ended (`team end` unbinds the orchestrator's agent from a helper
// that waits for the session to be idle, and gives up when it never is), and the session was adopted or attached again, so two agents claim it.
// The proof that it is a leftover is team.json, never a label: an ended team whose orchestrator is exactly this agent and this session.
import { safeMessage } from '../shared';
import type { TeamStore } from '../team/store';
import type { AdoptPaseo, AgentInfo } from './paseo';
import type { AdoptedTeam } from './state';

/** An agent with a turn in it is left alone: archiving closes the session, which may be the very one that is running this command. */
const BUSY = new Set(['running', 'initializing']);
const MOST = 5;

/** The ended team whose orchestrator this agent was on this session, if any. */
export function endedTeamOf(store: TeamStore, agent: Pick<AgentInfo, 'id' | 'sessionId'>, sessionId: string): AdoptedTeam | undefined {
  if (agent.sessionId !== undefined && agent.sessionId !== sessionId) return undefined;
  return store.list().find(team => team.endedAt && team.orchestrator?.agentId === agent.id && team.orchestrator.sessionId === sessionId) as AdoptedTeam | undefined;
}

export interface SupersededOutcome {
  /** The agents archived, each with the ended team it was the orchestrator of. */
  archived: Array<{ agentId: string; teamId: string }>;
  /** The agent that holds the session afterwards (`findBySession` again), when there is one. */
  agent: AgentInfo | undefined;
  /** An agent of an ended team that was left: what to do about it. */
  left?: { agentId: string; teamId: string; reason: string };
}

/**
 * Archives the agents of ended teams that are still active on the session, except `keep` (the agent the caller's team names). Only an agent
 * of an ended team is touched, and only when nothing is running in it; anything else stays as it is, for the caller to refuse.
 */
export async function archiveSuperseded(store: TeamStore, paseo: Pick<AdoptPaseo, 'findBySession' | 'get' | 'archive'>, sessionId: string, options: { keep?: string; log?: (message: string) => void } = {}): Promise<SupersededOutcome> {
  const archived: SupersededOutcome['archived'] = [];
  let agent = await paseo.findBySession(sessionId);
  for (let round = 0; round < MOST && agent && !agent.archived && agent.id !== options.keep; round++) {
    const team = endedTeamOf(store, agent, sessionId);
    if (!team) break;
    const fresh = (await paseo.get(agent.id)) ?? agent;
    if (!fresh.archived && BUSY.has(fresh.status)) return { archived, agent, left: { agentId: agent.id, teamId: team.id, reason: `it is running a turn; archive it when it is idle: \`paseo archive ${agent.id}\`` } };
    if (!fresh.archived) {
      try {
        await paseo.archive(agent.id);
      } catch (error) {
        return { archived, agent, left: { agentId: agent.id, teamId: team.id, reason: `it could not be archived (${safeMessage(error)}); archive it yourself: \`paseo archive ${agent.id}\`` } };
      }
      archived.push({ agentId: agent.id, teamId: team.id });
      options.log?.(`archived agent ${agent.id}: it was the orchestrator of team ${team.id}, which has ended`);
    }
    const next = await paseo.findBySession(sessionId);
    if (next?.id === agent.id && !next.archived) return { archived, agent: next, left: { agentId: agent.id, teamId: team.id, reason: `it is still active after the archive; archive it yourself: \`paseo archive ${agent.id}\`` } };
    agent = next;
  }
  return { archived, agent };
}

/** The sentence a command adds for what `archiveSuperseded` did. */
export const describeSuperseded = (archived: SupersededOutcome['archived']): string[] =>
  archived.map(a => `Archived agent ${a.agentId}: it was still the orchestrator of team ${a.teamId.slice(0, 8)}, which has ended, so the session is this team's alone.`);
