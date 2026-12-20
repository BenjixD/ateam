// `agent.permission.before`: what the plugin does with a team member's permission request (design 6.3). The policy
// (policy.ts) says allow, deny or leave it to the user; this applies it, and tells the orchestrator about what is left to
// the user. The hook does not wait for Paseo's own handling, so a request left to the user is on screen at the same time
// (Paseo, and the opencode pane) and the user answers it there.
import type { PaseoApi } from '@getpaseo/client';
import type { PluginHookAgent } from '@getpaseo/plugin/server';
import type { AgentPermissionRequest } from '@getpaseo/protocol/agent-types';
import { charterMemberOf, isAdopted, orchestratorMember, type Team } from '../model';
import { resolveRoleKind } from '../model/roleKind';
import type { NoticeBox } from '../tasks/NoticeBox';
import { forwardedNotice, homesOf } from './approvals';
import { Identity, type Principal } from './identity';
import { readTeamMeta } from './meta';
import { commandText, decide, rulesOf, type PolicyProvider, type PolicyClass, type Verdict } from './policy';
import { baseProvider } from './providers';
import type { TeamStore } from './store';

/** Starts the notice that tells the orchestrator a member waits for the user's yes or no to a permission request. */
export const PERMISSION_NOTICE = '[permission]';

/** Marks the prompts the plugin queues for an agent, so that they are never taken for the user's own words. */
export const PLUGIN_PROMPT = /^\[(?:task|team|permission)\b/;

const POLICY_PROVIDERS: readonly string[] = ['opencode', 'claude', 'codex'];

/**
 * The policy class of an agent on a team, from who the team recorded it to be: the orchestrator, the charter member whose kind is
 * communicator, or any other member. An agent whose label the roster does not back (or no record at all) is an ordinary member,
 * the strictest class: it never gets the orchestrator's or the communicator's rules from what it says about itself.
 */
function policyClassOf(team: Team | undefined, principal: Principal | undefined): PolicyClass {
  if (principal?.kind === 'orchestrator') return 'orchestrator';
  if (principal?.kind !== 'member') return 'member';
  const member = charterMemberOf(team?.charter, principal.label);
  return member && resolveRoleKind(member.kind, member.label, member.role) === 'communicator' ? 'communicator' : 'member';
}

const clip = (text: string, length: number) => (text.length > length ? `${text.slice(0, length - 1)}…` : text);

/** What a request asks for, in a short line the orchestrator can pass on. */
export function describeRequest(request: AgentPermissionRequest): string {
  const command = commandText(request).split('\n')[0];
  const what = command && command !== request.title ? command : request.title ?? request.name;
  return clip(`${request.name}: ${what}`.replace(/\s+/g, ' ').trim(), 240);
}

export const permissionNotice = (label: string, request: AgentPermissionRequest, verdict: Verdict, host?: string) =>
  [
    `${PERMISSION_NOTICE} ${label} is waiting for the user's yes or no: ${describeRequest(request)}.`,
    `Why it is the user's: ${verdict.reason}.`,
    `Tell the user in a line, so they can answer ${host ? `in Paseo on ${host}, where ${label} runs` : `in Paseo or in ${label}'s pane`}. You cannot answer it for them and must not try another way around it; ${label} carries on once they answer. If the user already has, ignore this.`,
  ].join('\n');

export interface PermissionDeps {
  store: TeamStore;
  /** Who an agent is on a team. Default: one over `store`. */
  identity?: Identity;
  /** Where what the orchestrator must be told waits when the orchestrator is the user's own session, which no prompt may interrupt. Default: a prompt is queued. */
  notices?: NoticeBox;
  log?: (message: string) => void;
}

export class PermissionPolicy {
  /** Requests the orchestrator was already told about: Paseo can fire the hook twice for one request. */
  private readonly told = new Set<string>();

  private readonly identity: Identity;

  constructor(private readonly deps: PermissionDeps) {
    this.identity = deps.identity ?? new Identity({ store: deps.store, log: deps.log });
  }

  /**
   * Applies the policy to a team member's request. Returns the verdict, or undefined for an agent that is not on a team (or runs
   * a provider the policy does not know). `paseo` reaches the agent; for a member on another host it is that host's client, and
   * `home` (this daemon's) is where the orchestrator is told (`host` names the host in the notice).
   */
  async onPermission(paseo: PaseoApi, agent: Pick<PluginHookAgent, 'id' | 'metadata' | 'provider'>, request: AgentPermissionRequest, remote?: { home: PaseoApi; host: string }): Promise<Verdict | undefined> {
    const meta = readTeamMeta(agent.metadata);
    const provider = baseProvider(agent.provider);
    const principal = await this.identity.resolve(paseo, agent, { server: remote?.host, verifySession: true });
    if ((!meta && !principal) || !POLICY_PROVIDERS.includes(provider)) return undefined;
    const team = principal?.team ?? this.deps.store.get(this.deps.store.idOf(meta!.teamId));
    const label = principal?.label ?? meta!.label;
    const policyClass = policyClassOf(team, principal);
    const verdict = decide(request, { provider: provider as PolicyProvider, policyClass }, rulesOf(team?.charter));
    this.deps.log?.(`${label} (${policyClass}, ${provider}): ${request.name} -> ${verdict.action} (${verdict.class.kind}: ${verdict.reason})`);

    const ref = paseo.agents.ref(agent.id);
    if (verdict.action === 'allow') {
      await ref.respondToPermission({ requestId: request.id, response: { behavior: 'allow' } });
    } else if (verdict.action === 'deny') {
      await ref.respondToPermission({ requestId: request.id, response: { behavior: 'deny', message: verdict.message } });
    } else {
      if (policyClass !== 'orchestrator') await this.tellOrchestrator(remote?.home ?? paseo, team, label, request, verdict, remote?.host);
      if (team) await this.tellHomes(remote?.home ?? paseo, team, label, request, verdict, remote?.host);
    }
    return verdict;
  }

  /**
   * The teams that take this team's approvals (`approvals.from`, set on the user's own orchestrator) hear of it too, whoever is waiting,
   * the team's orchestrator included: an always-on team has no terminal, and the user answers from their own orchestrator.
   */
  private async tellHomes(paseo: PaseoApi, team: Team, label: string, request: AgentPermissionRequest, verdict: Verdict, host?: string): Promise<void> {
    for (const home of homesOf(this.deps.store, team.id)) {
      const key = `${home.id}:${team.id}:${request.id}`;
      if (this.told.has(key)) continue;
      this.told.add(key);
      const notice = forwardedNotice(team, label, request, verdict.reason, host);
      if (isAdopted(home)) {
        if (this.deps.notices) this.deps.notices.add(home.id, notice);
        else this.deps.log?.(`${label}: ${home.name} takes its approvals, but there is nowhere to keep a notice for it`);
        continue;
      }
      const orchestrator = orchestratorMember(home);
      if (!orchestrator) continue;
      try {
        await paseo.agents.ref(orchestrator.agentId).send(notice, { activeTurnBehavior: 'queue' });
      } catch (error) {
        this.deps.log?.(`${label}: could not tell ${home.name}'s orchestrator about a request left to the user: ${(error as Error).message}`);
      }
    }
  }

  /**
   * Tells the orchestrator a member is waiting for the user. The orchestrator is the agent the team recorded, wherever its
   * label is. When it is the user's own session the notice waits (NoticeBox) until the user's next turn or its next
   * task_wait, so that nothing starts a turn while the user types; otherwise a prompt is queued. A failure is logged and does
   * not touch the request.
   */
  private async tellOrchestrator(paseo: PaseoApi, team: Team | undefined, label: string, request: AgentPermissionRequest, verdict: Verdict, host?: string): Promise<void> {
    const orchestrator = team && orchestratorMember(team);
    if (!team || !orchestrator) {
      this.deps.log?.(`${label}: left to the user, but the team has no orchestrator to tell`);
      return;
    }
    const key = `${team.id}:${request.id}`;
    if (this.told.has(key)) return;
    this.told.add(key);
    const notice = permissionNotice(label, request, verdict, host);
    if (isAdopted(team)) {
      if (this.deps.notices) this.deps.notices.add(team.id, notice);
      else this.deps.log?.(`${label}: left to the user; the orchestrator is the user's own session and there is nowhere to keep a notice for it`);
      return;
    }
    try {
      await paseo.agents.ref(orchestrator.agentId).send(notice, { activeTurnBehavior: 'queue' });
    } catch (error) {
      this.deps.log?.(`${label}: could not tell the orchestrator about a request left to the user: ${(error as Error).message}`);
    }
  }
}
