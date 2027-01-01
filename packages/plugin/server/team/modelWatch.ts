// A model that goes unavailable, seen before a member fails on it and told once (G7). `scan` asks the catalog (`modelCatalog.ts`) about the model of
// every member on this machine; `memberFailed` is Health's report that a member's turns fail on "Model unavailable". Either way the outage of one model
// is announced once, to the user in one line and to each affected team's orchestrator in one note, however many members are on it. When the model is
// offered again the outage ends, and the members Health held back for it are let go at once.
import type { PaseoApi } from '@getpaseo/client';
import type { Teller } from '../inbox/tell';
import { orchestratorMember, type Team } from '../model';
import type { TaskService } from '../tasks';
import { memberProvider } from './launch';
import type { ModelCatalog } from './modelCatalog';
import { baseProvider, exactProvider } from './providers';
import type { TeamStore } from './store';

const ORCHESTRATOR = 'orchestrator';
const UNVERIFIED_MS = 3_600_000;

export interface Affected {
  teamId: string;
  teamName: string;
  label: string;
}

export interface ModelWatchDeps {
  store: TeamStore;
  tasks: Pick<TaskService, 'notifyOrchestrator'>;
  catalog: ModelCatalog;
  teller?: Pick<Teller, 'tell'>;
  /** Lets go of a member Health holds back for an unavailable model (Health.liftModel). */
  lift?: (teamId: string, label: string) => void;
  log?: (message: string) => void;
  now?: () => number;
}

/** The provider string each member of the team runs, or would be started on: what its agent really started on, else what the charter says. */
export function providersOf(team: Team): Array<{ label: string; provider: string }> {
  const out = new Map<string, string>();
  for (const member of team.charter?.members ?? []) {
    if (member.state === 'retired' && !team.members.some(m => m.label === member.label)) continue;
    out.set(member.label, memberProvider(member, team.members.find(m => m.label === ORCHESTRATOR)?.provider));
  }
  for (const entry of team.members) {
    const actual = [entry.launchedAs, entry.provider].find(exactProvider);
    if (actual) out.set(entry.label, actual);
  }
  return [...out].map(([label, provider]) => ({ label, provider }));
}

