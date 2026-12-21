// What `agent-teams team approval` uses: ask the plugin in the daemon, which holds the team's state and notes, to change the approval mode.
import { callTimeoutMs, closeQuietly, connectDaemonClient, withDeadline } from '../adopt/connect';
import { setApprovalRpc, type ApprovalChange } from './approvalMode';
import { readApproval, type ApprovalMode } from '../model';

/** Connects to the daemon at `url`, runs the plugin's `team.approval` and disconnects. */
export async function setApprovalViaDaemon(project: string, mode: ApprovalMode, url: string, confirmAutomatic: boolean): Promise<ApprovalChange> {
  const client = await connectDaemonClient(url);
  try {
    const raw = await withDeadline(() => client.invokePluginRpc('agent-teams', setApprovalRpc.name, setApprovalRpc.input.parse({ project, mode, names: 2, ...(confirmAutomatic ? { confirmAutomatic } : {}) })), callTimeoutMs('call'), 'the approval mode', url);
    const reply = setApprovalRpc.output.parse(raw);
    return { ...reply, from: readApproval(reply.from) ?? 'supervised', to: readApproval(reply.to) ?? 'supervised' };
  } finally {
    await closeQuietly(() => client.close());
  }
}

/** The line `agent-teams team approval` prints. */
export const describeApproval = (change: ApprovalChange): string =>
  change.changed ? `${change.team}: approval mode ${change.from} -> ${change.to}. It applies to the next request a member raises.\n` : `${change.team}: approval mode is already ${change.to}.\n`;
