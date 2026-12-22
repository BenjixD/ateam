// What happens to an always-on team's scheduled runs while its orchestrator was offline (G7 C13). Paseo itself fires a schedule that came due
// while the daemon was down exactly once and moves the next run past now, so many missed slots are already one run, and none missed is none.
// What Paseo does not do, and this pass does:
//   - a run that failed because the orchestrator could not take it (it was in a turn, or the daemon restarted in the middle) is not tried
//     again: the next slot is the only chance. The runs that failed for that reason (isMissedRun) since the schedule last succeeded are all one
//     missed run: it is run once, when the orchestrator is idle, and the runs dropped are not run again;
//   - a schedule that targets an orchestrator that was archived or replaced is completed by Paseo for good. This pass keeps a copy of the
//     team's schedules (schedule-catchup.json in the team's folder) and, when the orchestrator is replaced and one of them was completed with
//     the old one, creates it again on the current one (with what is left of its run limit and expiry), and runs it once if a slot was
//     missed meanwhile.
// A schedule the user paused, deleted or let finish (its run limit, its expiry) is never touched, and a paused team is skipped. A run asked
// for is written down before it is asked, and judged by the runs Paseo then records, never by the call's answer: what was not taken is asked
// again, what was taken is not.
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
const QUARTER_MS = 15 * MINUTE_MS;
/** How far back a missed slot is looked for: long enough for a monthly or a yearly-ish cadence that was missed once. */
const LOOKBACK_MS = 400 * 24 * 3600_000;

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
  create(input: { name: string | null; prompt: string; cadence: { type: 'cron'; expression: string; timezone?: string }; agentId: string; maxRuns?: number; expiresAt?: string }): Promise<ScheduleRecord>;
  runOnce(id: string): Promise<void>;
}

/** The minute's local fields in `timeZone` (UTC when a cron cadence names none, as Paseo reads it). */
function localFields(timeZone: string): (ms: number) => { month: number; day: number; weekday: number; hour: number; minute: number } {
  const format = new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', weekday: 'short' });
  const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  return ms => {
    const part = Object.fromEntries(format.formatToParts(new Date(ms)).map(p => [p.type, p.value]));
    return { month: Number(part.month), day: Number(part.day), weekday: days.indexOf(String(part.weekday)), hour: Number(part.hour) % 24, minute: Number(part.minute) };
  };
}

/** Whether the cadence had a slot after `afterMs` and at or before `nowMs` (looking back at most 400 days): a slot that was due while nobody ran it. */
export function hasSlotBetween(cadence: Cadence, afterMs: number, nowMs: number): boolean {
  if (nowMs <= afterMs) return false;
  if (cadence.type === 'every') return afterMs + cadence.everyMs <= nowMs;
  const cron = parseCronExpression(cadence.expression);
  const fields = localFields(cadence.timezone ?? 'UTC');
  const wildcardDay = cron.dayOfMonth.isWildcard || cron.dayOfWeek.isWildcard;
  const first = (Math.floor(Math.max(afterMs, nowMs - LOOKBACK_MS) / MINUTE_MS) + 1) * MINUTE_MS;
  // A quarter of an hour at a time (every zone's offset is a multiple of one) for the day and hour; the minutes only inside a quarter that matches.
  for (let block = Math.floor(first / QUARTER_MS) * QUARTER_MS; block <= nowMs; block += QUARTER_MS) {
    const at = fields(Math.max(block, first));
    const dayOfMonth = cron.dayOfMonth.matches(at.day);
    const dayOfWeek = cron.dayOfWeek.matches(at.weekday);
    if (!cron.month.matches(at.month) || !cron.hour.matches(at.hour) || !(wildcardDay ? dayOfMonth && dayOfWeek : dayOfMonth || dayOfWeek)) continue;
    for (let minute = Math.max(block, first); minute < block + QUARTER_MS && minute <= nowMs; minute += MINUTE_MS) if (cron.minute.matches(fields(minute).minute)) return true;
  }
  return false;
}

interface Pending {
  /** When the run was asked for, and which runs the schedule held then: what is new after it is what the ask made. */
  since: string;
  before: string[];
}

interface Entry {
  id: string;
  name: string | null;
  prompt: string;
  cadence: Cadence;
  /** `orchestrator`, or the label of the member the schedule targets. */
  role: string;
  /** The agent the schedule targeted when last seen alive: it is gone when the role has another agent now. */
  agentId: string;
  /** When the schedule was first seen; the reference for a slot missed before any run. */
  seenAt: string;
  /** The user's pause, as last seen: a paused schedule that is completed with its agent is not brought back. */
  paused?: boolean;
  /** The start of the last run seen to succeed. */
  okAt?: string;
  /** Everything before this has been dealt with (a failed run caught up on): only later failures count. */
  handledAt?: string;
  /** A run owed that has not been taken yet (a schedule created again after a slot was missed). */
  owed?: boolean;
  pending?: Pending;
}