/** The provider string without the team suffix, so `opencode-team/x/y` and `opencode/x/y` are the same model. */
const norm = (provider: string): string => provider.replace(/^([^/]+)-team\//, '$1/');

/** The model id without its provider prefix, as the user knows it (`anthropic/claude-sonnet-5-5`). */
const modelOf = (provider: string): string => provider.slice(provider.indexOf('/') + 1);

export class ModelWatch {
  private readonly outages = new Map<string, { verified: boolean; at: number }>();
  /** The direct-provider agents already told: `team/label/provider`. */
  private readonly toldDirect = new Set<string>();

  constructor(private readonly deps: ModelWatchDeps) {}

  /** The members, across the teams still running on this machine, that run on `provider` (by exact provider string, without the `-team` suffix). */
  private on(provider: string, teams: readonly Team[]): Affected[] {
    return teams.filter(team => !team.endedAt).flatMap(team => providersOf(team).filter(m => norm(m.provider) === norm(provider)).map(m => ({ teamId: team.id, teamName: team.name, label: m.label })));
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  /** An announced outage that has not ended. One the catalog never confirmed (members failed on the model and the list could not say) lapses after an hour, so a later failure is told again. */
  private active(provider: string): boolean {
    const outage = this.outages.get(provider);
    if (!outage) return false;
    if (outage.verified || this.now() - outage.at < UNVERIFIED_MS) return true;
    this.outages.delete(provider);
    return false;
  }

  /** Takes the outage for the caller: false when it is announced already (the check and the claim have no await between them, so two members failing together announce once). */
  private claim(provider: string, verified: boolean): boolean {
    if (this.active(provider)) {
      const outage = this.outages.get(provider)!;
      if (verified) outage.verified = true;
      return false;
    }
    this.outages.set(provider, { verified, at: this.now() });
    return true;
  }

  /** Whether the model of this provider string is in an outage that was announced and has not ended. */
  inOutage(provider: string): boolean {
    return this.active(norm(provider));
  }

  /** Whether the catalog has seen a model missing once and wants another look soon. */
  suspected(): boolean {
    return this.deps.catalog.suspected();
  }

  /** One pass over every team: a model the catalog has confirmed missing is announced once; one offered again ends its outage. Returns the providers announced. */
  async scan(paseo: PaseoApi): Promise<string[]> {
    const teams = this.deps.store.list().filter(team => !team.endedAt);
    const providers = new Set(teams.flatMap(team => providersOf(team).map(m => norm(m.provider))));
    const announced: string[] = [];
    for (const provider of providers) {
      const offer = await this.deps.catalog.check(paseo, provider);
      if (offer === 'missing' && this.claim(provider, true)) {
        await this.announce(paseo, provider, this.on(provider, teams), true);
        announced.push(provider);
      } else if (offer === 'offered' && this.outages.has(provider)) {
        this.end(provider, this.on(provider, teams));
      }
    }
    for (const provider of [...this.outages.keys()]) if (!providers.has(provider)) this.outages.delete(provider);
    return announced;
  }

  /**
   * Agents of a running team on a direct provider (`opencode/anthropic/...`, not `opencode/openrouter/...`): the user's rule is that OpenCode agents go through OpenRouter,
   * and the direct provider's key may be missing on the opencode service or billed elsewhere. The roster of an adopted orchestrator does not record its model, so the agent
   * says what it really runs on. One line for each team and provider, once while this plugin runs; an agent that is archived or closed is not looked at. Returns the lines told.
   */
  async scanDirect(paseo: PaseoApi): Promise<string[]> {
    const told: string[] = [];
    for (const team of this.deps.store.list().filter(t => !t.endedAt)) {
      const found = new Map<string, string[]>();
      const orchestrator = orchestratorMember(team);
      const agents = [...team.members, ...(orchestrator && !team.members.some(m => m.agentId === orchestrator.agentId) ? [orchestrator] : [])];
      for (const entry of agents) {
        if (!entry.agentId) continue;
        try {
          const ref = paseo.agents.ref(entry.agentId);
          await ref.refresh();
          const provider = ref.current()?.provider;
          if (ref.archivedAt || ref.status === 'closed' || !exactProvider(provider) || baseProvider(provider) !== 'opencode') continue;
          const model = modelOf(provider.trim());
          if (model.startsWith('openrouter/')) continue;
          found.set(model, [...(found.get(model) ?? []), entry.label]);
        } catch {
          // An agent on another host, or one Paseo no longer has: nothing to say about it here.
        }
      }
      for (const [model, labels] of found) {
        const key = `${team.id}/${model}`;
        if (this.toldDirect.has(key)) continue;
        this.toldDirect.add(key);
        const line = `${labels.join(', ')} ${labels.length > 1 ? 'run' : 'runs'} on ${model}, a direct provider.`;
        told.push(line);
        this.deps.log?.(`model watch: ${team.name}: ${line}`);
        try {
          await this.deps.teller?.tell({ team: team.id, name: team.name, kind: 'notice', title: `${team.name}: ${labels.length > 1 ? `${labels.length} agents` : labels[0]} on a direct provider`, text: `${line} Use an openrouter/... model (\`ateam models\` lists what is allowed): a direct provider's key may be missing on the opencode service, and its turns are billed apart. Replace the agent on an OpenRouter model; the plugin does not change a model on its own.` });
        } catch (error) {
          this.toldDirect.delete(key);
          this.deps.log?.(`model watch: direct-provider notice for ${team.name} failed: ${(error as Error).message}`);
        }
      }
    }
    return told;
  }

  /**
   * A member's turns fail on "Model unavailable". True when this is a model outage that is announced (now or before), so the caller sends nothing of its own;
   * false when the catalog lists the model: then the member's trouble is its own, and the caller tells it as before. When the catalog has not confirmed the model gone
   * (a list that is empty, short or not read, as just after a start) the members' failures are still one notice, worded as the failures they are, not as a removal.
   */
  async memberFailed(paseo: PaseoApi, team: Team, label: string): Promise<boolean> {
    const found = providersOf(team).find(m => m.label === label)?.provider;
    const mine = found === undefined ? undefined : norm(found);
    if (!mine) return false;
    if (this.active(mine)) return true;
    const offer = await this.deps.catalog.check(paseo, mine);
    if (offer === 'offered') return false;
    if (this.claim(mine, offer === 'missing')) await this.announce(paseo, mine, this.on(mine, this.deps.store.list()), offer === 'missing');
    return true;
  }

  /**
   * The provider string this member's agent runs on when the catalog has confirmed that model gone: two lists 30 s apart earlier, and a list read just now that still lacks it.
   * It is the model the agent was really started on (not one the charter implies), and nothing when that is not known, or the model is offered, or nobody looked twice.
   * With `instead`, the model it would move to: it must be offered in that same list, never in another read a moment later.
   */
  async gone(paseo: PaseoApi, team: Team, label: string, instead?: string): Promise<string | undefined> {
    const entry = team.members.find(m => m.label === label);
    const found = entry && [entry.launchedAs, entry.provider].find(exactProvider);
    if (found === undefined) return undefined;
    if (instead === undefined) return (await this.deps.catalog.check(paseo, found, true)) === 'missing' ? norm(found) : undefined;
    const [source, target] = await this.deps.catalog.pair(paseo, found, instead);
    return source === 'missing' && target === 'offered' ? norm(found) : undefined;
  }

  private async announce(paseo: PaseoApi, provider: string, members: Affected[], verified: boolean): Promise<void> {
    if (members.length === 0) return;
    const model = modelOf(provider);
    const names = (list: Affected[]) => list.map(m => `${m.label}${new Set(list.map(x => x.teamId)).size > 1 ? ` (${m.teamName})` : ''}`).join(', ');
    this.deps.log?.(verified ? `model ${model} is no longer offered; on it: ${names(members)}` : `members fail on "Model unavailable" (${model}); on it: ${names(members)}`);
    const byTeam = new Map<string, Affected[]>();
    for (const member of members) byTeam.set(member.teamId, [...(byTeam.get(member.teamId) ?? []), member]);
    for (const [teamId, list] of byTeam) {
      const team = this.deps.store.get(teamId);
      const workers = list.filter(m => m.label !== ORCHESTRATOR).map(m => m.label);
      if (!team || workers.length === 0) continue;
      const note = `[team] ${verified ? `the model ${model} is no longer offered by its provider` : `members fail with "Model unavailable" on ${model} (its provider's catalog has not confirmed it gone)`}. On it: ${workers.join(', ')}. The plugin does not restart them while that lasts. Say so to the user in one line; change their model with amend_team (the plugin checks the user's say-so), or wait: it carries on when the model is offered again.`;
      try {
        await this.deps.tasks.notifyOrchestrator(paseo, team, note);
      } catch (error) {
        this.deps.log?.(`could not tell the orchestrator of ${team.name} that ${model} is gone: ${(error as Error).message}`);
      }
    }
    const lead = [...byTeam].sort((a, b) => b[1].length - a[1].length)[0]!;
    const team = this.deps.store.get(lead[0]);
    if (!team) return;
    try {
      await this.deps.teller?.tell({
        team: team.id,
        name: team.name,
        kind: 'notice',
        title: verified ? `${model} is no longer offered` : `${model} is unavailable`,
        text: `${verified ? `${model} is gone from its provider's catalog.` : `Turns on ${model} fail with "Model unavailable".`} Members on it: ${names(members)}. They cannot run until it works again or their model is changed; the plugin stops restarting them meanwhile and tells you nothing more about this one.`,
      });
    } catch (error) {
      this.deps.log?.(`could not tell the user that ${model} is gone: ${(error as Error).message}`);
    }
  }

  private end(provider: string, members: Affected[]): void {
    this.outages.delete(provider);
    this.deps.log?.(`model ${modelOf(provider)} is offered again`);
    for (const member of members) this.deps.lift?.(member.teamId, member.label);
  }
}
