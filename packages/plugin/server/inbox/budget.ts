// The daily budget guard of an always-on team. It sums the cost the team's journal (metrics.jsonl) records for today (the local
// calendar day), and at `dailyBudget` pauses the team's Paseo schedules and heartbeats, writes an inbox entry and notes in the team's
// folder (budget.json) which ones it paused. On a later day it resumes exactly those, and tells the inbox. It only pauses and
// resumes: a schedule is never deleted or edited, and one the user paused is never resumed.
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { type Exec, runCommand } from '../autostart/exec';
import type { Team } from '../model/types';
import { slugify, writeFileAtomic } from '../shared';
import { alwaysOnOf } from './alwaysOn';
import { findProgram } from './which';
import type { Teller } from './tell';

const BUDGET_FILE = 'budget.json';
const METRICS_FILE = 'metrics.jsonl';
const EXEC_MS = 30_000;

export interface BudgetState {
  /** The local day the schedules were paused on (YYYY-MM-DD). */
  day: string;
  pausedAt: string;
  spentUsd: number;
  capUsd: number;
  /** The schedules this guard paused: the ones it resumes. */
  scheduleIds: string[];
}

/** `YYYY-MM-DD` in the local time zone. */
export function localDay(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/**
 * What the team's agents cost on `day` (a local `YYYY-MM-DD`): the `tokens.cost` of each turn the journal records that began that
 * day, each turn counted once. A turn with no tokens (a provider that is not measured) adds nothing, so this is a lower bound.
 */
export function spentOn(metricsText: string, day: string): number {
  const seen = new Set<string>();
  let usd = 0;
  for (const line of metricsText.split('\n')) {
    if (!line.includes('"turn"')) continue;
    let record: { k?: string; key?: string; at?: string; tokens?: { cost?: unknown } };
    try { record = JSON.parse(line); } catch { continue; }
    if (record?.k !== 'turn' || typeof record.key !== 'string' || typeof record.at !== 'string' || seen.has(record.key)) continue;
    seen.add(record.key);
    const at = Date.parse(record.at);
    const cost = record.tokens?.cost;
    if (Number.isFinite(at) && localDay(at) === day && typeof cost === 'number' && Number.isFinite(cost) && cost > 0) usd += cost;
  }
  return usd;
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
  teams: { list(): Team[]; folder(id: string): string };
  exec?: Exec;
  /** The `paseo` program (default: `paseo` on the PATH). */
  paseo?: string;
  now?: () => number;
  log?: (message: string) => void;
}

export type BudgetOutcome =
  | { team: string; action: 'ok'; spentUsd: number; capUsd: number }
  | { team: string; action: 'paused'; spentUsd: number; capUsd: number; paused: string[] }
  | { team: string; action: 'still-paused'; spentUsd: number; capUsd: number; paused: string[] }
  | { team: string; action: 'resumed'; resumed: string[]; spentUsd: number; capUsd: number }
  | { team: string; action: 'error'; error: string };

const usd = (value: number) => `$${value.toFixed(2)}`;

export class BudgetGuard {
  constructor(private readonly deps: BudgetDeps) {}

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  private async paseo(args: string[]): Promise<{ ok: boolean; stdout: string; stderr: string }> {
    const result = await (this.deps.exec ?? runCommand)(this.deps.paseo ?? findProgram('paseo') ?? 'paseo', args, { timeoutMs: EXEC_MS });
    return { ok: result.code === 0 && !result.timedOut, stdout: result.stdout, stderr: result.stderr };
  }

  private statePath(team: Team): string {
    return join(this.deps.teams.folder(team.id), BUDGET_FILE);
  }

  readState(team: Team): BudgetState | undefined {
    try {
      const state = JSON.parse(readFileSync(this.statePath(team), 'utf8')) as Partial<BudgetState>;
      return typeof state.day === 'string' && Array.isArray(state.scheduleIds) ? { day: state.day, pausedAt: state.pausedAt ?? '', spentUsd: state.spentUsd ?? 0, capUsd: state.capUsd ?? 0, scheduleIds: state.scheduleIds.filter((id): id is string => typeof id === 'string') } : undefined;
    } catch {
      return undefined;
    }
  }

  private async schedules(): Promise<ScheduleRow[]> {
    const result = await this.paseo(['schedule', 'ls', '--all', '--json']);
    if (!result.ok) throw new Error(`paseo schedule ls failed: ${result.stderr.trim().slice(0, 200)}`);
    const rows = JSON.parse(result.stdout) as unknown;
    if (!Array.isArray(rows)) throw new Error('paseo schedule ls --json did not answer a list');
    return rows.filter((row): row is ScheduleRow => typeof (row as ScheduleRow)?.id === 'string');
  }

  /** One pass over every always-on team. A failure in one team is its own outcome and stops no other. */
  async run(): Promise<BudgetOutcome[]> {
    const outcomes: BudgetOutcome[] = [];
    for (const team of this.deps.teams.list()) {
      if (team.endedAt || !alwaysOnOf(team).alwaysOn) continue;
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
    const capUsd = alwaysOnOf(team).dailyBudget;
    const day = localDay(this.now());
    let metrics = '';
    try { metrics = readFileSync(join(this.deps.teams.folder(team.id), METRICS_FILE), 'utf8'); } catch { /* no journal yet: nothing spent */ }
    const spentUsd = spentOn(metrics, day);
    let state = this.readState(team);

    let resumed: string[] = [];
    if (state && state.day !== day) {
      resumed = await this.resume(team, state);
      state = this.readState(team);
    }

    if (spentUsd < capUsd) return resumed.length ? { team: team.id, action: 'resumed', resumed, spentUsd, capUsd } : { team: team.id, action: 'ok', spentUsd, capUsd };

    const rows = (await this.schedules()).filter(row => belongsTo(team, row));
    const already = new Set(state?.scheduleIds ?? []);
    const toPause = rows.filter(row => row.status === 'active' && !already.has(row.id));
    const paused: string[] = [];
    for (const row of toPause) {
      const result = await this.paseo(['schedule', 'pause', row.id]);
      if (result.ok) paused.push(row.id);
      else this.deps.log?.(`budget guard: could not pause schedule ${row.id}: ${result.stderr.trim().slice(0, 200)}`);
    }
    const scheduleIds = [...already, ...paused];
    if (state && paused.length === 0) return { team: team.id, action: 'still-paused', spentUsd, capUsd, paused: scheduleIds };

    const next: BudgetState = { day, pausedAt: state?.pausedAt || new Date(this.now()).toISOString(), spentUsd, capUsd, scheduleIds };
    writeFileAtomic(this.statePath(team), JSON.stringify(next, null, 2) + '\n');
    await this.deps.teller.tell({
      team: team.id,
      name: team.name,
      kind: 'budget',
      title: `Daily budget reached: ${usd(spentUsd)} of ${usd(capUsd)}`,
      summary: paused.length
        ? `${paused.length} schedule${paused.length === 1 ? '' : 's'} paused (${paused.join(', ')}). They resume tomorrow; resume sooner with paseo schedule resume <id>.`
        : `No active schedule of this team to pause. Events from PR subscriptions still wake it.`,
    });
    return { team: team.id, action: 'paused', spentUsd, capUsd, paused };
  }

  /** Resumes what the guard paused on an earlier day, and forgets it. A schedule that cannot be resumed stays on the list for the next pass. */
  private async resume(team: Team, state: BudgetState): Promise<string[]> {
    const resumed: string[] = [];
    const kept: string[] = [];
    let known: Set<string> | undefined;
    try { known = new Set((await this.schedules()).filter(row => row.status === 'paused').map(row => row.id)); } catch { known = undefined; }
    for (const id of state.scheduleIds) {
      // Gone (deleted by the user) or no longer paused (the user resumed it): nothing to do.
      if (known && !known.has(id)) continue;
      const result = await this.paseo(['schedule', 'resume', id]);
      if (result.ok) resumed.push(id);
      else kept.push(id);
    }
    if (kept.length) writeFileAtomic(this.statePath(team), JSON.stringify({ ...state, scheduleIds: kept }, null, 2) + '\n');
    else rmSync(this.statePath(team), { force: true });
    if (resumed.length) {
      await this.deps.teller.tell({
        team: team.id,
        name: team.name,
        kind: 'budget',
        title: 'New day: schedules resumed',
        summary: `${resumed.length} schedule${resumed.length === 1 ? '' : 's'} paused by the daily budget on ${state.day} (${usd(state.spentUsd)} of ${usd(state.capUsd)}) ${kept.length ? 'resumed; ' + kept.length + ' could not be, retried at the next check' : 'resumed'}.`,
      });
    }
    return resumed;
  }
}
