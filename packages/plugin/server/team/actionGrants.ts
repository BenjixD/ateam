// What the user let a member run: an allow of an action request (a shell command, an edit, a tool of a local MCP server) is kept for the
// member's agent in team.json, so the same tool with the same command is not asked again, across turns, restarts and reloads. It is the same request,
// not the tool as a whole: a yes to `npm test` is no yes to `rm`. Never for a folder (folderGrants cover those), a read of a service (readGrants) or a post
// (outside posts ask every time): only a request the policy classed as an `action`.
import type { AgentPermissionRequest, AgentPermissionResponse } from '@getpaseo/protocol/agent-types';
import type { ActionGrant, Team } from '../model';
import { grantedDirs } from './ownPaths';
import { commandText, type RequestClass } from './policy';

/** What a request runs, normalised: its command text with the white space folded, or its title. Empty: the request names nothing a grant could match. */
const actionKey = (request: Pick<AgentPermissionRequest, 'name' | 'input' | 'detail' | 'description' | 'title'>): string =>
  commandText(request as never).replace(/\s+/g, ' ').trim();

/** Whether an allow of a request of this class is saved for the member: only an action that is not a folder (those have their own grants), and only one that says what it runs. */
export function grantableAction(cls: RequestClass, request: AgentPermissionRequest): boolean {
  return cls.kind === 'action' && cls.what !== 'external-directory' && request.name !== 'external_directory' && actionKey(request) !== '';
}

/** Whether an allow of this class is kept (by the plugin and the provider): everything but a post, which asks every time, and a plan, question or mode change. */
export const persistsAllow = (cls: RequestClass): boolean => (cls.kind === 'external' ? cls.read || cls.looksRead : cls.kind !== 'gh-write' && cls.kind !== 'review-post' && cls.kind !== 'interaction' && cls.kind !== 'mode-change');

/**
 * What makes two waiting requests of one member one decision: the same tool and the same normalised command, or the same real folders. A post, a
 * GitHub write, a plan or question (which ask each time) and a request that names nothing are each their own.
 */
export function equivalenceKey(request: AgentPermissionRequest, cls: RequestClass): string {
  if (!persistsAllow(cls)) return `id:${request.id}`;
  const folders = request.name === 'external_directory' ? grantedDirs(request) : undefined;
  const what = folders ? [...folders].sort().join('|') : actionKey(request);
  return what ? `${request.name}:${what}` : `id:${request.id}`;
}

/**
 * The allow sent to the host. With `always` (`persistsAllow`) and when the provider offers an always action
 * (opencode: "Always allow"), the allow selects it, so that the provider keeps it too and does not ask the member's agent again; without it,
 * the provider treats the allow as "once".
 */
export function allowResponse(request: Pick<AgentPermissionRequest, 'actions'>, always: boolean): AgentPermissionResponse {
  const offered = always && (request.actions ?? []).some(a => a.id === 'always' && a.behavior === 'allow');
  return offered ? { behavior: 'allow', selectedActionId: 'always' } : { behavior: 'allow' };
}

/** Whether `label` was let run this request. A grant belongs to the member, so it outlives a replaced agent. */
export function insideActionGrants(team: Team | undefined, label: string, request: AgentPermissionRequest): boolean {
  const key = actionKey(request);
  return key !== '' && (team?.actionGrants ?? []).some(g => g.label === label && g.tool === request.name && g.key === key);
}

/** Records the user's allow of a request for a member (once per tool and command), inside an update of the team record. */
export function applyActionGrant(team: Team, member: { label: string; agentId: string }, request: AgentPermissionRequest, anchor: string): void {
  const key = actionKey(request);
  if (key === '') return;
  const kept = (team.actionGrants ?? []).filter(g => !(g.label === member.label && g.tool === request.name && g.key === key));
  const grant: ActionGrant = { label: member.label, agentId: member.agentId, tool: request.name, key, grantedAt: new Date().toISOString(), anchor };
  team.actionGrants = [...kept, grant];
}
