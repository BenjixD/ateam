// What the CLI and the eval runner use to end a team: ask the plugin in the daemon, which holds the team's state, to do it.
import { DaemonClient } from '@getpaseo/client/internal/daemon-client';
import { randomUUID } from 'node:crypto';
import type { z } from 'zod';
import { endTeamRpc } from './retireTools';

export type EndTeamResult = z.output<typeof endTeamRpc.output>;

/** Connects to the daemon at `url`, runs the plugin's `team.end` for `project` and disconnects. */
export async function endTeamViaDaemon(project: string, url: string): Promise<EndTeamResult> {
  const client = new DaemonClient({ url, clientId: `agent-teams-${randomUUID()}`, clientType: 'cli', ...(process.env.PASEO_PASSWORD ? { password: process.env.PASEO_PASSWORD } : {}) } as ConstructorParameters<typeof DaemonClient>[0]);
  await client.connect();
  try {
    return endTeamRpc.output.parse(await client.invokePluginRpc('agent-teams', endTeamRpc.name, endTeamRpc.input.parse({ project })));
  } finally {
    await client.close();
  }
}

/** The lines `agent-teams team end` prints. */
export function describeEnd(project: string, outcome: EndTeamResult): string {
  const lines = [`Team ${project}: ${outcome.closed.length} member${outcome.closed.length === 1 ? '' : 's'} retired${outcome.closed.length ? ` (${outcome.closed.join(', ')})` : ''}.`];
  for (const { label, reason } of outcome.kept) lines.push(`  ${label} stays open: ${reason}.`);
  for (const { label, reason } of outcome.worktreesKept) lines.push(`  ${label}'s worktree was kept${reason ? `: ${reason}` : ''}.`);
  lines.push(outcome.workspaceArchived ? 'The team workspace is archived.' : 'The team is still running: fix what stays open and end it again.');
  return lines.join('\n') + '\n';
}
