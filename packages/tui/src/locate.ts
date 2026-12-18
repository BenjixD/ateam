// Which team a session belongs to: the one whose team.json names the session as its orchestrator.
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

export interface TeamRef {
  id: string;
  name: string;
  /** The team's folder: team.json, snapshot.json. */
  folder: string;
  directory: string;
  orchestratorSessionId: string;
  /** The Paseo agent that is the orchestrator, when team.json names one. */
  orchestratorAgentId?: string;
  /** When the team ended (`team end`): its team.json still names the session, but the orchestrator is unbound. */
  endedAt?: string;
  /** When the session became the orchestrator, to choose between two teams that name it. */
  adoptedAt?: string;
}

export const defaultTeamsDir = (): string => path.join(process.env.AGENT_TEAMS_HOME ?? path.join(os.homedir(), '.agent-teams'), 'teams');

/** The teams whose team.json names an orchestrator session. A folder that cannot be read or parsed is skipped. */
export function loadTeams(teamsDir: string): TeamRef[] {
  let names: string[];
  try {
    names = fs.readdirSync(teamsDir);
  } catch {
    return [];
  }
  const teams: TeamRef[] = [];
  for (const entry of names) {
    const folder = path.join(teamsDir, entry);
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(folder, 'team.json'), 'utf8'));
      const sessionId = raw?.orchestrator?.sessionId;
      if (typeof sessionId !== 'string' || !sessionId) continue;
      teams.push({ id: String(raw.id ?? entry), name: String(raw.name ?? entry), folder, directory: String(raw.directory ?? ''), orchestratorSessionId: sessionId, ...(typeof raw.orchestrator.agentId === 'string' && raw.orchestrator.agentId ? { orchestratorAgentId: raw.orchestrator.agentId } : {}), ...(typeof raw.endedAt === 'string' && raw.endedAt ? { endedAt: raw.endedAt } : {}), ...(typeof raw.orchestrator.adoptedAt === 'string' ? { adoptedAt: raw.orchestrator.adoptedAt } : {}) });
    } catch {
      /* not a team folder, or half-written: the next rescan sees it */
    }
  }
  return teams;
}

/**
 * The team a session is the orchestrator of. A team that ended keeps naming its session (its agent is archived), and a session can be
 * named by two teams (an ended one it was adopted into by mistake, and the team it was moved to): the one that has not ended wins, then
 * the later adoption, so a leftover never makes the dot red for good.
 */
export function teamForSession(teams: readonly TeamRef[], sessionID: string): TeamRef | undefined {
  const named = teams.filter(team => team.orchestratorSessionId === sessionID);
  const rank = (team: TeamRef) => `${team.endedAt ? 0 : 1}${team.adoptedAt ?? ''}`;
  return named.reduce<TeamRef | undefined>((best, team) => (!best || rank(team) > rank(best) ? team : best), undefined);
}
