// What happens to an always-on team's scheduled runs while its orchestrator was offline (G7 C13). Paseo itself does not run a slot that came due
// while the daemon was down: when it starts it moves the schedule's next run past now and records nothing (recoverInterruptedRuns), and a run
// that fails because the agent could not take it is not tried again. This pass does what Paseo does not:
//   - the slots that fell while the daemon (and so this plugin) was down, after the schedule last ran (the end of its latest run, or its
//     creation), are one missed run, and so are the runs Paseo recorded as failed because the orchestrator could not take them (isMissedRun):
//     it is run once, when the orchestrator is idle, and the slots dropped are not run again. Nothing missed, nothing runs. The time the
//     plugin was down is read from a stamp each pass leaves (`aliveAt`): a pause, which is not downtime, never counts;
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
import { redactSecrets } from '../shared/redact';
import { isPaused, listAlwaysOnTeams } from '../team/alwaysOn';
import type { TeamStore } from '../team/store';
import type { Teller } from './tell';
import { findProgram } from './which';

export const CATCH_UP_FILE = 'schedule-catchup.json';
const MINUTE_MS = 60_000;
const QUARTER_MS = 15 * MINUTE_MS;
/** How far back a missed slot is looked for: long enough for a yearly cadence, a 29 February included. The look stops at the first slot, so only a schedule that has not run for years looks far. */
const LOOKBACK_MS = 5 * 366 * 24 * 3600_000;
/** How long after a catch-up was asked for a run started by hand is taken for the ask's. */
const ASK_WINDOW_MS = 30_000;
/** Paseo serves the slots held at its recovery once the plugin has started, so such a run starts after the plugin was constructed (a little before, for clocks). */
const SERVED_MARGIN_MS = 60_000;

export type Cadence = { type: 'cron'; expression: string; timezone?: string } | { type: 'every'; everyMs: number };

export interface ScheduleRun {
  id: string;
  scheduledFor: string;
  startedAt: string;
  endedAt?: string | null;
  status: 'running' | 'succeeded' | 'failed';
  error?: string | null;
}

export interface ScheduleRecord {
  id: string;
  name: string | null;
  prompt: string;
  cadence: Cadence;
  target: { type: string; agentId?: string };
  createdAt: string;
  status: 'active' | 'paused' | 'completed';
  updatedAt: string;
  expiresAt: string | null;
  maxRuns: number | null;
  runs: ScheduleRun[];
}

export interface ScheduleApi {
  list(): Promise<ScheduleRecord[]>;
  create(input: { name: string | null; prompt: string; cadence: { type: 'cron'; expression: string; timezone?: string }; agentId: string; maxRuns?: number; expiresAt?: string }): Promise<ScheduleRecord>;
  /** The schedule as the daemon answers once the run is over; nothing when it did not answer in time (the runs Paseo records then say what became of it). */
  runOnce(id: string): Promise<ScheduleRecord | undefined>;
}

/** What `aoo install` and `uninstall` also need of the daemon (G19): the catch-up never changes or deletes a schedule. */
export interface ScheduleAdmin extends ScheduleApi {
  /** Changes a schedule's cadence or prompt in place (G19: install brings a declared schedule up to date). */
  update(input: { id: string; name?: string; prompt?: string; cadence?: { type: 'cron'; expression: string; timezone?: string } }): Promise<ScheduleRecord>;
  /** Deletes a schedule; one that is already gone is not an error (G19: uninstall). */
  delete(id: string): Promise<void>;
}

/** The minute's local fields in `timeZone` (UTC when a cron cadence names none, as Paseo reads it). */
export function localFields(timeZone: string): (ms: number) => { month: number; day: number; weekday: number; hour: number; minute: number } {
  const format = new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', weekday: 'short' });
  const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  return ms => {
    const part = Object.fromEntries(format.formatToParts(new Date(ms)).map(p => [p.type, p.value]));
    return { month: Number(part.month), day: Number(part.day), weekday: days.indexOf(String(part.weekday)), hour: Number(part.hour) % 24, minute: Number(part.minute) };
  };
}

