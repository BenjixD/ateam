import { join } from 'node:path';
import type { AlwaysOn, Team } from '../../server/model/types';
import { TeamStore } from '../../server/team/store';

export { fail, fakeExec, ok, tmp } from '../autostart/helpers';

export const NOW = Date.parse('2026-12-17T12:00:00.000Z');

/** A team in memory: the id, name and orchestrator agent are enough for the inbox, the guard and the routing. `alwaysOn: null` is a normal team. */
export function makeTeam(id: string, extra: Record<string, unknown> = {}, alwaysOn: Partial<AlwaysOn> | null = {}): Team {
  return {
    id, name: `team ${id.slice(0, 4)}`, workspaceId: 'w', directory: '/x', serverId: 'srv', createdAt: 'now',
    orchestrator: { sessionId: 'ses_1', agentId: '8143e86e-7bef-4131-9097-c89a243d3de6', serverId: 'srv', adoptedAt: 'now' },
    members: [
      { label: 'orchestrator', serverId: 'srv', agentId: '8143e86e-7bef-4131-9097-c89a243d3de6', provider: 'opencode', addedAt: 'now' },
      { label: 'reviewer', serverId: 'srv', agentId: '9664020c-e452-4bc2-8720-d494243ac81e', provider: 'opencode', addedAt: 'now' },
    ],
    ...(alwaysOn ? { alwaysOn: { dailyBudget: 5, since: '2026-12-01T00:00:00.000Z', ...alwaysOn } } : {}),
    ...extra,
  } as unknown as Team;
}

/** A real team store in `root/teams`, holding `teams`. */
export function teamStore(root: string, teams: Team[]): TeamStore {
  const store = new TeamStore(join(root, 'teams'), undefined);
  for (const team of teams) store.save(team);
  return store;
}
