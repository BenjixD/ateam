import type { PaseoApi } from '@getpaseo/client';
import type { AgentPermissionRequest } from '@getpaseo/protocol/agent-types';
import { isReadOnlyShell } from './shellCommands';

const READ_MS = 3_000;

/**
 * An opencode shell permission request carries no command: its keys are the id, kind, name, description and actions, and Paseo fills the
 * description from the permission's metadata or its patterns, so it cannot be told from text the model wrote. The call that asked is in the
 * agent's timeline while it waits (running, with the command it runs). So the request is given that command (`detail.command`) only when
 * the description reads as one safe command and the timeline's one running shell call runs exactly that text and no other permission of the agent is pending (so the one running call is the one that asks). In every other case, or when
 * the timeline cannot be read in time, the request is returned as it came and is decided without a command: not safe, so asked.
 *
 * Limitation: this is a best-effort match, not proof. The plugin cannot prove that the text it reads is the command being approved, because Paseo's
 * OpenCode connector does not pass the command through (and drops OpenCode's permission `source`), so the permission cannot be tied to its call by id.
 * The proper fix is Paseo setting `detail.command` (or `metadata.source`) on OpenCode shell requests; see reports/T-1336-coder-2.md (team reports folder).
 */
export async function withProvenCommand(paseo: PaseoApi, agentId: string, request: AgentPermissionRequest, readMs = READ_MS): Promise<AgentPermissionRequest> {
  const named = request as { name?: unknown; input?: unknown; detail?: unknown; description?: unknown };
  if ((named.name !== 'shell' && named.name !== 'bash') || named.input || named.detail || typeof named.description !== 'string') return request;
  const text = named.description.trim();
  if (!isReadOnlyShell(text)) return request;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const ref = paseo.agents.ref(agentId);
    if (((ref.pendingPermissions ?? []) as Array<{ id?: unknown }>).some(other => other.id !== request.id)) return request;
    const page = await Promise.race([
      ref.timeline.refetch({ direction: 'tail', limit: 1, wholeTurns: true }),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('timeline read timed out')), readMs); }),
    ]);
    const running = (page.entries as unknown as Array<{ item?: { type?: string; name?: string; status?: string; detail?: { command?: unknown } } }>)
      .map(entry => entry.item)
      .filter(item => item?.type === 'tool_call' && (item.name === 'shell' || item.name === 'bash') && item.status === 'running');
    const command = running.length === 1 ? running[0]!.detail?.command : undefined;
    return typeof command === 'string' && command.trim() === text ? { ...request, detail: { type: 'shell', command } } as AgentPermissionRequest : request;
  } catch {
    return request;
  } finally {
    clearTimeout(timer);
  }
}