/** Whether the cadence had a slot after `afterMs` and at or before `nowMs` (looking back at most five years): a slot that was due while nobody ran it. */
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
  /** The run the daemon's answer showed the ask made: the only run that settles it. Not set when the daemon did not answer, and then a run started by hand right after the ask is taken for it. */
  runId?: string;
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
  /** The streak of failed runs the inbox was told about, by its first run, and every error text told for it: one streak with one error is told once, though the error changes and comes back, and a streak that begins after a success is another. */
  toldFailure?: { from: string; errors: string[] };
  /** A run owed that has not been taken yet (a schedule created again after a slot was missed). */
  owed?: boolean;
  pending?: Pending;
  /** When a pause of the schedule was seen to end: slots before it were dropped on purpose, whatever the plugin was doing then. */
  floorAt?: string;
  /** Set before a completed schedule is created again, so that a create whose answer was lost is found and adopted, not made twice or forgotten. */
  recreate?: { since: string; owed: boolean };
}

interface Saved {
  schedules: Entry[];
  /** The last pass, stamped by every pass (a paused team's too): what the plugin was last known to be up at. */
  aliveAt?: string;
  /** The time the plugin was down, since the last pass of the process before and until this process started: slots in it with no run after them were dropped by Paseo. Kept until every schedule is dealt with. */
  down?: { from: string; to: string };
}

export type CatchUpOutcome =
  | { team: string; action: 'ok' }
  | { team: string; action: 'offline'; role: string }
  | { team: string; action: 'busy'; role: string }
  | { team: string; action: 'asked'; schedule: string; failed: number }
  | { team: string; action: 'recreated'; schedule: string; owed: boolean }
  | { team: string; action: 'error'; error: string };

export type AgentState = 'idle' | 'running' | 'down';

export interface CatchUpDeps {
  store: TeamStore;
  api?: ScheduleApi;
  /** What Paseo says about the agent (idle, in a turn, or not up), as the watchdog asks it. Default: `paseo agent inspect`. */
  agentState?: (agentId: string) => Promise<AgentState>;
  /** Tells the inbox that a schedule's runs keep failing. Absent: nobody is told. */
  teller?: Pick<Teller, 'tell'>;
  exec?: Exec;
  paseo?: string;
  now?: () => number;
  log?: (message: string) => void;
}

const RUN_ONCE_WAIT_MS = 15_000;

/** The daemon's schedule calls. A `run-once` that is still running when the wait ends is not an answer: the runs Paseo records say what became of it. */
export function daemonScheduleApi(url = process.env.PASEO_URL ?? 'ws://127.0.0.1:6767/ws'): ScheduleAdmin {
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
    async update(input) {
      return call('schedule update', async client => {
        const reply = await client.scheduleUpdate({ id: input.id, ...(input.name !== undefined ? { name: input.name } : {}), ...(input.prompt !== undefined ? { prompt: input.prompt } : {}), ...(input.cadence ? { cadence: input.cadence } : {}) });
        if (!reply.schedule) throw new Error(reply.error ?? 'schedule update answered nothing');
        return record(reply.schedule);
      });
    },
    async delete(id) {
      await call('schedule delete', async client => {
        const reply = await client.scheduleDelete({ id });
        if (reply.error && !/not found/i.test(reply.error)) throw new Error(reply.error);
      });
    },
    async runOnce(id) {
      try {
        return await call('schedule run-once', async client => {
          const reply = await client.scheduleRunOnce({ id });
          if (reply.error) throw new Error(reply.error);
          return reply.schedule ? record(reply.schedule) : undefined;
        }, RUN_ONCE_WAIT_MS);
      } catch (error) {
        if ((error as Error).name !== 'DaemonTimeoutError') throw error;
        return undefined;
      }
    },
  };
}

const BUSY = /^Agent \S+ already has an active run$/;
const RESTARTED = /^Daemon restarted before the scheduled run completed$/;
const BRIDGE = /^(?:Error: )?Cannot connect the Paseo tool bridge to OpenCode/;
const isBusyFailure = (run: ScheduleRun): boolean => run.status === 'failed' && BUSY.test(run.error ?? '');

