// A model that goes unavailable, seen before a member fails on it and told once (G7). `scan` asks the catalog (`modelCatalog.ts`) about the model of
// every member on this machine; `memberFailed` is Health's report that a member's turns fail on "Model unavailable". Either way the outage of one model
// is announced once, to the user in one line and to each affected team's orchestrator in one note, however many members are on it. When the model is
// offered again the outage ends, and the members Health held back for it are let go at once.
import type { PaseoApi } from '@getpaseo/client';
import type { Teller } from '../inbox/tell';
import type { Team } from '../model';
import type { TaskService } from '../tasks';
import { memberProvider } from './launch';
import type { ModelCatalog } from './modelCatalog';
import { exactProvider } from './providers';
import type { TeamStore } from './store';

const ORCHESTRATOR = 'orchestrator';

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
  private readonly outages = new Set<string>();

  constructor(private readonly deps: ModelWatchDeps) {}

  /** The members, across the teams still running on this machine, that run on `provider` (by exact provider string, without the `-team` suffix). */
  private on(provider: string, teams: readonly Team[]): Affected[] {
    return teams.filter(team => !team.endedAt).flatMap(team => providersOf(team).filter(m => norm(m.provider) === norm(provider)).map(m => ({ teamId: team.id, teamName: team.name, label: m.label })));
  }

  /** Whether the model of this provider string is in an outage that was announced and has not ended. */
  inOutage(provider: string): boolean {
    return this.outages.has(norm(provider));
  }

  /** One pass over every team: a model the catalog has confirmed missing is announced once; one offered again ends its outage. Returns the providers announced. */
  async scan(paseo: PaseoApi): Promise<string[]> {
    const teams = this.deps.store.list().filter(team => !team.endedAt);
    const providers = new Set(teams.flatMap(team => providersOf(team).map(m => norm(m.provider))));
    const announced: string[] = [];
    for (const provider of providers) {
      const offer = await this.deps.catalog.check(paseo, provider);
      if (offer === 'missing' && !this.outages.has(provider)) {
        await this.announce(paseo, provider, this.on(provider, teams));
        announced.push(provider);
      } else if (offer === 'offered' && this.outages.has(provider)) {
        this.end(provider, this.on(provider, teams));
      }
    }
    for (const provider of [...this.outages]) if (!providers.has(provider)) this.outages.delete(provider);
    return announced;
  }

  /**
   * A member's turns fail on "Model unavailable". True when this is a model outage that is announced (now or before), so the caller sends nothing of its own;
   * false when the catalog still offers the model: then the member's trouble is its own, and the caller tells it as before.
   */
  async memberFailed(paseo: PaseoApi, team: Team, label: string): Promise<boolean> {
    const found = providersOf(team).find(m => m.label === label)?.provider;
    const mine = found === undefined ? undefined : norm(found);
    if (!mine) return false;
    if (this.outages.has(mine)) return true;
    if ((await this.deps.catalog.check(paseo, mine)) === 'offered') return false;
    await this.announce(paseo, mine, this.on(mine, this.deps.store.list()));
    return true;
  }

  private async announce(paseo: PaseoApi, provider: string, members: Affected[]): Promise<void> {
    this.outages.add(provider);
    if (members.length === 0) return;
    const model = modelOf(provider);
    const names = (list: Affected[]) => list.map(m => `${m.label}${new Set(list.map(x => x.teamId)).size > 1 ? ` (${m.teamName})` : ''}`).join(', ');
    this.deps.log?.(`model ${model} is no longer offered; on it: ${names(members)}`);
    const byTeam = new Map<string, Affected[]>();
    for (const member of members) byTeam.set(member.teamId, [...(byTeam.get(member.teamId) ?? []), member]);
    for (const [teamId, list] of byTeam) {
      const team = this.deps.store.get(teamId);
      const workers = list.filter(m => m.label !== ORCHESTRATOR).map(m => m.label);
      if (!team || workers.length === 0) continue;
      const note = `[team] the model ${model} is no longer offered by its provider. On it: ${workers.join(', ')}. The plugin does not restart them while that lasts. Say so to the user in one line; change their model with amend_team (the plugin checks the user's say-so), or wait: it carries on when the model is offered again.`;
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
        title: `${model} is no longer offered`,
        text: `${model} is gone from its provider's catalog. Members on it: ${names(members)}. They cannot run until it is offered again or their model is changed; the plugin stops restarting them meanwhile and tells you nothing more about this one.`,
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
