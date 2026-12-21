// Always-on orchestrators (G7): teams that run like daemons on this machine. The flag lives in the team record (`team.alwaysOn`);
// everything that must treat such a team differently (the watchdog, the budget guard, a stale sweep, `team end`) asks here.
import type { AlwaysOn, Team } from '../model/types';
import { type BudgetCounts, DEFAULT_BUDGET_COUNTS } from '../metrics/spend';
import { TeamStore } from './store';

export const DEFAULT_DAILY_BUDGET = 5;

/** The context size (tokens) above which an always-on team's session is compacted when it goes idle. */
export const DEFAULT_COMPACT_AT = 60_000;

export const isAlwaysOn = (team: Team): boolean => team.alwaysOn !== undefined;

/** Paused by the user or the budget guard: not brought back by the watchdog, its schedules stay off. */
export const isPaused = (team: Team): boolean => team.alwaysOn?.pausedAt !== undefined;

/** The most the team may spend in a day: its `dailyBudget`, else the default. */
export const dailyBudgetOf = (team: Team): number => team.alwaysOn?.dailyBudget ?? DEFAULT_DAILY_BUDGET;

/** What the daily budget counts for the team: its `budgetCounts`, else every turn. */
export const budgetCountsOf = (team: Team): BudgetCounts => team.alwaysOn?.budgetCounts ?? DEFAULT_BUDGET_COUNTS;

/** Whether the team's sessions are compacted at idle (default yes), and above how many tokens of context. */
export const compactionOf = (team: Team): { enabled: boolean; at: number } => ({ enabled: team.alwaysOn !== undefined && team.alwaysOn.compact !== false, at: team.alwaysOn?.compactAt ?? DEFAULT_COMPACT_AT });

/**
 * The always-on teams that are not ended, paused ones included (check `isPaused`). Read from the team records: no daemon call.
 * For the watchdog (server/autostart) and the budget guard.
 */
export function listAlwaysOnTeams(store: TeamStore = new TeamStore()): Team[] {
  return store.list().filter(team => isAlwaysOn(team) && !team.endedAt);
}

/** What a stale sweep may look at: always-on teams are never stale, however long they have been quiet. */
export const staleSweepCandidates = (teams: Team[]): Team[] => teams.filter(team => !isAlwaysOn(team));

/** A team name as a command argument: quoted when it has a space. */
export const shellArg = (name: string): string => (/^[\w.-]+$/.test(name) ? name : `"${name.replace(/(["$`\\])/g, '\\$1')}"`);

/** The message when something that ends or archives a team meets an always-on one without the user's yes. */
export const alwaysOnEndRefusal = (team: Team): string =>
  `${team.name} is an always-on orchestrator: it is meant to run for good. Ending it stops its watches. Ask the user, and only on their yes run \`agent-teams team end ${shellArg(team.name)} --yes\` (the end_team tool: confirmAlwaysOn: true). To stop it for now use \`agent-teams aoo pause ${shellArg(team.name)}\`.`;

/**
 * Marks the team always-on (or changes its daily budget when it already is). Only a team with a charter (the one the user approved) can
 * be: `retire` becomes `keep` and `external` `ask`, so an always-on team keeps its members and asks before anything is posted outside.
 * Without a charter those rules would not be there to enforce, so nothing is written. A pause is kept.
 */
export function markAlwaysOn(store: TeamStore, id: string, options: { dailyBudget?: number; budgetCounts?: BudgetCounts; compact?: boolean; compactAt?: number; now?: Date } = {}): Team {
  if (options.budgetCounts !== undefined && options.budgetCounts !== 'autonomous' && options.budgetCounts !== 'all') throw new Error(`The budget counts 'autonomous' or 'all' turns (not ${String(options.budgetCounts)}).`);
  if (options.compactAt !== undefined && !(Number.isFinite(options.compactAt) && options.compactAt > 0)) throw new Error(`The compaction threshold must be a number of tokens above 0 (not ${options.compactAt}).`);
  const budget = options.dailyBudget;
  if (budget !== undefined && !(Number.isFinite(budget) && budget > 0)) throw new Error(`The daily budget must be a number of dollars above 0 (not ${budget}).`);
  const updated = store.update(id, team => {
    if (team.endedAt) throw new Error(`${team.name} has ended: an ended team cannot be always-on.`);
    if (!team.charter) throw new Error(`${team.name} has no approved charter: an always-on orchestrator must keep its members and ask before posting outside, and that is set on the charter. Have the orchestrator propose and get your yes to a team first (approve_team), then run this again.`);
    const current = team.alwaysOn;
    team.alwaysOn = { ...current, dailyBudget: budget ?? current?.dailyBudget ?? DEFAULT_DAILY_BUDGET, since: current?.since ?? (options.now ?? new Date()).toISOString(), budgetCounts: options.budgetCounts ?? current?.budgetCounts ?? DEFAULT_BUDGET_COUNTS,
      ...(options.compact !== undefined ? { compact: options.compact } : {}), ...(options.compactAt !== undefined ? { compactAt: options.compactAt } : {}) };
    team.charter.retire = 'keep';
    team.charter.external = 'ask';
  });
  if (!updated) throw new Error(`No team ${id}: it has not been started on this machine.`);
  return updated;
}

/** Takes the flag off. The charter keeps `retire: keep` and `external: ask`: only the user loosens those. */
export function unmarkAlwaysOn(store: TeamStore, id: string): Team {
  const updated = store.update(id, team => { delete team.alwaysOn; });
  if (!updated) throw new Error(`No team ${id}: it has not been started on this machine.`);
  return updated;
}

/** Pauses an always-on team. Pausing a paused one keeps the first pause, except that the user's pause takes over a pause by the budget (the day no longer lifts it; the budget guard keeps the schedules it paused). */
export function pauseAlwaysOn(store: TeamStore, id: string, options: { by?: AlwaysOn['pausedBy']; reason?: string; now?: Date } = {}): Team {
  const updated = store.update(id, team => {
    if (!team.alwaysOn) throw new Error(`${team.name} is not an always-on orchestrator.`);
    if (team.alwaysOn.pausedAt) {
      if (options.by === 'user' && team.alwaysOn.pausedBy === 'budget') {
        const { pauseReason: _reason, ...rest } = team.alwaysOn;
        team.alwaysOn = { ...rest, pausedBy: 'user' };
      }
      return;
    }
    team.alwaysOn = { ...team.alwaysOn, pausedAt: (options.now ?? new Date()).toISOString(), pausedBy: options.by ?? 'user', ...(options.reason ? { pauseReason: options.reason } : {}) };
  });
  if (!updated) throw new Error(`No team ${id}: it has not been started on this machine.`);
  return updated;
}

export function resumeAlwaysOn(store: TeamStore, id: string): Team {
  const updated = store.update(id, team => {
    if (!team.alwaysOn) throw new Error(`${team.name} is not an always-on orchestrator.`);
    const { pausedAt: _a, pausedBy: _b, pauseReason: _c, ...rest } = team.alwaysOn;
    team.alwaysOn = rest;
  });
  if (!updated) throw new Error(`No team ${id}: it has not been started on this machine.`);
  return updated;
}
