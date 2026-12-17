// What the CLI and the eval runner use to end a team: ask the plugin in the daemon, which holds the team's state, to do it.
import { callTimeoutMs, closeQuietly, connectDaemonClient, withDeadline } from '../adopt/connect';
import type { z } from 'zod';
import { endTeamRpc } from './retireTools';

export type EndTeamResult = z.output<typeof endTeamRpc.output>;

/** Connects to the daemon at `url`, runs the plugin's `team.end` for `project` and disconnects. */
export async function endTeamViaDaemon(project: string, url: string, options: { confirmAlwaysOn?: boolean } = {}): Promise<EndTeamResult> {
  const client = await connectDaemonClient(url);
  try {
    return await endTeamOver(client, project, url, callTimeoutMs('end'), options);
  } finally {
    await closeQuietly(() => client.close());
  }
}

/** The `team.end` call on a connected client, with a deadline: it retires members, so it may take a while, but never forever. */
export async function endTeamOver(client: { invokePluginRpc(plugin: string, name: string, input: unknown): Promise<unknown> }, project: string, url: string, ms = callTimeoutMs('end'), options: { confirmAlwaysOn?: boolean } = {}): Promise<EndTeamResult> {
  const raw = await withDeadline(() => client.invokePluginRpc('agent-teams', endTeamRpc.name, endTeamRpc.input.parse({ project, ...(options.confirmAlwaysOn ? { confirmAlwaysOn: true } : {}) })), ms, 'the team end', url);
  return endTeamRpc.output.parse(raw);
}

/** The lines `agent-teams team end` prints. */
export function describeEnd(project: string, outcome: EndTeamResult): string {
  const lines = [`Team ${project}: ${outcome.closed.length} member${outcome.closed.length === 1 ? '' : 's'} retired${outcome.closed.length ? ` (${outcome.closed.join(', ')})` : ''}.`];
  for (const { label, reason } of outcome.kept) lines.push(`  ${label} stays open: ${reason}.`);
  for (const { label, reason } of outcome.worktreesKept) lines.push(`  ${label}'s worktree was kept${reason ? `: ${reason}` : ''}.`);
  lines.push(outcome.workspaceArchived ? 'The team workspace is archived.' : 'The team is still running: fix what stays open and end it again.');
  return lines.join('\n') + '\n';
}
