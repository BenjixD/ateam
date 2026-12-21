// The always-on teams' schedules and their daily budget. This guard is what turns a team's pause into Paseo schedules that are off:
//   - a team paused (`aoo pause`, or by this guard) gets its active schedules and heartbeats paused; the ones it paused are noted
//     in the team's folder (budget.json), and a resume of the team resumes exactly those;
//   - a team that spent its `dailyBudget` today (the local day; the cost is summed from its metrics.jsonl) is paused by the guard
//     (`pauseAlwaysOn(by: 'budget')`), told to the inbox, and resumed on a later day. A pause by the user is never lifted by the day.
// It only runs `paseo schedule ls --all --json`, `pause` and `resume`: a schedule is never deleted or edited, and one the user
// paused is never resumed.
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { type Exec, runCommand } from '../autostart/exec';
import { type BudgetCounts, countedUsd, DEFAULT_BUDGET_COUNTS, describeSpend, localDay, spendOf } from '../metrics/spend';
import type { Team } from '../model/types';
import { callTimeoutMs, closeQuietly, connectDaemonClient, withDeadline } from '../adopt/connect';
import { slugify, writeFileAtomic } from '../shared';
import { budgetCountsOf, dailyBudgetOf, isPaused, listAlwaysOnTeams, pauseAlwaysOn, resumeAlwaysOn } from '../team/alwaysOn';
import type { TeamStore } from '../team/store';
import type { Teller } from './tell';
import { findProgram } from './which';

const BUDGET_FILE = 'budget.json';
const METRICS_FILE = 'metrics.jsonl';
const EXEC_MS = 30_000;

export interface BudgetState {
  /** The local day the team was paused on (YYYY-MM-DD). */
  day: string;
  pausedAt: string;
  by: 'user' | 'budget';
  spentUsd: number;
  capUsd: number;
  /** The schedules this guard paused: the ones it resumes. */
  scheduleIds: string[];
  /** The user resumed the team on this day after the budget paused it: the budget does not pause it again that day. */
  overriddenDay?: string;
  /** False from the moment a budget pause is recorded until the inbox has been told; a state without it was told. */
  told?: boolean;
}

export { localDay };

/**
 * What the team's agents cost on `day` (a local `YYYY-MM-DD`) that the daily budget counts: by default every turn (what the user typed too);
 * with `counts: 'autonomous'` only the turns nobody asked for (schedule, event, plugin restart). Each turn once. Turns before `since` (when the team became
 * always-on) are not the always-on team's and are left out. A turn the provider put no price on adds nothing (see `spendOf`: the
 * total is then a lower bound).
 */
export function spentOn(metricsText: string, day: string, since?: string, counts: BudgetCounts = DEFAULT_BUDGET_COUNTS): number {
  return countedUsd(spendOf(metricsText, { day, ...(since ? { since } : {}) }), counts);
}

interface ScheduleRow { id: string; name?: string; target?: string; status?: string }

/**
 * Whether a schedule is the team's: it targets one of the team's agents (`paseo schedule ls` shows `agent:<first characters of the
 * id>`), or its name begins `aoo-<first 8 characters of the team id>` or `aoo-<the team's name, slugged>`.
 */
export function belongsTo(team: Team, schedule: ScheduleRow): boolean {
  const target = /^agent:([0-9a-f-]{6,})$/i.exec(schedule.target ?? '')?.[1];
  const agents = [team.orchestrator?.agentId, ...team.members.map(m => m.agentId)].filter((id): id is string => Boolean(id));
  if (target && agents.some(id => id.startsWith(target))) return true;
  const name = (schedule.name ?? '').toLowerCase();
  return name.startsWith(`aoo-${team.id.slice(0, 8)}`) || name.startsWith(`aoo-${slugify(team.name)}`);
}

export interface BudgetDeps {
  teller: Pick<Teller, 'tell'>;
  store: TeamStore;
  exec?: Exec;
  /** The `paseo` program (default: `paseo` on the PATH, or in the usual install folders). */
  paseo?: string;
  /** Pauses or resumes a schedule through the daemon: the `paseo schedule pause|resume` command refuses a schedule that targets an existing agent ("Schedule not found"), so the guard falls back to this. Default: the daemon at `$PASEO_URL` or `ws://127.0.0.1:6767/ws`. */
  daemonSchedule?: (verb: 'pause' | 'resume', id: string) => Promise<void>;
  /** Takes in the charges of compactions that ended unfinished and kept using the model, before the day's spend is read (Metrics.settleLate). */
  settle?: (teamId: string) => Promise<void>;
  now?: () => number;
  log?: (message: string) => void;
}

