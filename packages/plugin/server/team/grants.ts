// What the user let a member read (G10): one grant per member and service, kept in team.json for the member's agent, so a restart and a
// resume keep it. Read-only by construction: the policy never looks at a grant for a post, a `gh` write or an action.
import type { ReadGrant, Team } from '../model';
import type { TeamStore } from './store';

/** The service is the MCP server itself, by its exact name (`slack`, `atlassian`): a server that only has such a word in its name is another service. */
export const serviceOf = (server: string): string => server.trim().toLowerCase();

export const serviceName = (service: string): string => (service === 'slack' ? 'Slack' : service === 'atlassian' ? 'Atlassian' : service);

/** The services `label` may read, for the agent it has now. */
export function readGrantsOf(team: Team | undefined, label: string): string[] {
  const agentId = team?.members.find(m => m.label === label)?.agentId;
  return (team?.readGrants ?? []).filter(g => g.label === label && g.agentId === agentId).map(g => g.service);
}

/** Records the user's read grant for a member (once per service), inside an update of the team record. */
export function applyGrant(team: Team, member: { label: string; agentId: string }, service: string, anchor: string): void {
  const kept = (team.readGrants ?? []).filter(g => !(g.label === member.label && g.service === service));
  const grant: ReadGrant = { label: member.label, agentId: member.agentId, service, grantedAt: new Date().toISOString(), anchor };
  team.readGrants = [...kept, grant];
}

export function grantRead(store: TeamStore, teamId: string, member: { label: string; agentId: string }, service: string, anchor: string): void {
  store.update(teamId, team => applyGrant(team, member, service, anchor));
}
