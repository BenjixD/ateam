// Which team a session belongs to: the one whose team.json names the session as its orchestrator.
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

/** The team's approval mode (the charter's `approval`): who answers a member's request. */
export type ApprovalMode = 'approve-all' | 'orchestrator-only' | 'everywhere';
export const APPROVAL_MODES: readonly ApprovalMode[] = ['orchestrator-only', 'everywhere', 'approve-all'];

export interface TeamRef {
  id: string;
  name: string;
  /** The team's folder: team.json, snapshot.json. */
  folder: string;
  directory: string;
  orchestratorSessionId: string;
  /** The Paseo agent that is the orchestrator, when team.json names one. */
  orchestratorAgentId?: string;
  /** The charter's approval mode; absent while the team has no charter (the plugin then decides as `orchestrator-only`). */
  approval?: ApprovalMode;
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
      teams.push({ id: String(raw.id ?? entry), name: String(raw.name ?? entry), folder, directory: String(raw.directory ?? ''), orchestratorSessionId: sessionId, ...(typeof raw.orchestrator.agentId === 'string' && raw.orchestrator.agentId ? { orchestratorAgentId: raw.orchestrator.agentId } : {}), ...((APPROVAL_MODES as readonly unknown[]).includes(raw.charter?.approval) ? { approval: raw.charter.approval as ApprovalMode } : {}), ...(typeof raw.endedAt === 'string' && raw.endedAt ? { endedAt: raw.endedAt } : {}), ...(typeof raw.orchestrator.adoptedAt === 'string' ? { adoptedAt: raw.orchestrator.adoptedAt } : {}) });
    } catch {
      /* not a team folder, or half-written: the next rescan sees it */
    }
  }
  return teams;
}

/**
 * The team a session is the orchestrator of. A team that ended keeps naming its session (its agent is archived) but the session is not
 * its orchestrator any more: an ended team is never the answer, so a session with only ended teams has no sidebar. A session can be
 * named by two live teams: the later adoption wins. (An ended one it was adopted into by mistake never outranks the team it was moved to.)
 */
export function teamForSession(teams: readonly TeamRef[], sessionID: string): TeamRef | undefined {
  const named = teams.filter(team => team.orchestratorSessionId === sessionID && !team.endedAt);
  return named.reduce<TeamRef | undefined>((best, team) => (!best || (team.adoptedAt ?? '') > (best.adoptedAt ?? '') ? team : best), undefined);
}