export type BudgetOutcome =
  | { team: string; action: 'ok'; spentUsd: number; capUsd: number }
  | { team: string; action: 'paused'; spentUsd: number; capUsd: number; paused: string[] }
  | { team: string; action: 'still-paused'; spentUsd: number; capUsd: number; paused: string[] }
  | { team: string; action: 'resumed'; spentUsd: number; capUsd: number; resumed: string[] }
  | { team: string; action: 'error'; error: string };

const usd = (value: number) => `$${value.toFixed(2)}`;
const plural = (n: number) => `${n} schedule${n === 1 ? '' : 's'}`;

/** `schedule/pause` or `schedule/resume` on the daemon itself, which (unlike the CLI) accepts schedules that target an existing agent. */
export async function scheduleOverDaemon(verb: 'pause' | 'resume', id: string, url = process.env.PASEO_URL ?? 'ws://127.0.0.1:6767/ws'): Promise<void> {
  const client = await connectDaemonClient(url);
  try {
    const reply = await withDeadline(() => verb === 'pause' ? client.schedulePause({ id }) : client.scheduleResume({ id }), callTimeoutMs('call'), `schedule ${verb}`, url);
    if (reply.error || !reply.schedule) throw new Error(reply.error ?? `schedule ${verb} answered nothing`);
  } finally {
    await closeQuietly(() => client.close());
  }
}

export class BudgetGuard {
  constructor(private readonly deps: BudgetDeps) {}

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  private async paseo(args: string[]): Promise<{ ok: boolean; stdout: string; stderr: string }> {
    const result = await (this.deps.exec ?? runCommand)(this.deps.paseo ?? findProgram('paseo') ?? 'paseo', args, { timeoutMs: EXEC_MS });
    return { ok: result.code === 0 && !result.timedOut, stdout: result.stdout, stderr: result.stderr };
  }

  /** The CLI first (it knows new-agent schedules); a schedule that targets an agent is refused by it, so the daemon is asked directly. */
  private async control(verb: 'pause' | 'resume', id: string): Promise<{ ok: boolean; error: string }> {
    const result = await this.paseo(['schedule', verb, id]);
    if (result.ok) return { ok: true, error: '' };
    try {
      await (this.deps.daemonSchedule ?? scheduleOverDaemon)(verb, id);
      return { ok: true, error: '' };
    } catch (error) {
      return { ok: false, error: `${result.stderr.trim()} / ${(error as Error).message}`.slice(0, 300) };
    }
  }

  /** The day's money as the note says it: the split by what started the turns, and that it is a lower bound when some turns have no price. */
  private spendNote(team: Team, day: string): string {
    let text = '';
    try { text = readFileSync(join(this.deps.store.folder(team.id), METRICS_FILE), 'utf8'); } catch { /* no journal */ }
    return describeSpend(spendOf(text, { day, ...(team.alwaysOn?.since ? { since: team.alwaysOn.since } : {}) }));
  }

  private statePath(team: Team): string {
    return join(this.deps.store.folder(team.id), BUDGET_FILE);
  }

  readState(team: Team): BudgetState | undefined {
    try {
      const s = JSON.parse(readFileSync(this.statePath(team), 'utf8')) as Partial<BudgetState>;
      if (typeof s.day !== 'string' || !Array.isArray(s.scheduleIds)) return undefined;
      return { day: s.day, pausedAt: s.pausedAt ?? '', by: s.by === 'user' ? 'user' : 'budget', spentUsd: s.spentUsd ?? 0, capUsd: s.capUsd ?? 0, scheduleIds: s.scheduleIds.filter((id): id is string => typeof id === 'string'), ...(typeof s.overriddenDay === 'string' ? { overriddenDay: s.overriddenDay } : {}), ...(s.told === false ? { told: false } : {}) };
    } catch {
      return undefined;
    }
  }

  private writeState(team: Team, state: BudgetState): void {
    writeFileAtomic(this.statePath(team), JSON.stringify(state, null, 2) + '\n');
  }

