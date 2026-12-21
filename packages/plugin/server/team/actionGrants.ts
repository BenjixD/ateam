// What the user let a member run (G10, C6): an allow of an action request (a shell command, an edit, a tool of a local MCP server) is kept for the
// member's agent in team.json, so the same tool with the same command is not asked again, across turns, restarts and reloads. It is the same request,
// not the tool as a whole: a yes to `npm test` is no yes to `rm`. Never for a folder (folderGrants cover those), a read of a service (readGrants) or a post
// (outside posts ask every time, C4): only a request the policy classed as an `action`.
import type { AgentPermissionRequest, AgentPermissionResponse } from '@getpaseo/protocol/agent-types';
import type { ActionGrant, Team } from '../model';
import { commandText, type RequestClass } from './policy';

/** What a request runs, normalised: its command text with the white space folded, or its title. Empty: the request names nothing a grant could match. */
export const actionKey = (request: Pick<AgentPermissionRequest, 'name' | 'input' | 'detail' | 'description' | 'title'>): string =>
  commandText(request as never).replace(/\s+/g, ' ').trim();

/** Whether an allow of a request of this class is saved for the member: only an action that is not a folder (those have their own grants), and only one that says what it runs. */
export function grantableAction(cls: RequestClass, request: AgentPermissionRequest): boolean {
  return cls.kind === 'action' && cls.what !== 'external-directory' && request.name !== 'external_directory' && actionKey(request) !== '';
}

/** Whether an allow of this class is kept (by the plugin and the provider): everything but a post, which asks every time (C4), and a plan, question or mode change. */
export const persistsAllow = (cls: RequestClass): boolean => (cls.kind === 'external' ? cls.read || cls.looksRead : cls.kind !== 'gh-write' && cls.kind !== 'interaction');

/**
 * The allow sent to the host. With `always` (`persistsAllow`) and when the provider offers an always action
 * (opencode: "Always allow"), the allow selects it, so that the provider keeps it too and does not ask the member's agent again; without it,
 * the provider treats the allow as "once".
 */
export function allowResponse(request: Pick<AgentPermissionRequest, 'actions'>, always: boolean): AgentPermissionResponse {
  const offered = always && (request.actions ?? []).some(a => a.id === 'always' && a.behavior === 'allow');
  return offered ? { behavior: 'allow', selectedActionId: 'always' } : { behavior: 'allow' };
}

/** Whether `label` was let run this request, for the agent it has now. */
export function insideActionGrants(team: Team | undefined, label: string, request: AgentPermissionRequest): boolean {
  const agentId = team?.members.find(m => m.label === label)?.agentId;
  const key = actionKey(request);
  return key !== '' && (team?.actionGrants ?? []).some(g => g.label === label && g.agentId === agentId && g.tool === request.name && g.key === key);
}

/** Records the user's allow of a request for a member (once per tool and command), inside an update of the team record. */
export function applyActionGrant(team: Team, member: { label: string; agentId: string }, request: AgentPermissionRequest, anchor: string): void {
  const key = actionKey(request);
  if (key === '') return;
  const kept = (team.actionGrants ?? []).filter(g => !(g.label === member.label && g.agentId === member.agentId && g.tool === request.name && g.key === key));
  const grant: ActionGrant = { label: member.label, agentId: member.agentId, tool: request.name, key, grantedAt: new Date().toISOString(), anchor };
  team.actionGrants = [...kept, grant];
}