/** A run Paseo failed because the orchestrator could not take it then (it was in a turn, the daemon restarted in the middle, or the Paseo tool bridge to OpenCode was not up when the schedule fired): the run is lost, not the agent's work. Anything else (a turn that errored, a permission wait) is not a missed run, and asking for it again would only fail again. */
export const isMissedRun = (run: ScheduleRun): boolean => run.status === 'failed' && (BUSY.test(run.error ?? '') || RESTARTED.test(run.error ?? '') || (BRIDGE.test(run.error ?? '') && run.scheduledFor !== run.startedAt));

const lastSuccess = (runs: ScheduleRun[]): number | undefined => {
  const times = runs.filter(run => run.status === 'succeeded').map(run => Date.parse(run.startedAt));
  return times.length ? Math.max(...times) : undefined;
};

/** Failed runs in a row that are the agent's or the model's (not a slot lost to a busy or restarted agent), newest first, up to the last success. */
export const FAILED_RUNS_TOLD = 3;
export function failureStreak(runs: ScheduleRun[]): ScheduleRun[] {
  const streak: ScheduleRun[] = [];
  for (const run of [...runs].filter(r => r.status !== 'running').sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt))) {
    if (run.status === 'succeeded') break;
    if (!isMissedRun(run)) streak.push(run);
  }
  return streak;
}

const done = (runs: ScheduleRun[]): number => runs.filter(run => run.status !== 'running').length;

export class ScheduleCatchUp {
  private passing = false;
  /** When this process started looking, and the teams it has looked at: the first look at a team reads the time the plugin was down before it. */
  private readonly boot: number;
  private readonly started = new Set<string>();

