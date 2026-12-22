// What `agent-teams team repo` uses: ask the plugin in the daemon, which holds the team's charter and notes, to record the repository.
import { callTimeoutMs, closeQuietly, connectDaemonClient, withDeadline } from '../adopt/connect';
import { setRepoRpc, type RepoChange } from './teamRepo';

/** Connects to the daemon at `url`, runs the plugin's `team.repo` and disconnects. */
export async function setRepoViaDaemon(project: string, repo: string, url: string, confirm = false): Promise<RepoChange> {
  const client = await connectDaemonClient(url);
  try {
    const raw = await withDeadline(() => client.invokePluginRpc('agent-teams', setRepoRpc.name, setRepoRpc.input.parse({ project, repo, ...(confirm ? { confirm } : {}) })), callTimeoutMs('call'), 'the repository change', url);
    return setRepoRpc.output.parse(raw);
  } finally {
    await closeQuietly(() => client.close());
  }
}

/** The line `agent-teams team repo` prints. */
export const describeRepo = (change: RepoChange): string =>
  change.changed ? `${change.team}: new worktrees are made from ${change.repo}${change.from ? ` (was ${change.from})` : ''}. Existing worktrees and members with their own repo are not moved.\n` : `${change.team}: new worktrees are made from ${change.repo} already.\n`;
