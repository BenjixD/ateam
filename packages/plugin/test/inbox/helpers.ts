import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Team } from '../../server/model/types';

export { fail, fakeExec, ok, tmp } from '../autostart/helpers';

export const NOW = Date.parse('2026-12-17T12:00:00.000Z');

/** A team in memory: the id, name and orchestrator agent are enough for the inbox, the guard and the routing. */
export function makeTeam(id: string, extra: Record<string, unknown> = {}, charter: Record<string, unknown> | null = { alwaysOn: true, dailyBudget: 5 }): Team {
  return {
    id, name: `team ${id.slice(0, 4)}`, workspaceId: 'w', directory: '/x', serverId: 'srv', createdAt: 'now',
    orchestrator: { sessionId: 'ses_1', agentId: '8143e86e-7bef-4131-9097-c89a243d3de6', serverId: 'srv', adoptedAt: 'now' },
    members: [
      { label: 'orchestrator', serverId: 'srv', agentId: '8143e86e-7bef-4131-9097-c89a243d3de6', provider: 'opencode', addedAt: 'now' },
      { label: 'reviewer', serverId: 'srv', agentId: '9664020c-e452-4bc2-8720-d494243ac81e', provider: 'opencode', addedAt: 'now' },
    ],
    ...(charter ? { charter } : {}),
    ...extra,
  } as unknown as Team;
}

/** A teams folder with `<id>/` for each team, so that `folder(id)` exists. */
export function teamsFolder(root: string, teams: Team[]): { list(): Team[]; folder(id: string): string } {
  for (const team of teams) mkdirSync(join(root, team.id), { recursive: true });
  return { list: () => teams, folder: id => join(root, id) };
}

export const writeMetrics = (root: string, id: string, text: string) => writeFileSync(join(root, id, 'metrics.jsonl'), text);