  private async schedules(): Promise<ScheduleRow[]> {
    const result = await this.paseo(['schedule', 'ls', '--all', '--json']);
    if (!result.ok) throw new Error(`paseo schedule ls failed: ${result.stderr.trim().slice(0, 200)}`);
    const rows = JSON.parse(result.stdout) as unknown;
    if (!Array.isArray(rows)) throw new Error('paseo schedule ls --json did not answer a list');
    return rows.filter((row): row is ScheduleRow => typeof (row as ScheduleRow)?.id === 'string');
  }

  /** One pass over every always-on team, ended ones excluded. A failure in one team is its own outcome and stops no other. */
  async run(): Promise<BudgetOutcome[]> {
    const outcomes: BudgetOutcome[] = [];
    for (const team of listAlwaysOnTeams(this.deps.store)) {
      try {
        outcomes.push(await this.check(team));
      } catch (error) {
        this.deps.log?.(`budget guard: ${team.name}: ${(error as Error).message}`);
        outcomes.push({ team: team.id, action: 'error', error: (error as Error).message });
      }
    }
    return outcomes;
  }

  async check(team: Team): Promise<BudgetOutcome> {
    const capUsd = dailyBudgetOf(team);
    const day = localDay(this.now());
    await this.deps.settle?.(team.id).catch(error => this.deps.log?.(`budget guard: ${team.name}: late compaction charges could not be read (${(error as Error).message})`));
    let metrics = '';
    try { metrics = readFileSync(join(this.deps.store.folder(team.id), METRICS_FILE), 'utf8'); } catch { /* no journal yet: nothing spent */ }
    const spentUsd = spentOn(metrics, day, team.alwaysOn?.since, budgetCountsOf(team));
    const state = this.readState(team);
    const base = { team: team.id, spentUsd, capUsd };

    if (isPaused(team)) {
      const by = team.alwaysOn?.pausedBy === 'budget' ? 'budget' : 'user';
      // A day after the budget paused it, the budget pause is over: resume the schedules and the team, then judge today afresh.
      if (by === 'budget' && state && state.day !== day) {
        const resumed = await this.resumeSchedules(team, state);
        if (state.scheduleIds.length > resumed.length) return { ...base, action: 'still-paused', paused: state.scheduleIds.filter(id => !resumed.includes(id)) };
        resumeAlwaysOn(this.deps.store, team.id);
        rmSync(this.statePath(team), { force: true });
        if (resumed.length) {
          await this.deps.teller.tell({ team: team.id, name: team.name, kind: 'budget', title: 'New day: resumed after the daily budget', text: `${plural(resumed.length)} paused by the daily budget on ${state.day} (${usd(state.spentUsd)} of ${usd(state.capUsd)}) resumed.` });
        }
        const fresh = this.deps.store.get(team.id);
        if (fresh && spentUsd >= capUsd) return this.pauseForBudget(fresh, base, day);
        return { ...base, action: 'resumed', resumed };
      }
      const { ids, told } = await this.holdPause(team, state, by, day, base);
      return told ? { ...base, action: 'paused', paused: ids } : { ...base, action: 'still-paused', paused: ids };
    }

    // Not paused. Schedules the guard paused for an earlier pause are resumed: the user resumed the team.
    if (state && (state.scheduleIds.length || state.overriddenDay)) {
      if (state.scheduleIds.length) {
        const resumed = await this.resumeSchedules(team, state);
        const kept = state.scheduleIds.filter(id => !resumed.includes(id));
        const overridden = state.by === 'budget' && state.day === day ? day : state.overriddenDay;
        if (kept.length || overridden === day) this.writeState(team, { ...state, scheduleIds: kept, ...(overridden ? { overriddenDay: overridden } : {}) });
        else rmSync(this.statePath(team), { force: true });
        if (spentUsd < capUsd || overridden === day) return resumed.length ? { ...base, action: 'resumed', resumed } : { ...base, action: 'ok' };
      } else if (state.overriddenDay !== day) {
        rmSync(this.statePath(team), { force: true });
      }
    }

    if (spentUsd < capUsd) return { ...base, action: 'ok' };
    if (this.readState(team)?.overriddenDay === day) return { ...base, action: 'ok' };
    return this.pauseForBudget(team, base, day);
  }

