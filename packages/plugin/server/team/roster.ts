// Adds or replaces a member's roster entry, and the charter member's state. Shared by the hook that records a local member and by
// launch_member, which records a member on another host itself (its create hook runs on that host, not here).
import type { RosterMember } from '../projects';
import { ORCHESTRATOR_LABEL } from '../shared';
import { markCharterMember } from '../teams/charter';
import type { TeamStore } from './store';

/** Adds or replaces the roster entry (by agent, or by label for a team started again), and the charter member's state. */
export function recordMember(store: TeamStore, teamId: string, member: RosterMember): void {
  store.update(teamId, team => {
    const at = team.members.findIndex(m => m.agentId === member.agentId || m.label === member.label);
    const previous = at >= 0 ? team.members[at] : undefined;
    const entry = { ...previous, ...member, addedAt: previous?.agentId === member.agentId ? previous.addedAt : member.addedAt };
    if (!member.paneSessionId) delete entry.paneSessionId;
    if (at >= 0) team.members[at] = entry;
    else team.members.push(entry);
    delete team.endedAt;
    if (team.charter && member.label !== ORCHESTRATOR_LABEL) markCharterMember(team.charter, member.label, 'active', undefined, entry);
  });
}
