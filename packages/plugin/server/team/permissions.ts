// Auto-allows the team's own tools. Claude and Codex ask before every plugin-tool call; the task tools only talk to this
// plugin, so asking the user adds nothing. Approval for everything else is not decided here (design phase 4).
import type { PaseoApi } from '@getpaseo/client';
import type { PluginHookAgent } from '@getpaseo/plugin/server';
import type { AgentPermissionRequest } from '@getpaseo/protocol/agent-types';
import { readTeamMeta } from './meta';
import { AGENT_CARD_TOOL, TASK_TOOL_NAMES } from './taskTools';
import { APPROVE_TOOL, LAUNCH_TOOL } from './prompt';

const TEAM_TOOLS: ReadonlySet<string> = new Set([...TASK_TOOL_NAMES, AGENT_CARD_TOOL, LAUNCH_TOOL, APPROVE_TOOL]);

/** The tool a request is for, from its MCP identity or from the packed names `mcp__paseo__<tool>` and `paseo.<tool>`. */
function toolOf(request: Pick<AgentPermissionRequest, 'name' | 'mcp'>): string | undefined {
  if (request.mcp) return request.mcp.server === 'paseo' ? request.mcp.tool : undefined;
  const packed = /^(?:mcp__paseo__|paseo\.)(.+)$/.exec(request.name);
  return packed?.[1];
}

/** True for a request to call one of the team's tools. */
export function isTeamToolRequest(request: Pick<AgentPermissionRequest, 'name' | 'mcp'>): boolean {
  const tool = toolOf(request);
  return tool !== undefined && TEAM_TOOLS.has(tool);
}

/** `agent.permission.before`: allows a team member's request for a team tool. Returns whether it did. */
export async function autoAllowTeamTool(paseo: PaseoApi, agent: Pick<PluginHookAgent, 'id' | 'metadata'>, request: AgentPermissionRequest): Promise<boolean> {
  if (!readTeamMeta(agent.metadata) || !isTeamToolRequest(request)) return false;
  await paseo.agents.ref(agent.id).respondToPermission({ requestId: request.id, response: { behavior: 'allow' } });
  return true;
}
