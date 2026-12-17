import type { RosterMember, Team } from './types';

/** Whether the member runs on another Paseo host than the team's: its agent is on a connected host, and the plugin has no pane or worktree for it (design 6.5). */
export const isRemote = (team: Pick<Team, 'serverId'>, member: Pick<RosterMember, 'serverId'>): boolean => member.serverId !== team.serverId;
