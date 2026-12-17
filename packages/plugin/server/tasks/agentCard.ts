// The A2A Agent Card of a member, built from the charter member and its Paseo agent (nothing is stored: design 6.2).
import { A2A_PROTOCOL_VERSION, type AgentCard, type AgentSkill, memberInterfaceUrl, TEAM_EXTENSION_URI, TOOLS_BINDING } from '../protocol';
import { orchestratorMember, type RosterMember, type Team } from '../projects';
import { ORCHESTRATOR_LABEL } from '../shared';

const MODES = ['text/plain', 'application/json'];

const teamRole = (label: string) => (label === ORCHESTRATOR_LABEL ? 'orchestrator' : 'worker');

/** The card of one member, or undefined when the team has no member with this label (on the roster or in the charter). */
export interface MemberStatus {
  /** The last turn of the member's agent that the plugin saw start or end. */
  lastActivityAt?: string;
  turn?: 'running';
  /** Its open tasks by state. */
  openTasks?: Record<string, number>;
}

export function buildAgentCard(team: Team, label: string, version = '0.1.0', status: MemberStatus = {}): AgentCard | undefined {
  const rostered: RosterMember | undefined = label === ORCHESTRATOR_LABEL ? orchestratorMember(team) : team.members.find(m => m.label === label);
  const planned = team.charter?.members.find(m => m.label === label);
  if (!rostered && !planned && label !== ORCHESTRATOR_LABEL) return undefined;
  const description = (planned?.role || rostered?.role || (label === ORCHESTRATOR_LABEL ? 'Orchestrates the team and talks to the user' : 'Team member')).trim();
  const skill: AgentSkill = { id: label, name: label, description, tags: [team.id, teamRole(label)] };
  return {
    name: label,
    description,
    supportedInterfaces: [{ url: memberInterfaceUrl(team.id, label), protocolBinding: TOOLS_BINDING, protocolVersion: A2A_PROTOCOL_VERSION }],
    version,
    capabilities: {
      streaming: false,
      pushNotifications: false,
      extendedAgentCard: false,
      extensions: [{
        uri: TEAM_EXTENSION_URI,
        description: 'agent-teams membership: team, orchestrator or worker, and the Paseo agent behind the label.',
        required: false,
        params: {
          projectId: team.id,
          member: teamRole(label),
          ...(rostered ? { provider: rostered.provider, serverId: rostered.serverId, agentId: rostered.agentId } : {}),
          ...(planned ? { state: planned.state } : {}),
          ...(rostered?.worktree ? { worktree: rostered.worktree.path, branch: rostered.worktree.branch } : {}),
          ...status,
        },
      }],
    },
    defaultInputModes: [...MODES],
    defaultOutputModes: [...MODES],
    skills: [skill],
  };
}

/** Every member's card, the orchestrator's first: the roster, then the planned charter members not started yet. */
export function buildAgentCards(team: Team, version?: string, status?: (label: string) => MemberStatus): Array<{ label: string; card: AgentCard }> {
  const labels = [ORCHESTRATOR_LABEL, ...team.members.map(m => m.label), ...(team.charter?.members.map(m => m.label) ?? [])];
  return [...new Set(labels)].flatMap(label => {
    const card = buildAgentCard(team, label, version, status?.(label));
    return card ? [{ label, card }] : [];
  });
}