  /** Over the budget: pause the team, then its schedules, and tell the inbox. The team is paused first: a crash after that is finished by the next pass, which tells too. */
  private async pauseForBudget(team: Team, base: { team: string; spentUsd: number; capUsd: number }, day: string): Promise<BudgetOutcome> {
    const reason = `daily budget: ${usd(base.spentUsd)} of ${usd(base.capUsd)}${budgetCountsOf(team) === 'all' ? '' : ' (autonomous turns)'}`;
    const paused = pauseAlwaysOn(this.deps.store, team.id, { by: 'budget', reason, now: new Date(this.now()) });
    const { ids } = await this.holdPause(paused, undefined, 'budget', day, base);
    return { ...base, action: 'paused', paused: ids };
  }

  /**
   * Keeps the paused team's schedules paused and, for a budget pause, tells the inbox once: the state is written (untold) before the
   * schedules are asked for, so a pass that failed half way is finished, and told, by the next one, and a pass after that tells nothing.
   */
  private async holdPause(team: Team, state: BudgetState | undefined, by: 'user' | 'budget', day: string, base: { spentUsd: number; capUsd: number }): Promise<{ ids: string[]; told: boolean }> {
    let current = state;
    if (!current) {
      const pausedAt = team.alwaysOn?.pausedAt || new Date(this.now()).toISOString();
      current = { day: team.alwaysOn?.pausedAt ? localDay(Date.parse(team.alwaysOn.pausedAt)) : day, pausedAt, by, spentUsd: base.spentUsd, capUsd: base.capUsd, scheduleIds: [], ...(by === 'budget' ? { told: false } : {}) };
      this.writeState(team, current);
    }
    const ids = await this.pauseSchedules(team, current);
    if (by !== 'budget' || current.told !== false) return { ids, told: false };
    await this.deps.teller.tell({
      team: team.id,
      name: team.name,
      kind: 'budget',
      title: `Daily budget reached: ${usd(current.spentUsd)} of ${usd(current.capUsd)}`,
      text: `${this.spendNote(team, current.day)}. The budget counts ${budgetCountsOf(team) === 'all' ? 'every turn' : 'only autonomous turns (schedule, event, restart), not what you asked for'}. `
        + (ids.length
        ? `Paused ${team.name} and ${plural(ids.length)} (${ids.join(', ')}). It resumes tomorrow; resume sooner with agent-teams aoo resume ${team.name}.`
        : `Paused ${team.name}. It has no active schedule to pause; events from PR subscriptions still wake it. It resumes tomorrow, or sooner with agent-teams aoo resume ${team.name}.`),
    });
    const { told: _told, ...rest } = this.readState(team) ?? current;
    this.writeState(team, rest);
    return { ids, told: true };
  }

  /** Pauses the team's active schedules that are not paused yet, and keeps the list in budget.json. Returns all the ids the guard holds paused. */
  private async pauseSchedules(team: Team, state: BudgetState): Promise<string[]> {
    const held = new Set(state.scheduleIds);
    const rows = (await this.schedules()).filter(row => belongsTo(team, row) && row.status === 'active' && !held.has(row.id));
    const added: string[] = [];
    for (const row of rows) {
      const result = await this.control('pause', row.id);
      if (result.ok) added.push(row.id);
      else this.deps.log?.(`budget guard: could not pause schedule ${row.id}: ${result.error}`);
    }
    const ids = [...held, ...added];
    if (added.length) this.writeState(team, { ...state, scheduleIds: ids });
    return ids;
  }

  /** Resumes what the guard paused. A schedule that is gone or no longer paused counts as done; one that cannot be resumed is left for the next pass. Returns the ids that are done. */
  private async resumeSchedules(team: Team, state: BudgetState): Promise<string[]> {
    const done: string[] = [];
    let paused: Set<string> | undefined;
    try { paused = new Set((await this.schedules()).filter(row => row.status === 'paused').map(row => row.id)); } catch { paused = undefined; }
    for (const id of state.scheduleIds) {
      if (paused && !paused.has(id)) { done.push(id); continue; }
      const result = await this.control('resume', id);
      if (result.ok) done.push(id);
      else this.deps.log?.(`budget guard: could not resume schedule ${id} of ${team.name}: ${result.error}`);
    }
    return done;
  }
}
