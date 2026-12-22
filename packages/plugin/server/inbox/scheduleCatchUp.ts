// What happens to an always-on team's scheduled runs while its orchestrator was offline (G7 C13). Paseo itself fires a schedule that came due
// while the daemon was down exactly once and moves the next run past now, so many missed slots are already one run, and none missed is none.
// What Paseo does not do, and this pass does:
//   - a run that failed because the orchestrator could not take it (it was busy, closed, or the daemon restarted in the middle) is not tried
//     again: the next slot is the only chance. The runs that failed for that reason (isMissedRun) since the last success are all one missed run:
//     it is run once, when the orchestrator is up, and the runs dropped are not run again;
//   - a schedule that targets an orchestrator that was archived or replaced is completed by Paseo for good. This pass keeps a copy of the
//     team's schedules (schedule-catchup.json in the team's folder) and, when the orchestrator is back and one of them was completed for that
//     reason, creates it again on the current orchestrator, and runs it once if a slot was missed meanwhile.
// A schedule the user paused, deleted or let finish (its run limit, its expiry) is never touched, and a paused team is skipped.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseCronExpression } from '@getpaseo/protocol/schedule/cron-expression';
import { callTimeoutMs, closeQuietly, connectDaemonClient, withDeadline } from '../adopt/connect';
import { type Exec, runCommand } from '../autostart/exec';
import type { Team } from '../model/types';
import { writeFileAtomic } from '../shared';
import { isPaused, listAlwaysOnTeams } from '../team/alwaysOn';
import type { TeamStore } from '../team/store';
import { findProgram } from './which';

export const CATCH_UP_FILE = 'schedule-catchup.json';
const MINUTE_MS = 60_000;
/** How far back a missed slot is looked for: a team offline for longer than this still gets its one run if any slot fell in the last two weeks. */
const LOOKBACK_MS = 14 * 24 * 3600_000;

export type Cadence = { type: 'cron'; expression: string; timezone?: string } | { type: 'every'; everyMs: number };

export interface ScheduleRun {
  id: string;
  scheduledFor: string;
  startedAt: string;
  status: 'running' | 'succeeded' | 'failed';
  error?: string | null;
}

export interface ScheduleRecord {
  id: string;
  name: string | null;
  prompt: string;
  cadence: Cadence;
  target: { type: string; agentId?: string };
  status: 'active' | 'paused' | 'completed';
  updatedAt: string;
  expiresAt: string | null;
  maxRuns: number | null;
  runs: ScheduleRun[];
}

export interface ScheduleApi {
  list(): Promise<ScheduleRecord[]>;
  create(input: { name: string | null; prompt: string; cadence: { type: 'cron'; expression: string; timezone?: string }; agentId: string }): Promise<ScheduleRecord>;
  runOnce(id: string): Promise<void>;
}

/** The minutes of `[afterMs, nowMs]` as local fields in `timeZone` (UTC when a cron cadence names none, as Paseo reads it). */
function localFields(timeZone: string): (ms: number) => { month: number; day: number; weekday: number; hour: number; minute: number } {
  const format = new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', weekday: 'short' });
  const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  return ms => {
    const part = Object.fromEntries(format.formatToParts(new Date(ms)).map(p => [p.type, p.value]));
    return { month: Number(part.month), day: Number(part.day), weekday: days.indexOf(String(part.weekday)), hour: Number(part.hour) % 24, minute: Number(part.minute) };
  };
}

/** Whether the cadence had a slot after `afterMs` and at or before `nowMs` (looking back at most two weeks): a slot that was due while nobody could take it. */
export function hasSlotBetween(cadence: Cadence, afterMs: number, nowMs: number): boolean {
  if (nowMs <= afterMs) return false;
  if (cadence.type === 'every') return afterMs + cadence.everyMs <= nowMs;
  const cron = parseCronExpression(cadence.expression);
  const fields = localFields(cadence.timezone ?? 'UTC');
  const wildcardDay = cron.dayOfMonth.isWildcard || cron.dayOfWeek.isWildcard;
  for (let minute = (Math.floor(Math.max(afterMs, nowMs - LOOKBACK_MS) / MINUTE_MS) + 1) * MINUTE_MS; minute <= nowMs; minute += MINUTE_MS) {
    const at = fields(minute);
    const dayOfMonth = cron.dayOfMonth.matches(at.day);
    const dayOfWeek = cron.dayOfWeek.matches(at.weekday);
    if (cron.minute.matches(at.minute) && cron.hour.matches(at.hour) && cron.month.matches(at.month) && (wildcardDay ? dayOfMonth && dayOfWeek : dayOfMonth || dayOfWeek)) return true;
  }
  return false;
}

interface Entry {
  id: string;
  name: string | null;
  prompt: string;
  cadence: Cadence;
  /** `orchestrator`, or the label of the member the schedule targets. */
  role: string;
  /** When the schedule was first seen; the reference for a slot missed before any run succeeded. */
  seenAt: string;
  /** The start of the last run seen to succeed. */
  okAt?: string;
  /** Everything before this has been dealt with (a failed run caught up on, or a re-creation): only later failures count. */
  handledAt?: string;
}

