// The checks that say an orchestrator is really adopted: the Paseo agent, the session, the folder and team.json agree.
import { ORCHESTRATOR_LABEL } from '../shared';
import { readTeamMeta } from '../team/meta';
import { realish } from './dirs';
import { ADOPT_PROVIDER, type AgentInfo } from './paseo';
import type { AdoptedTeam } from './state';

export interface Check {
  name: string;
  ok: boolean;
  detail?: string;
}

export function verifyOrchestrator(args: { team: AdoptedTeam; agent: AgentInfo | undefined; sessionId: string; sessionDirectory: string }): Check[] {
  const { team, agent, sessionId, sessionDirectory } = args;
  const record = team.orchestrator;
  const meta = readTeamMeta(agent?.metadata as never);
  const checks: Check[] = [
    { name: 'team.json names this session as the orchestrator', ok: record?.sessionId === sessionId, detail: record ? `team.json has ${record.sessionId}` : 'team.json has no orchestrator record' },
    { name: 'the Paseo agent exists and is not archived', ok: Boolean(agent && !agent.archived), detail: agent ? (agent.archived ? 'archived' : undefined) : 'not found' },
  ];
  if (!agent) return checks;
  checks.push(
    { name: 'team.json names this agent', ok: record?.agentId === agent.id, detail: record ? `team.json has ${record.agentId}, Paseo has ${agent.id}` : undefined },
    { name: `the agent runs on ${ADOPT_PROVIDER}`, ok: agent.provider === ADOPT_PROVIDER, detail: agent.provider },
    { name: 'the agent is the session\'s', ok: agent.sessionId === sessionId, detail: agent.sessionId },
    { name: 'the agent works in the session\'s folder', ok: realish(agent.cwd) === realish(sessionDirectory), detail: `agent ${agent.cwd}, session ${sessionDirectory}` },
    { name: 'the agent carries the team metadata', ok: meta?.label === ORCHESTRATOR_LABEL && meta.project === team.id, detail: meta ? `${meta.label} of ${meta.project}` : 'none' },
    { name: 'the agent is healthy', ok: agent.status !== 'error' && agent.status !== 'closed', detail: agent.status },
  );
  return checks;
}