export type CatchUpOutcome =
  | { team: string; action: 'ok' }
  | { team: string; action: 'offline'; role: string }
  | { team: string; action: 'busy'; role: string }
  | { team: string; action: 'ran-missed'; schedule: string; failed: number }
  | { team: string; action: 'recreated'; schedule: string; ran: boolean }
  | { team: string; action: 'error'; error: string };

export type AgentState = 'idle' | 'running' | 'down';

export interface CatchUpDeps {
  store: TeamStore;
  api?: ScheduleApi;
  /** What Paseo says about the agent (idle, in a turn, or not up), as the watchdog asks it. Default: `paseo agent inspect`. */
  agentState?: (agentId: string) => Promise<AgentState>;
  exec?: Exec;
  paseo?: string;
  now?: () => number;
  log?: (message: string) => void;
}

const RUN_ONCE_WAIT_MS = 15_000;

/** The daemon's schedule calls. A `run-once` that is still running when the wait ends is not an answer: the runs Paseo records say what became of it. */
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
        const reply = await client.scheduleCreate({
          name: input.name, prompt: input.prompt, cadence: input.cadence, target: { type: 'agent', agentId: input.agentId }, runOnCreate: false,
          ...(input.maxRuns ? { maxRuns: input.maxRuns } : {}), ...(input.expiresAt ? { expiresAt: input.expiresAt } : {}),
        });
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

const BUSY = /^Agent \S+ already has an active run$/;
const RESTARTED = /^Daemon restarted before the scheduled run completed$/;
const isBusyFailure = (run: ScheduleRun): boolean => run.status === 'failed' && BUSY.test(run.error ?? '');

/** A run Paseo failed because the orchestrator could not take it then (it was in a turn, or the daemon restarted in the middle): the run is lost, not the agent's work. Anything else (a turn that errored, a permission wait) is not a missed run, and asking for it again would only fail again. */
export const isMissedRun = (run: ScheduleRun): boolean => run.status === 'failed' && (BUSY.test(run.error ?? '') || RESTARTED.test(run.error ?? ''));

const lastSuccess = (runs: ScheduleRun[]): number | undefined => {
  const times = runs.filter(run => run.status === 'succeeded').map(run => Date.parse(run.startedAt));
  return times.length ? Math.max(...times) : undefined;
};

const done = (runs: ScheduleRun[]): number => runs.filter(run => run.status !== 'running').length;

export class ScheduleCatchUp {
  private passing = false;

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

  private async state(agentId: string): Promise<AgentState> {
    if (this.deps.agentState) return this.deps.agentState(agentId);
    const result = await (this.deps.exec ?? runCommand)(this.deps.paseo ?? findProgram('paseo') ?? 'paseo', ['agent', 'inspect', agentId, '--json'], { timeoutMs: 20_000 });
    if (result.code !== 0 || result.timedOut) return 'down';
    try {
      const parsed = JSON.parse(result.stdout) as { Status?: string; status?: string; Archived?: boolean; archived?: boolean };
      if (parsed.Archived === true || parsed.archived === true) return 'down';
      const status = (parsed.Status ?? parsed.status ?? '').toLowerCase();
      return status === 'idle' || status === 'running' ? status : 'down';
    } catch {
      return 'down';
    }
  }

  /** One pass over every always-on team that is not paused. A failure in one team is its own outcome and stops no other; a pass that is still going is not joined by another. */
  async run(): Promise<CatchUpOutcome[]> {
    if (this.passing) return [];
    this.passing = true;
    try {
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
    } finally {
      this.passing = false;
    }
  }

  /** What became of a run that was asked for: nothing recorded (it was not taken), still going, or ended. */
  private settle(entry: Entry, schedule: ScheduleRecord): 'none' | 'running' | 'busy' | 'taken' {
    const pending = entry.pending!;
    const before = new Set(pending.before);
    const made = schedule.runs.filter(run => !before.has(run.id) && Date.parse(run.startedAt) >= Date.parse(pending.since));
    if (!made.length) return 'none';
    if (made.some(run => run.status === 'running')) return 'running';
    if (made.every(isBusyFailure)) return 'busy';
    return 'taken';
  }