export type CatchUpOutcome =
  | { team: string; action: 'ok' }
  | { team: string; action: 'offline'; role: string }
  | { team: string; action: 'ran-missed'; schedule: string; failed: number }
  | { team: string; action: 'recreated'; schedule: string; ran: boolean }
  | { team: string; action: 'error'; error: string };

export interface CatchUpDeps {
  store: TeamStore;
  api?: ScheduleApi;
  /** Whether Paseo has the agent up (idle or running), as the watchdog asks it. Default: `paseo agent inspect`. */
  agentUp?: (agentId: string) => Promise<boolean>;
  exec?: Exec;
  paseo?: string;
  now?: () => number;
  log?: (message: string) => void;
}

const RUN_ONCE_WAIT_MS = 15_000;

/** The daemon's schedule calls. A `run-once` that is still running when the wait ends has been taken: the daemon answers it when the turn ends. */
export function daemonScheduleApi(url = process.env.PASEO_URL ?? 'ws://127.0.0.1:6767/ws'): ScheduleApi {
  const call = async <T>(what: string, work: (client: Awaited<ReturnType<typeof connectDaemonClient>>) => Promise<T>, wait = callTimeoutMs('call')): Promise<T> => {
    const client = await connectDaemonClient(url);
    try {
      return await withDeadline(() => work(client), wait, what, url);
    } finally {
      await closeQuietly(() => client.close());
    }
  };
  const record = (value: unknown): ScheduleRecord => value as ScheduleRecord;
  return {
    async list() {
      return call('schedule list', async client => {
        const listed = await client.scheduleList();
        const rows = ((listed as { schedules?: { id: string }[] }).schedules ?? []);
        return Promise.all(rows.map(async row => record(((await client.scheduleInspect({ id: row.id })) as { schedule?: unknown }).schedule ?? row)));
      }, callTimeoutMs('import'));
    },
    async create(input) {
      return call('schedule create', async client => {
        const reply = await client.scheduleCreate({ name: input.name, prompt: input.prompt, cadence: input.cadence, target: { type: 'agent', agentId: input.agentId }, runOnCreate: false });
        if (!reply.schedule) throw new Error(reply.error ?? 'schedule create answered nothing');
        return record(reply.schedule);
      });
    },
    async runOnce(id) {
      try {
        await call('schedule run-once', async client => {
          const reply = await client.scheduleRunOnce({ id });
          if (reply.error) throw new Error(reply.error);
        }, RUN_ONCE_WAIT_MS);
      } catch (error) {
        if ((error as Error).name !== 'DaemonTimeoutError') throw error;
      }
    },
  };
}

/** A run Paseo failed because the orchestrator could not take it then (it was busy with a turn, or the daemon restarted in the middle): the run is lost, not the agent's work. Other failures (a turn that errored, a permission wait) are not missed runs, and running them again would only fail again. */
export const isMissedRun = (run: ScheduleRun): boolean => run.status === 'failed' && /already has an active run|daemon restarted/i.test(run.error ?? '');

const lastSuccess = (runs: ScheduleRun[]): number | undefined => {
  const times = runs.filter(run => run.status === 'succeeded').map(run => Date.parse(run.startedAt));
  return times.length ? Math.max(...times) : undefined;
};

export class ScheduleCatchUp {
  constructor(private readonly deps: CatchUpDeps) {}

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  private get api(): ScheduleApi {
    return this.deps.api ?? daemonScheduleApi();
  }

  private statePath(team: Team): string {
    return join(this.deps.store.folder(team.id), CATCH_UP_FILE);
  }

  private read(team: Team): Entry[] {
    try {
      const parsed = JSON.parse(readFileSync(this.statePath(team), 'utf8')) as { schedules?: Entry[] };
      return (parsed.schedules ?? []).filter(entry => typeof entry?.id === 'string' && entry.cadence && typeof entry.prompt === 'string');
    } catch {
      return [];
    }
  }

  private write(team: Team, entries: Entry[]): void {
    const text = `${JSON.stringify({ schedules: entries }, null, 2)}\n`;
    let before: string | undefined;
    try { before = readFileSync(this.statePath(team), 'utf8'); } catch { /* none yet */ }
    if (before === text || (before === undefined && !entries.length)) return;
    writeFileAtomic(this.statePath(team), text);
  }

  private async up(agentId: string): Promise<boolean> {
    if (this.deps.agentUp) return this.deps.agentUp(agentId);
    const result = await (this.deps.exec ?? runCommand)(this.deps.paseo ?? findProgram('paseo') ?? 'paseo', ['agent', 'inspect', agentId, '--json'], { timeoutMs: 20_000 });
    if (result.code !== 0 || result.timedOut) return false;
    try {
      const parsed = JSON.parse(result.stdout) as { Status?: string; status?: string; Archived?: boolean; archived?: boolean };
      if (parsed.Archived === true || parsed.archived === true) return false;
      return ['idle', 'running'].includes((parsed.Status ?? parsed.status ?? '').toLowerCase());
    } catch {
      return false;
    }
  }