  constructor(private readonly deps: CatchUpDeps) {
    this.boot = (deps.now ?? Date.now)();
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  private get api(): ScheduleApi {
    return this.deps.api ?? daemonScheduleApi();
  }

  private statePath(team: Team): string {
    return join(this.deps.store.folder(team.id), CATCH_UP_FILE);
  }

  private read(team: Team): Saved {
    try {
      const parsed = JSON.parse(readFileSync(this.statePath(team), 'utf8')) as Partial<Saved>;
      return {
        schedules: (parsed.schedules ?? []).filter(entry => typeof entry?.id === 'string' && entry.cadence && typeof entry.prompt === 'string'),
        ...(parsed.aliveAt ? { aliveAt: parsed.aliveAt } : {}),
        ...(parsed.down?.from && parsed.down?.to ? { down: parsed.down } : {}),
      };
    } catch {
      return { schedules: [] };
    }
  }

  private write(team: Team, saved: Saved): void {
    const text = `${JSON.stringify(saved, null, 2)}\n`;
    let before: string | undefined;
    try { before = readFileSync(this.statePath(team), 'utf8'); } catch { /* none yet */ }
    if (before === text) return;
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

  /** One pass over every always-on team. A paused one is only noted: what falls in a pause is dropped. A failure in one team is its own outcome and stops no other; a pass that is still going is not joined by another. */
  async run(): Promise<CatchUpOutcome[]> {
    if (this.passing) return [];
    this.passing = true;
    try {
      const outcomes: CatchUpOutcome[] = [];
      for (const team of listAlwaysOnTeams(this.deps.store)) {
        if (!team.orchestrator?.agentId) continue;
        try {
          if (isPaused(team)) {
            // A pause is not offline: what fell while the plugin was down and the team paused is dropped on purpose.
            this.started.add(team.id);
            const { down: _down, ...saved } = this.read(team);
            this.write(team, { ...saved, aliveAt: new Date(this.now()).toISOString() });
            continue;
          }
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

  /** What became of a run that was asked for: nothing recorded (it was not taken), still going, or ended. Only a run started by hand (its slot is the moment it started) in the moments after the ask is the ask's: a run the schedule fired on its own is not. */
  private settle(entry: Entry, schedule: ScheduleRecord): 'none' | 'running' | 'busy' | 'taken' {
    const pending = entry.pending!;
    const before = new Set(pending.before);
    const at = Date.parse(pending.since);
    if (pending.runId) {
      const own = schedule.runs.find(run => run.id === pending.runId);
      if (!own) return 'none';
      return own.status === 'running' ? 'running' : isBusyFailure(own) ? 'busy' : 'taken';
    }
    const made = schedule.runs.filter(run => !before.has(run.id) && Date.parse(run.startedAt) >= at && Date.parse(run.startedAt) <= at + ASK_WINDOW_MS && run.scheduledFor === run.startedAt);
    if (!made.length) {
      // The ask may have been taken after the window (a slow listing before the dispatch): a run of the orchestrator that succeeded since is the catch-up.
      return schedule.runs.some(run => !before.has(run.id) && run.status === 'succeeded' && Date.parse(run.startedAt) >= at) ? 'taken' : 'none';
    }
    if (made.some(run => run.status === 'running')) return 'running';
    if (made.every(isBusyFailure)) return 'busy';
    // Without the daemon's answer (it carries no id of the request) a run in these moments, however it ended, is taken as the ask's: a request that reached Paseo ran once, and is not sent again.
    return 'taken';
  }

  /** The first slot Paseo served once the plugin was up: it recovers (skips the slots passed) before the plugin starts, and serves the slots after it, so a slot from that one on was not dropped, though it may fall before the plugin came up. A run before that, however recent, is from before the outage. */
  private firstServed(schedule: ScheduleRecord, to: string): number {
    const served = schedule.runs.filter(run => Date.parse(run.startedAt) >= Date.parse(to) - SERVED_MARGIN_MS && run.scheduledFor !== run.startedAt).map(run => Date.parse(run.scheduledFor));
    return served.length ? Math.min(...served) : Infinity;
  }

  /** When the schedule last had its turn: the end of its latest run (now, for one still going), or its creation; no slot before it is missed. Only runs that began by `cap` count, and none counts beyond it: a run after an outage did not cover the outage. */
  private lastRan(schedule: ScheduleRecord, now: number, cap = Infinity): number {
    const ends = schedule.runs.filter(run => Date.parse(run.startedAt) <= cap).map(run => Math.min(cap, run.status === 'running' ? now : Date.parse(run.endedAt ?? run.startedAt)));
    return Math.max(Date.parse(schedule.createdAt) || 0, ...ends);
  }

  /** Three failed runs in a row, as Paseo records them, are told to the inbox once per error text: a schedule that cannot run (a key, a model, a connection) is otherwise silent. */
  private async tellFailures(team: Team, schedule: ScheduleRecord, entry: Entry): Promise<void> {
    const streak = failureStreak(schedule.runs);
    if (streak.length < FAILED_RUNS_TOLD || !this.deps.teller) return;
    const error = redactSecrets((streak[0]!.error ?? 'no error recorded').split('\n')[0]!.trim()).slice(0, 200);
    const from = streak[streak.length - 1]!.id;
    const told = entry.toldFailure?.from === from ? entry.toldFailure.errors ?? [] : [];
    if (told.includes(error)) return;
    const label = schedule.name ?? schedule.id;
    try {
      const result = await this.deps.teller.tell({ team: team.id, name: team.name, kind: 'schedule', title: `Schedule "${label}" failed its last ${streak.length} runs`, text: `${error}. Its runs fail before the orchestrator can take them, so nothing it should do on a timer is done. Run \`ateam aoo status ${team.name}\`; a model or key problem is the usual cause.` });
      if (result.written || result.skipped === 'duplicate') entry.toldFailure = { from, errors: [...told, error] };
    } catch (e) {
      // A notice that cannot be written must not stop the catch-up of the runs that were missed.
      this.deps.log?.(`schedule failure notice for ${label}: ${(e as Error).message}`);
    }
  }

  /** The runs that failed before the orchestrator could take them are one run asked for now: told once in the inbox, so a slot that was lost is never silent. Slots dropped while the plugin was down are not told (nothing failed). */
  private async tellCaughtUp(team: Team, schedule: ScheduleRecord, failed: ScheduleRun[]): Promise<void> {
    if (!failed.length || !this.deps.teller) return;
    const label = schedule.name ?? schedule.id;
    const last = failed.reduce((a, b) => (Date.parse(b.startedAt) > Date.parse(a.startedAt) ? b : a));
    const error = redactSecrets((last.error ?? 'no error recorded').split('\n')[0]!.trim()).slice(0, 200);
    try {
      await this.deps.teller.tell({ team: team.id, name: team.name, kind: 'schedule', title: `Schedule "${label}": ${failed.length} run${failed.length > 1 ? 's' : ''} could not start`, text: `${error}. Asked once more now as one run, as the orchestrator is idle.` });
    } catch (e) {
      this.deps.log?.(`schedule catch-up notice for ${label}: ${(e as Error).message}`);
    }
  }

  async check(team: Team): Promise<CatchUpOutcome[]> {
    const now = this.now();
    const agents = new Map<string, string>([[team.orchestrator!.agentId, 'orchestrator'], ...team.members.filter(m => m.agentId).map(m => [m.agentId, m.label] as [string, string])]);
    const roles = new Map([...agents].map(([id, role]) => [role, id]));
    const all = await this.api.list();
    const byId = new Map(all.map(schedule => [schedule.id, schedule]));
    const saved = this.read(team);
    const entries = new Map(saved.schedules.map(entry => [entry.id, entry]));
    if (!this.started.has(team.id)) {
      this.started.add(team.id);
      if (saved.aliveAt) saved.down = { from: saved.down?.from && Date.parse(saved.down.from) < Date.parse(saved.aliveAt) ? saved.down.from : saved.aliveAt, to: new Date(this.boot).toISOString() };
    }
    const outcomes: CatchUpOutcome[] = [];
    const save = () => this.write(team, { ...saved, aliveAt: new Date(now).toISOString(), schedules: [...entries.values()] });
    let open = false;
    save();

    const live = all.filter(s => s.target.type === 'agent' && s.target.agentId && agents.has(s.target.agentId) && s.status !== 'completed');
    for (const schedule of live) {
      try {
        const role = agents.get(schedule.target.agentId!)!;
        const known = entries.get(schedule.id);
        const entry: Entry = { ...known, id: schedule.id, name: schedule.name, prompt: schedule.prompt, cadence: schedule.cadence, role, agentId: schedule.target.agentId!, seenAt: known?.seenAt ?? new Date(now).toISOString(), paused: schedule.status === 'paused' };
        const okAt = Math.max(lastSuccess(schedule.runs) ?? 0, known?.okAt ? Date.parse(known.okAt) : 0);
        if (okAt) entry.okAt = new Date(okAt).toISOString();
        entries.set(schedule.id, entry);
        // Paseo's start rewrites `updatedAt` of a schedule it skips a slot of, so it is a resume time only when it is after the plugin came back: a schedule paused through the whole outage.
        if (known?.paused && schedule.status === 'active' && saved.down && Date.parse(schedule.updatedAt) > Date.parse(saved.down.to)) entry.floorAt = schedule.updatedAt;
        if (schedule.status !== 'active') continue;
        await this.tellFailures(team, schedule, entry);

        if (entry.pending) {
          const settled = this.settle(entry, schedule);
          if (settled === 'running') continue;
          if (settled === 'taken') { entry.handledAt = entry.pending.since; delete entry.owed; }
          delete entry.pending;
        }
        const since = Math.max(okAt, entry.handledAt ? Date.parse(entry.handledAt) : 0);
        const failed = schedule.runs.filter(run => isMissedRun(run) && Date.parse(run.startedAt) > since);
        const dropped = saved.down !== undefined && hasSlotBetween(entry.cadence, Math.max(this.lastRan(schedule, now, Date.parse(saved.down.to)), Date.parse(saved.down.from), entry.handledAt ? Date.parse(entry.handledAt) : 0, entry.floorAt ? Date.parse(entry.floorAt) : 0), Math.min(Date.parse(saved.down.to), this.firstServed(schedule, saved.down.to) - 1));
        if (!failed.length && !entry.owed && !dropped) continue;
        open = true;
        const agentId = schedule.target.agentId!;
        const state = await this.state(agentId);
        if (state !== 'idle') { outcomes.push({ team: team.id, action: state === 'down' ? 'offline' : 'busy', role }); continue; }
        entry.pending = { since: new Date(this.now()).toISOString(), before: schedule.runs.map(run => run.id) };
        save();
        const reply = await this.api.runOnce(schedule.id);
        if (reply) {
          const fresh = reply.runs.filter(run => !entry.pending!.before.includes(run.id));
          if (fresh.length === 1) entry.pending.runId = fresh[0]!.id;
          else if (!fresh.length) delete entry.pending;
        }
        this.deps.log?.(`schedule catch-up: ${team.name}: ${failed.length || 1} missed run${failed.length > 1 ? 's' : ''} of "${schedule.name ?? schedule.id}" asked for as one run`);
        await this.tellCaughtUp(team, schedule, failed);
        outcomes.push({ team: team.id, action: 'asked', schedule: schedule.id, failed: failed.length });
      } catch (error) {
        this.deps.log?.(`schedule catch-up: ${team.name}: "${schedule.name ?? schedule.id}": ${(error as Error).message}`);
        outcomes.push({ team: team.id, action: 'error', error: (error as Error).message });
      } finally {
        save();
      }
    }

    const same = (entry: Entry, s: ScheduleRecord, agentId: string) => s.target.agentId === agentId && s.prompt === entry.prompt && JSON.stringify(s.cadence) === JSON.stringify(entry.cadence) && s.name === entry.name;
    for (const entry of [...entries.values()]) {
      if (live.some(s => s.id === entry.id)) continue;
      try {
        const gone = byId.get(entry.id);
        if (!gone || gone.status !== 'completed') { entries.delete(entry.id); continue; }
        const agentId = roles.get(entry.role);
        const lost = agentId !== undefined && agentId !== gone.target.agentId;
        const remaining = gone.maxRuns === null ? undefined : gone.maxRuns - done(gone.runs);
        const expired = gone.expiresAt !== null && Date.parse(gone.expiresAt) <= now;
        if (!lost || entry.paused || entry.cadence.type !== 'cron' || (remaining !== undefined && remaining <= 0) || expired) { entries.delete(entry.id); continue; }
        // A create whose answer was lost: the schedule is there, made after the intent was written down.
        const adopted = entry.recreate ? live.find(s => same(entry, s, agentId) && Date.parse(s.createdAt) >= Date.parse(entry.recreate!.since)) : undefined;
        if (!adopted && live.some(s => same(entry, s, agentId))) { entries.delete(entry.id); continue; }
        if (!entry.recreate && (await this.state(agentId)) === 'down') { outcomes.push({ team: team.id, action: 'offline', role: entry.role }); continue; }
        if (!entry.recreate) {
          const okAt = Math.max(lastSuccess(gone.runs) ?? 0, entry.okAt ? Date.parse(entry.okAt) : 0);
          const since = Math.max(okAt, entry.handledAt ? Date.parse(entry.handledAt) : 0);
          const owed = gone.runs.some(run => isMissedRun(run) && Date.parse(run.startedAt) > since) || hasSlotBetween(entry.cadence, this.lastRan(gone, now), now);
          entry.recreate = { since: new Date(now).toISOString(), owed };
          save();
        }
        const created = adopted ?? await this.api.create({ name: entry.name, prompt: entry.prompt, cadence: entry.cadence, agentId, ...(remaining !== undefined ? { maxRuns: remaining } : {}), ...(gone.expiresAt ? { expiresAt: gone.expiresAt } : {}) });
        const { recreate, ...rest } = entry;
        entries.delete(entry.id);
        entries.set(created.id, { ...rest, id: created.id, agentId, paused: false, ...(recreate!.owed ? { owed: true } : {}) });
        save();
        this.deps.log?.(`schedule catch-up: ${team.name}: "${entry.name ?? entry.id}" was completed with its agent; created again on the ${entry.role}${recreate!.owed ? ' (a run is owed for the runs missed meanwhile)' : ''}`);
        outcomes.push({ team: team.id, action: 'recreated', schedule: created.id, owed: recreate!.owed });
      } catch (error) {
        this.deps.log?.(`schedule catch-up: ${team.name}: "${entry.name ?? entry.id}": ${(error as Error).message}`);
        outcomes.push({ team: team.id, action: 'error', error: (error as Error).message });
      } finally {
        save();
      }
    }

    if (!open) delete saved.down;
    save();
    return outcomes.length ? outcomes : [{ team: team.id, action: 'ok' }];
  }
}
