// The checks that say an orchestrator is really adopted: the Paseo agent, the session, the folder, the host and team.json agree.
import { ORCHESTRATOR_LABEL } from '../shared';
import type { ToolsRecord } from '../autostart/watchdog';
import { bridgeVerdict } from '../team/bridgeLog';
import { readTeamMeta } from '../team/meta';
import { providerFault } from '../team/providerFault';
import { realish } from './dirs';
import { ADOPT_PROVIDER, type AgentInfo } from './paseo';
import type { AdoptedTeam } from './state';

export interface Check {
  name: string;
  ok: boolean;
  detail?: string;
  /** Set when the CLI cannot look at this (`ok` stays true): it is printed as not checked, never as passed. */
  notChecked?: string;
}

/** What the CLI reads to judge the bridge: the plugin's record of the tools it handed out, and the daemon log's last bridge failure. */
export interface BridgeFacts {
  record?: ToolsRecord;
  /** When Paseo's daemon log last said it could not connect the tool bridge (epoch ms). */
  failedAt?: number;
  /** When this attach reopened the session (epoch ms): the tools must have been handed after it. Unset when it did not reopen it. */
  reopenedAt?: number;
  /** The reopen waits for the session to be idle (it is running a turn): nothing to judge yet. */
  pending?: boolean;
}

const BRIDGE_NAME = 'the Paseo bridge is bound and the session has its orchestrator tools';

/**
 * The CLI cannot ask the bridge itself (the binding and its tool scope sit behind a token only opencode holds), so it judges by what the
 * plugin and the daemon leave: the plugin writes `orchestrator-tools.json` when the session opens, the daemon logs every bridge failure. Tools
 * handed after the reopen and no failure logged since is "bound"; a failure newer than the tools is "lost". Without those facts it says so.
 */
export function bridgeCheck(facts: BridgeFacts | undefined, agentId: string | undefined, teamId: string): Check {
  const again = `run \`ateam team attach ${teamId}\` again`;
  if (!facts) {
    return { name: BRIDGE_NAME, ok: true, notChecked: `this CLI run did not look at the plugin's record or the daemon log; to check, ask the orchestrator to list its paseo_* tools on its next turn (none means ${again})` };
  }
  if (facts.pending) {
    return { name: BRIDGE_NAME, ok: true, notChecked: `the orchestrator is running a turn, so it is reopened when it is idle; ${again} afterwards and the bridge is checked then` };
  }
  const verdict = agentId ? bridgeVerdict(facts.record, agentId, facts.failedAt) : ({ state: 'none' } as const);
  const at = (ms: number) => new Date(ms).toISOString().replace(/\.\d+Z$/, 'Z');
  if (verdict.state === 'none') {
    return { name: BRIDGE_NAME, ok: false, detail: `the plugin has no record of handing tools to this agent: the session has not been opened since the plugin loaded, or the plugin is not loaded (\`paseo plugin ls\`); ${again} after fixing that` };
  }
  if (verdict.state === 'stale') {
    return { name: BRIDGE_NAME, ok: false, detail: `the daemon log shows the tool bridge failing at ${at(verdict.failedAt)}, after the tools were handed out at ${at(verdict.handedAt)}: the log line names no session, so this one may have lost its paseo_* tools. Reopen it with \`paseo agent reload ${agentId}\` (the plugin also retries by itself), then ${again}` };
  }
  if (facts.reopenedAt !== undefined && verdict.handedAt < facts.reopenedAt) {
    return { name: BRIDGE_NAME, ok: false, detail: `the tools were last handed out at ${at(verdict.handedAt)}, before this attach reopened the session: the reopen did not reach the plugin; ${again}` };
  }
  return { name: BRIDGE_NAME, ok: true, detail: `tools handed out at ${at(verdict.handedAt)}, and the daemon log shows no bridge failure since` };
}

export function verifyOrchestrator(args: { team: AdoptedTeam; agent: AgentInfo | undefined; sessionId: string; sessionDirectory: string; serverId: string; bridge?: BridgeFacts }): Check[] {
  const { team, agent, sessionId, sessionDirectory, serverId, bridge } = args;
  const record = team.orchestrator;
  const meta = readTeamMeta(agent?.metadata as never);
  const member = team.members.find(m => m.label === ORCHESTRATOR_LABEL);
  const checks: Check[] = [
    { name: 'team.json names this session as the orchestrator', ok: record?.sessionId === sessionId, detail: record ? `team.json has ${record.sessionId}` : 'team.json has no orchestrator record' },
    { name: 'team.json names this Paseo host', ok: record?.serverId === serverId && team.serverId === serverId, detail: `team.json has ${record?.serverId ?? 'none'} (team ${team.serverId}), this daemon is ${serverId}` },
    { name: 'the Paseo agent exists and is not archived', ok: Boolean(agent && !agent.archived), detail: agent ? (agent.archived ? 'archived' : undefined) : 'not found' },
  ];
  if (!agent) return [...checks, bridgeCheck(undefined, undefined, team.id)];
  checks.push(
    { name: 'team.json names this agent', ok: record?.agentId === agent.id && member?.agentId === agent.id, detail: record ? `team.json has ${record.agentId} (roster ${member?.agentId ?? 'none'}), Paseo has ${agent.id}` : undefined },
    { name: 'team.json names the agent\'s workspace', ok: Boolean(team.workspaceId) && team.workspaceId === agent.workspaceId, detail: `team.json has ${team.workspaceId || 'none'}, the agent is in ${agent.workspaceId || 'none'}` },
    { name: `the agent runs on ${ADOPT_PROVIDER}`, ok: agent.provider === ADOPT_PROVIDER, detail: agent.provider },
    { name: 'the agent is the session\'s', ok: agent.sessionId === sessionId && (agent.runtimeSessionId === undefined || agent.runtimeSessionId === sessionId), detail: `persisted ${agent.sessionId ?? 'none'}, running ${agent.runtimeSessionId ?? 'unknown'}` },
    { name: 'the agent works in the session\'s folder', ok: realish(agent.cwd) === realish(sessionDirectory), detail: `agent ${agent.cwd}, session ${sessionDirectory}` },
    { name: 'the agent carries the team metadata', ok: meta?.label === ORCHESTRATOR_LABEL && meta.teamId === team.id, detail: meta ? `${meta.label} of ${meta.teamId}` : 'none' },
    // A model provider that refuses the turns (a key, a limit, an unavailable model, no connection) is no fault of the agent: a reopen cannot change it, so it does not fail the attach.
    { name: 'the agent is healthy', ok: agent.status !== 'closed' && (agent.lastError ? Boolean(providerFault(agent.lastError)) : agent.status !== 'error'), detail: agent.lastError ? `${agent.lastError}${providerFault(agent.lastError) ? ' (its model provider refuses the turns; the agent itself is fine)' : ''}` : agent.status },
    bridgeCheck(bridge, agent.id, team.id),
  );
  return checks;
}
