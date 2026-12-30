// The checks that say an orchestrator is really adopted: the Paseo agent, the session, the folder, the host and team.json agree.
import { ORCHESTRATOR_LABEL } from '../shared';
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

/** What the CLI cannot see: Paseo's bridge keeps the binding and the tool list per session behind a token only opencode holds. */
const BRIDGE_NOT_CHECKED: Check = {
  name: 'the Paseo bridge is bound and the session has its orchestrator tools',
  ok: true,
  notChecked: 'the binding and the tool scope cannot be read from the CLI; the tools arrive on the session\'s next turn (a failed binding shows as no paseo_* tools there; run `ateam team attach` again)',
};

export function verifyOrchestrator(args: { team: AdoptedTeam; agent: AgentInfo | undefined; sessionId: string; sessionDirectory: string; serverId: string }): Check[] {
  const { team, agent, sessionId, sessionDirectory, serverId } = args;
  const record = team.orchestrator;
  const meta = readTeamMeta(agent?.metadata as never);
  const member = team.members.find(m => m.label === ORCHESTRATOR_LABEL);
  const checks: Check[] = [
    { name: 'team.json names this session as the orchestrator', ok: record?.sessionId === sessionId, detail: record ? `team.json has ${record.sessionId}` : 'team.json has no orchestrator record' },
    { name: 'team.json names this Paseo host', ok: record?.serverId === serverId && team.serverId === serverId, detail: `team.json has ${record?.serverId ?? 'none'} (team ${team.serverId}), this daemon is ${serverId}` },
    { name: 'the Paseo agent exists and is not archived', ok: Boolean(agent && !agent.archived), detail: agent ? (agent.archived ? 'archived' : undefined) : 'not found' },
  ];
  if (!agent) return [...checks, BRIDGE_NOT_CHECKED];
  checks.push(
    { name: 'team.json names this agent', ok: record?.agentId === agent.id && member?.agentId === agent.id, detail: record ? `team.json has ${record.agentId} (roster ${member?.agentId ?? 'none'}), Paseo has ${agent.id}` : undefined },
    { name: 'team.json names the agent\'s workspace', ok: Boolean(team.workspaceId) && team.workspaceId === agent.workspaceId, detail: `team.json has ${team.workspaceId || 'none'}, the agent is in ${agent.workspaceId || 'none'}` },
    { name: `the agent runs on ${ADOPT_PROVIDER}`, ok: agent.provider === ADOPT_PROVIDER, detail: agent.provider },
    { name: 'the agent is the session\'s', ok: agent.sessionId === sessionId && (agent.runtimeSessionId === undefined || agent.runtimeSessionId === sessionId), detail: `persisted ${agent.sessionId ?? 'none'}, running ${agent.runtimeSessionId ?? 'unknown'}` },
    { name: 'the agent works in the session\'s folder', ok: realish(agent.cwd) === realish(sessionDirectory), detail: `agent ${agent.cwd}, session ${sessionDirectory}` },
    { name: 'the agent carries the team metadata', ok: meta?.label === ORCHESTRATOR_LABEL && meta.teamId === team.id, detail: meta ? `${meta.label} of ${meta.teamId}` : 'none' },
    // A model provider that refuses the turns (a key, a limit, an unavailable model, no connection) is no fault of the agent: a reopen cannot change it, so it does not fail the attach.
    { name: 'the agent is healthy', ok: agent.status !== 'closed' && (agent.lastError ? Boolean(providerFault(agent.lastError)) : agent.status !== 'error'), detail: agent.lastError ? `${agent.lastError}${providerFault(agent.lastError) ? ' (its model provider refuses the turns; the agent itself is fine)' : ''}` : agent.status },
    BRIDGE_NOT_CHECKED,
  );
  return checks;
}
