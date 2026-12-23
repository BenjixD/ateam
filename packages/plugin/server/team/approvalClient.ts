// What `ateam team approval` uses: ask the plugin in the daemon, which holds the team's state and notes, to change the approval mode.
import { callTimeoutMs, closeQuietly, connectDaemonClient, withDeadline } from '../adopt/connect';
import { setApprovalRpc, type ApprovalChange } from './approvalMode';
import type { ApprovalMode } from '../model';

/** Connects to the daemon at `url`, runs the plugin's `team.approval` and disconnects. */
export async function setApprovalViaDaemon(project: string, mode: ApprovalMode, url: string, confirmAutopilot: boolean): Promise<ApprovalChange> {
  const client = await connectDaemonClient(url);
  try {
    const raw = await withDeadline(() => client.invokePluginRpc('agent-teams', setApprovalRpc.name, setApprovalRpc.input.parse({ project, mode, ...(confirmAutopilot ? { confirmAutopilot } : {}), ...(process.env.PASEO_AGENT_ID ? { caller: process.env.PASEO_AGENT_ID } : {}) })), callTimeoutMs('call'), 'the approval mode', url);
    return setApprovalRpc.output.parse(raw);
  } finally {
    await closeQuietly(() => client.close());
  }
}

/** The line `ateam team approval` prints. */
export const describeApproval = (change: ApprovalChange): string =>
  change.changed ? `${change.team}: approval mode ${change.from} -> ${change.to}. It applies to the next request a member raises.\n` : `${change.team}: approval mode is already ${change.to}.\n`;