  /** One pass over every always-on team that is not paused. A failure in one team is its own outcome and stops no other. */
  async run(): Promise<CatchUpOutcome[]> {
    const outcomes: CatchUpOutcome[] = [];
    for (const team of listAlwaysOnTeams(this.deps.store)) {
      if (isPaused(team) || !team.orchestrator?.agentId) continue;
      try {
        outcomes.push(...(await this.check(team)));
      } catch (error) {
        this.deps.log?.(`schedule catch-up: ${team.name}: ${(error as Error).message}`);
        outcomes.push({ team: team.id, action: 'error', error: (error as Error).message });
      }
    }
    return outcomes;
  }

  async check(team: Team): Promise<CatchUpOutcome[]> {
    const now = this.now();
    const agents = new Map<string, string>([[team.orchestrator!.agentId, 'orchestrator'], ...team.members.filter(m => m.agentId).map(m => [m.agentId, m.label] as [string, string])]);
    const roles = new Map([...agents].map(([id, role]) => [role, id]));
    const all = await this.api.list();
    const byId = new Map(all.map(schedule => [schedule.id, schedule]));
    const entries = new Map(this.read(team).map(entry => [entry.id, entry]));
    const outcomes: CatchUpOutcome[] = [];

    const live = all.filter(s => s.target.type === 'agent' && s.target.agentId && agents.has(s.target.agentId) && s.status !== 'completed');
    for (const schedule of live) {
      const role = agents.get(schedule.target.agentId!)!;
      const ok = lastSuccess(schedule.runs);
      const known = entries.get(schedule.id);
      const entry: Entry = { id: schedule.id, name: schedule.name, prompt: schedule.prompt, cadence: schedule.cadence, role, seenAt: known?.seenAt ?? new Date(now).toISOString(), ...(known?.handledAt ? { handledAt: known.handledAt } : {}) };
      const okAt = Math.max(ok ?? 0, known?.okAt ? Date.parse(known.okAt) : 0);
      if (okAt) entry.okAt = new Date(okAt).toISOString();
      entries.set(schedule.id, entry);
      if (schedule.status !== 'active') continue;
      const since = Math.max(okAt, entry.handledAt ? Date.parse(entry.handledAt) : 0);
      const failed = schedule.runs.filter(run => isMissedRun(run) && Date.parse(run.startedAt) > since);
      if (!failed.length) continue;
      if (!(await this.up(schedule.target.agentId!))) { outcomes.push({ team: team.id, action: 'offline', role }); continue; }
      await this.api.runOnce(schedule.id);
      entry.handledAt = new Date(this.now()).toISOString();
      this.deps.log?.(`schedule catch-up: ${team.name}: ${failed.length} missed run${failed.length === 1 ? '' : 's'} of "${schedule.name ?? schedule.id}" became one run`);
      outcomes.push({ team: team.id, action: 'ran-missed', schedule: schedule.id, failed: failed.length });
    }

    for (const entry of [...entries.values()]) {
      if (live.some(s => s.id === entry.id)) continue;
      const gone = byId.get(entry.id);
      if (!gone || gone.status !== 'completed' || this.finished(gone)) { entries.delete(entry.id); continue; }
      const replacedBy = live.find(s => s.name && s.name === entry.name && agents.get(s.target.agentId!) === entry.role);
      const agentId = roles.get(entry.role);
      if (replacedBy || !agentId || entry.cadence.type !== 'cron') { entries.delete(entry.id); continue; }
      if (!(await this.up(agentId))) { outcomes.push({ team: team.id, action: 'offline', role: entry.role }); continue; }
      const created = await this.api.create({ name: entry.name, prompt: entry.prompt, cadence: entry.cadence, agentId });
      const okAt = Math.max(lastSuccess(gone.runs) ?? 0, entry.okAt ? Date.parse(entry.okAt) : 0);
      const missed = hasSlotBetween(entry.cadence, okAt || Date.parse(entry.seenAt), now);
      entries.delete(entry.id);
      const renewed: Entry = { ...entry, id: created.id, ...(okAt ? { okAt: new Date(okAt).toISOString() } : {}), handledAt: new Date(now).toISOString() };
      entries.set(created.id, renewed);
      this.write(team, [...entries.values()]);
      if (missed) {
        await this.api.runOnce(created.id);
        renewed.handledAt = new Date(this.now()).toISOString();
      }
      this.deps.log?.(`schedule catch-up: ${team.name}: "${entry.name ?? entry.id}" was completed with its agent; created again on the ${entry.role}${missed ? ' and run once for the runs missed meanwhile' : ''}`);
      outcomes.push({ team: team.id, action: 'recreated', schedule: created.id, ran: missed });
    }

    this.write(team, [...entries.values()]);
    return outcomes.length ? outcomes : [{ team: team.id, action: 'ok' }];
  }

  /** Completed because its run limit or its expiry came, which is its end and not the loss of its agent. */
  private finished(schedule: ScheduleRecord): boolean {
    if (schedule.maxRuns !== null && schedule.runs.filter(run => run.status !== 'running').length >= schedule.maxRuns) return true;
    return schedule.expiresAt !== null && Date.parse(schedule.expiresAt) <= Date.parse(schedule.updatedAt);
  }
}
