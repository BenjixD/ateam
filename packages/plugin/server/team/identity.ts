// Who an agent is on a team: the authority for every tool, task, hook, permission and notice.
//
// The agent's `metadata.team` is only a hint about which team to look in; it can be written by anyone who can create or import an
// agent. Authority comes from what the plugin recorded: the team's `orchestrator` identity {sessionId, agentId, serverId}, and
// the roster entry {label, serverId, agentId} of every other member. A label alone is never enough.
import type { PaseoApi } from '@getpaseo/client';
import type { AgentToolContext, PluginHookAgent } from '@getpaseo/plugin/server';
import { orchestratorOf, type RosterMember, type Team } from '../projects';
import { ORCHESTRATOR_LABEL } from '../shared';
import { readTeamMeta } from './meta';
import type { TeamStore } from './store';

export type Principal =
  | { kind: 'orchestrator'; team: Team; label: typeof ORCHESTRATOR_LABEL }
  | { kind: 'member'; team: Team; label: string; member: RosterMember };

export interface ResolveOptions {
  /** Also check that the agent runs the session recorded for the orchestrator (one request to Paseo, remembered once it passes): for tools that act. */
  verifySession?: boolean;
  /** The agent is followed on another host by the plugin itself: the server id of that host, which its roster entry must carry. Default: this daemon. */
  server?: string;
}

/** How long a passed session check stands: the agent can be restarted on another session, so it is read again after this. */
const VERIFY_TTL_MS = 30_000;

export type AgentRef = Pick<PluginHookAgent, 'id' | 'metadata'>;

export class Identity {
  private self?: Promise<string>;
  /** `<agent>:<session>` pairs already checked, with when the check stops counting. */
  private readonly verified = new Map<string, number>();

  constructor(private readonly deps: { store: TeamStore; log?: (message: string) => void; now?: () => number; verifyTtlMs?: number }) {}

  /** This daemon's server id. */
  serverId(paseo: PaseoApi): Promise<string> {
    this.self ??= paseo.hosts.list().then(list => list.self.serverId).catch(error => {
      this.self = undefined;
      throw error;
    });
    return this.self;
  }

  /** The team an agent is in and its place there, or undefined when the recorded identities do not say it is on a team. */
  async resolve(paseo: PaseoApi, agent: AgentRef, options: ResolveOptions = {}): Promise<Principal | undefined> {
    const principal = this.lookup(agent, options.server ?? await this.serverId(paseo));
    if (principal?.kind === 'orchestrator' && options.verifySession && principal.team.orchestrator && !(await this.sessionMatches(paseo, agent.id, principal.team.orchestrator.sessionId))) return undefined;
    return principal;
  }

  /**
   * `resolve` without the session check and, with no `server`, without the server check: for turn hooks, which only route. A
   * hook runs on this daemon, so it passes nothing for an agent it follows itself.
   * An adopted team that has ended has no orchestrator any more: its session is plain again.
   */
  lookup(agent: AgentRef, server?: string): Principal | undefined {
    const sameServer = (serverId: string) => server === undefined || serverId === server;
    const adopted = this.deps.store.findByOrchestrator(agent.id);
    const hint = readTeamMeta(agent.metadata);
    const team = adopted ?? (hint ? this.deps.store.get(this.deps.store.idOf(hint.project)) ?? this.deps.store.findByLegacyName(hint.project, agent.id, hint.label, server) : undefined);
    if (!team) return undefined;

    const orchestrator = orchestratorOf(team);
    if (orchestrator && orchestrator.agentId === agent.id) {
      if (team.endedAt && team.orchestrator) return undefined;
      return sameServer(orchestrator.serverId) ? { kind: 'orchestrator', team, label: ORCHESTRATOR_LABEL } : undefined;
    }
    if (!hint || hint.label === ORCHESTRATOR_LABEL) return undefined;
    const member = team.members.find(m => m.label === hint.label && m.agentId === agent.id && sameServer(m.serverId));
    // A roster entry labelled `orchestrator` that is not the team's orchestrator is nobody.
    return member && member.label !== ORCHESTRATOR_LABEL ? { kind: 'member', team, label: member.label, member } : undefined;
  }

  /** Whether the Paseo agent runs the provider session the team recorded. Fails closed: an agent whose session cannot be read does not pass. */
  private async sessionMatches(paseo: PaseoApi, agentId: string, sessionId: string): Promise<boolean> {
    const key = `${agentId}:${sessionId}`;
    const now = (this.deps.now ?? Date.now)();
    const until = this.verified.get(key);
    if (until !== undefined && until > now) return true;
    this.verified.delete(key);
    try {
      const ref = paseo.agents.ref(agentId);
      await ref.refresh();
      if (ref.runtimeInfo?.sessionId !== sessionId) {
        this.deps.log?.(`agent ${agentId} is not running the orchestrator session of its team`);
        return false;
      }
    } catch (error) {
      this.deps.log?.(`could not read the session of ${agentId}: ${(error as Error).message}`);
      return false;
    }
    this.verified.set(key, now + (this.deps.verifyTtlMs ?? VERIFY_TTL_MS));
    return true;
  }
}

export type Failure = { isError: true; text: string };

/** The team of the caller of an orchestrator-only tool, or why the caller may not use it. The session is checked as well: these tools act. */
export async function orchestratorCaller(identity: Identity, tool: string, context: Pick<AgentToolContext, 'agent' | 'paseo'>): Promise<{ team: Team } | Failure> {
  const principal = await identity.resolve(context.paseo, context.agent, { verifySession: true });
  if (principal?.kind !== 'orchestrator') return { isError: true, text: `Only the orchestrator can call ${tool}.` };
  return { team: principal.team };
}

export const failed = (found: object): found is Failure => 'isError' in found;
