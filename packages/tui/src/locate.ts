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
      teams.push({ id: String(raw.id ?? entry), name: String(raw.name ?? entry), folder, directory: String(raw.directory ?? ''), orchestratorSessionId: sessionId, ...(typeof raw.orchestrator.agentId === 'string' && raw.orchestrator.agentId ? { orchestratorAgentId: raw.orchestrator.agentId } : {}) });
    } catch {
      /* not a team folder, or half-written: the next rescan sees it */
    }
  }
  return teams;
}

export const teamForSession = (teams: readonly TeamRef[], sessionID: string): TeamRef | undefined =>
  teams.find(team => team.orchestratorSessionId === sessionID);
