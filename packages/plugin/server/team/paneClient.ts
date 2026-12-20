// What `agent-teams team pane` (and so a click on a member in the sidebar) uses: ask the plugin in the daemon, which holds the team's
// state and the Paseo client, to open the member's pane or bring it to the front.
import { callTimeoutMs, closeQuietly, connectDaemonClient, withDeadline } from '../adopt/connect';
import { openPaneRpc, type ShownPane } from './panes';

/** Connects to the daemon at `url`, runs the plugin's `team.pane` and disconnects. */
export async function openPaneViaDaemon(project: string, label: string, url: string): Promise<ShownPane> {
  const client = await connectDaemonClient(url);
  try {
    const raw = await withDeadline(() => client.invokePluginRpc('agent-teams', openPaneRpc.name, openPaneRpc.input.parse({ project, label })), callTimeoutMs('call') * 4, 'the pane', url);
    return openPaneRpc.output.parse(raw);
  } finally {
    await closeQuietly(() => client.close());
  }
}

/** The line `agent-teams team pane` prints. */
export const describePane = (label: string, shown: ShownPane): string =>
  `${label}: ${shown.opened ? 'pane opened' : 'pane brought to the front'}${shown.note ? ` (${shown.note})` : shown.readOnly ? ' (its agent is closed: the last session is shown read only, nothing was restarted)' : ''} (${shown.paneId}).\n`;