  async check(team: Team): Promise<CatchUpOutcome[]> {
    const now = this.now();
    const agents = new Map<string, string>([[team.orchestrator!.agentId, 'orchestrator'], ...team.members.filter(m => m.agentId).map(m => [m.agentId, m.label] as [string, string])]);
    const roles = new Map([...agents].map(([id, role]) => [role, id]));
    const all = await this.api.list();
    const byId = new Map(all.map(schedule => [schedule.id, schedule]));
    const entries = new Map(this.read(team).map(entry => [entry.id, entry]));
    const outcomes: CatchUpOutcome[] = [];
    const save = () => this.write(team, [...entries.values()]);

    const live = all.filter(s => s.target.type === 'agent' && s.target.agentId && agents.has(s.target.agentId) && s.status !== 'completed');
    for (const schedule of live) {
      try {
        const role = agents.get(schedule.target.agentId!)!;
        const known = entries.get(schedule.id);
        const entry: Entry = { ...known, id: schedule.id, name: schedule.name, prompt: schedule.prompt, cadence: schedule.cadence, role, agentId: schedule.target.agentId!, seenAt: known?.seenAt ?? new Date(now).toISOString(), paused: schedule.status === 'paused' };
        const okAt = Math.max(lastSuccess(schedule.runs) ?? 0, known?.okAt ? Date.parse(known.okAt) : 0);
        if (okAt) entry.okAt = new Date(okAt).toISOString();
        entries.set(schedule.id, entry);
        if (schedule.status !== 'active') continue;

        if (entry.pending) {
          const settled = this.settle(entry, schedule);
          if (settled === 'running') continue;
          if (settled === 'taken') { entry.handledAt = entry.pending.since; delete entry.owed; }
          delete entry.pending;
        }
        const since = Math.max(okAt, entry.handledAt ? Date.parse(entry.handledAt) : 0);
        const failed = schedule.runs.filter(run => isMissedRun(run) && Date.parse(run.startedAt) > since);
        if (!failed.length && !entry.owed) continue;
        const agentId = schedule.target.agentId!;
        const state = await this.state(agentId);
        if (state !== 'idle') { outcomes.push({ team: team.id, action: state === 'down' ? 'offline' : 'busy', role }); continue; }
        entry.pending = { since: new Date(now).toISOString(), before: schedule.runs.map(run => run.id) };
        save();
        await this.api.runOnce(schedule.id);
        this.deps.log?.(`schedule catch-up: ${team.name}: ${failed.length || 1} missed run${failed.length === 1 ? '' : 's'} of "${schedule.name ?? schedule.id}" became one run`);
        outcomes.push({ team: team.id, action: 'ran-missed', schedule: schedule.id, failed: failed.length });
      } catch (error) {
        this.deps.log?.(`schedule catch-up: ${team.name}: "${schedule.name ?? schedule.id}": ${(error as Error).message}`);
        outcomes.push({ team: team.id, action: 'error', error: (error as Error).message });
      } finally {
        save();
      }
    }

    for (const entry of [...entries.values()]) {
      if (live.some(s => s.id === entry.id)) continue;
      try {
        const gone = byId.get(entry.id);
        if (!gone || gone.status !== 'completed') { entries.delete(entry.id); continue; }
        const agentId = roles.get(entry.role);
        const lost = agentId !== undefined && agentId !== gone.target.agentId;
        const replacedBy = live.find(s => s.name && s.name === entry.name && agents.get(s.target.agentId!) === entry.role);
        const remaining = gone.maxRuns === null ? undefined : gone.maxRuns - done(gone.runs);
        const expired = gone.expiresAt !== null && Date.parse(gone.expiresAt) <= now;
        if (!lost || replacedBy || entry.paused || entry.cadence.type !== 'cron' || (remaining !== undefined && remaining <= 0) || expired) { entries.delete(entry.id); continue; }
        if ((await this.state(agentId)) === 'down') { outcomes.push({ team: team.id, action: 'offline', role: entry.role }); continue; }
        const okAt = Math.max(lastSuccess(gone.runs) ?? 0, entry.okAt ? Date.parse(entry.okAt) : 0);
        const since = Math.max(okAt, entry.handledAt ? Date.parse(entry.handledAt) : 0);
        const lastSlot = Math.max(0, ...gone.runs.map(run => Date.parse(run.scheduledFor)));
        const owed = gone.runs.some(run => isMissedRun(run) && Date.parse(run.startedAt) > since) || hasSlotBetween(entry.cadence, lastSlot || Date.parse(entry.seenAt), now);
        const created = await this.api.create({ name: entry.name, prompt: entry.prompt, cadence: entry.cadence, agentId, ...(remaining !== undefined ? { maxRuns: remaining } : {}), ...(gone.expiresAt ? { expiresAt: gone.expiresAt } : {}) });
        entries.delete(entry.id);
        const renewed: Entry = { ...entry, id: created.id, agentId, ...(okAt ? { okAt: new Date(okAt).toISOString() } : {}), handledAt: new Date(now).toISOString(), ...(owed ? { owed: true } : {}) };
        entries.set(created.id, renewed);
        save();
        this.deps.log?.(`schedule catch-up: ${team.name}: "${entry.name ?? entry.id}" was completed with its agent; created again on the ${entry.role}${owed ? ' and run once for the runs missed meanwhile' : ''}`);
        outcomes.push({ team: team.id, action: 'recreated', schedule: created.id, ran: owed });
      } catch (error) {
        this.deps.log?.(`schedule catch-up: ${team.name}: "${entry.name ?? entry.id}": ${(error as Error).message}`);
        outcomes.push({ team: team.id, action: 'error', error: (error as Error).message });
      } finally {
        save();
      }
    }

    save();
    return outcomes.length ? outcomes : [{ team: team.id, action: 'ok' }];
  }
}
