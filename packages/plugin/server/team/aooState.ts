// The health of an always-on orchestrator in one word: can it carry on with its work, and if not, who has to act.
// `aooState` is a pure decision over signals; `readAooSignals` collects them from what is on disk and what Paseo said. Read-only: nothing
// here posts, stops, restarts or deletes anything.
import { readFileSync } from 'node:fs';
import type { Team } from '../model/types';
import type { InboxEntry } from '../inbox/Inbox';
import { type Task, teamMeta } from '../protocol';
import { TaskStore } from '../tasks/TaskStore';
import { ORCHESTRATOR_LABEL } from '../shared/ids';
import { shellArg } from './alwaysOn';
import { faultHolds, type FaultRecord } from './faultFile';
import { holds, type HungRecord } from './hungFile';

/**
 * In the order they win when several apply:
 *  paused     the user paused it (the user's own stop is the truth, whatever else is going on)
 *  capped     the daily budget was reached and the budget guard paused it
 *  faulted    the agent is up but its model provider refuses or cannot be reached (a key, a limit, an unavailable model, no connection): it cannot think
 *  recovering the agent is down and the watchdog is bringing it back
 *  down       the agent or the opencode server is not running and nothing is fixing it
 *  working    doing work now (its agent is running a turn, or a task is moving): an orchestrator that is working is not "blocked",
 *             whatever is also waiting for the user, so the reason mentions what waits
 *  blocked    it has nothing going and needs the user: a permission request, a "needs you" notice, a task waiting for a login
 *  stuck      it has nothing going and a task failed lately or has not moved for hours, or a member's turn has run 30 minutes with no change
 *  unknown    Paseo did not answer, so nothing more is known
 *  idle       on, with nothing to do
 */
export const AOO_STATES = ['paused', 'capped', 'faulted', 'recovering', 'down', 'blocked', 'stuck', 'unknown', 'working', 'idle'] as const;
type AooStateWord = (typeof AOO_STATES)[number];

/** What each state means and what the user should do; README.md lists the same. `<name>` is the team's name. */
export const AOO_STATE_DOCS: Readonly<Record<AooStateWord, { meaning: string; todo: string }>> = {
  paused: { meaning: 'you paused it', todo: 'Nothing, until you want it back: `ateam aoo resume <name>`.' },
  capped: { meaning: 'the daily budget was reached and the budget guard paused it', todo: 'Nothing: it resumes by itself on the next day. To go on now: `ateam aoo resume <name>`.' },
  faulted: { meaning: 'its agent is up but its model provider refuses its turns or cannot be reached: a key, a limit, an unavailable model or no connection', todo: 'Fix what the reason says (sign in or fix the API key, raise the limit, change its model, or wait for the connection); it carries on by itself with its next turn that completes.' },
  recovering: { meaning: 'the agent is not running and the watchdog is bringing it back', todo: 'Nothing: the watchdog looks every 2 minutes. If it stays this way for long, read `~/.agent-teams/logs/autostart.log`.' },
  down: { meaning: 'the agent or the opencode server is not running and nothing is bringing it back', todo: 'Check that the watchdog is installed (`ateam autostart status`) and read `~/.agent-teams/logs/autostart.log`; reopen it by hand with `ateam team attach <name>`.' },
  blocked: { meaning: 'it needs you: a member waits for your yes or no, or it left you a notice that asks something', todo: 'Open it with `ateam aoo attach <name>`: it prints the inbox first, and answering unblocks it.' },
  stuck: { meaning: 'a task failed lately or has not moved for hours, or a member\'s turn has run 30 minutes with no change (it may be hung)', todo: 'Look at it with `ateam aoo attach <name>` and tell the orchestrator what to do with the task.' },
  unknown: { meaning: 'Paseo did not answer, so the agent\'s state is not known', todo: 'Nothing, usually: the machine is busy. If it lasts, check `paseo daemon status`.' },
  working: { meaning: 'doing a task now', todo: 'Nothing.' },
  idle: { meaning: 'on, with nothing to do', todo: 'Nothing.' },
};

/** What Paseo says about the orchestrator's agent (`paseo ls`): `absent` when the list was read and the agent is not in it, `none` when no session is recorded. */
export type AgentSignal = 'running' | 'idle' | 'closed' | 'error' | 'archived' | 'absent' | 'unknown' | 'none';

/** The watchdog's last word on this team, from the autostart log. `repairing`: a reopen started and has not ended; `failed`: it did not verify. */
interface RepairSignal {
  kind: 'repairing' | 'failed' | 'verified';
  at: number;
  detail: string;
}

export interface WatchdogSignal {
  /** When the watchdog last ran (ms), started or done; no lastRunAt when it never ran (not installed). */
  lastRunAt?: number;
  /** When the last run that finished did (ms), and what it saw of Paseo and the opencode server then. */
  seenAt?: number;
  paseo?: string;
  opencode?: string;
  repair?: RepairSignal;
}

export interface AooSignals {
  name: string;
  now: number;
  paused?: { by: 'user' | 'budget'; at: string; reason?: string };
  dailyBudget: number;
  agent: AgentSignal;
  watchdog: WatchdogSignal;
  /** The model provider refuses the orchestrator's turns, or cannot be reached (provider-fault.json), and no turn has completed since. Absent: no fault is known. */
  fault?: Pick<FaultRecord, 'kind' | 'message' | 'at'>;
  /** Unread inbox entries that ask something of the user. */
  needsYou: Array<Pick<InboxEntry, 'kind' | 'title'>>;
  /** Tasks that failed lately, open tasks that have not moved for hours, and how many open ones are moving. */
  failed: Array<{ id: string; to: string }>;
  stalled: Array<{ id: string; to: string; hours: number }>;
  active: number;
  /** Open tasks (recent) that wait for an answer from the orchestrator (input-required): not moving, but not stalled yet. */
  waiting: Array<{ id: string; to: string }>;
  /** Members whose turn the plugin reported as long with no change, and whose agent still runs (hungFile.ts). Absent: none. */
  hung?: Array<{ label: string; line: string }>;
}

interface AooState {
  state: AooStateWord;
  /** One line: why it has this state (which inbox item, which task, what the watchdog saw). */
  reason: string;
  /** One line: what the user should do. */
  todo: string;
}

/** A watchdog run older than this is not "looking after it" (it runs every 2 minutes). */
const WATCHDOG_FRESH_MS = 15 * 60_000;
/** A reopen that has not ended after this long is not in progress any more. */
const REPAIR_MAX_MS = 10 * 60_000;
/** A failed task counts for this long; an open task that has not moved for the other is stalled. */
const FAILED_WINDOW_MS = 6 * 3_600_000;
const STALLED_AFTER_MS = 3 * 3_600_000;
/** Inbox kinds that ask the user for something (a member's `[permission]` request, or a notice the orchestrator tagged so). */
const NEEDS_USER_KINDS: readonly string[] = ['permission', 'blocked', 'needs-you', 'question'];
/**
 * A permission ask older than this counts as waiting for the user only while a member still has a request open (`SignalSources.pendingAsks`). The inbox
 * entry carries no request id, so an ask the user answered in Paseo's own screen is never marked read.
 */
export const PERMISSION_ASK_FRESH_MS = 24 * 3_600_000;

const FAULT_TODO: Record<FaultRecord['kind'], string> = {
  auth: 'Sign in to the provider again or fix its API key (the opencode service may lack the key of a direct provider: use an `openrouter/...` model), or change the orchestrator\'s model.',
  limit: 'Raise the provider\'s budget or quota, or change the orchestrator\'s model; or wait for the limit to pass.',
  unavailable: 'The orchestrator\'s model is not offered by the opencode server (`opencode models`): change its model, or sign in to the provider.',
  network: 'Nothing to change in the team: check the connection (DNS, VPN, network); it carries on by itself when it is back.',
};

const stamp = (ms: number): string => new Date(ms).toISOString().replace('T', ' ').replace(/:\d\d\.\d+Z$/, 'Z');
const stampIso = (iso: string): string => iso.replace('T', ' ').replace(/:\d\d(\.\d+)?Z$/, 'Z');
const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? '' : 's'}`;

export function aooState(s: AooSignals): AooState {
  const done = (state: AooStateWord, reason: string, todo?: string): AooState => ({ state, reason, todo: (todo ?? AOO_STATE_DOCS[state].todo).replace(/<name>/g, shellArg(s.name)) });
  const fresh = s.watchdog.lastRunAt !== undefined && s.now - s.watchdog.lastRunAt < WATCHDOG_FRESH_MS;
  const seenFresh = s.watchdog.seenAt !== undefined && s.now - s.watchdog.seenAt < WATCHDOG_FRESH_MS;

  if (s.paused?.by === 'user') return done('paused', `you paused it on ${stampIso(s.paused.at)}`);
  if (s.paused) return done('capped', `the daily budget of $${s.dailyBudget} was reached${s.paused.reason ? ` (${s.paused.reason})` : ''}; paused on ${stampIso(s.paused.at)}`);

  if (s.agent === 'none') return done('down', 'it has no orchestrator session recorded: run `ateam team attach` first');
  // The agent is up (an `error` status is only its last failed turn) but cannot think: not a job for the watchdog, and not `blocked` on the user's inbox.
  if (s.fault && (s.agent === 'idle' || s.agent === 'error' || s.agent === 'unknown')) {
    return done('faulted', `its model provider cannot answer since ${stamp(s.fault.at)}: ${s.fault.message}`, FAULT_TODO[s.fault.kind]);
  }
  if (s.agent === 'closed' || s.agent === 'error' || s.agent === 'archived' || s.agent === 'absent') {
    const what = s.agent === 'absent' ? 'Paseo has no such agent' : `its agent is ${s.agent}`;
    const repair = s.watchdog.repair;
    if (!fresh) return done('down', `${what}, and the watchdog has not run ${s.watchdog.lastRunAt === undefined ? 'at all (is it installed?)' : `since ${stamp(s.watchdog.lastRunAt)}`}`);
    if (repair?.kind === 'failed') return done('down', `${what}; the watchdog's last repair failed: ${repair.detail}`);
    if (repair?.kind === 'repairing' && s.now - repair.at < REPAIR_MAX_MS) return done('recovering', `${what}; the watchdog began reopening it at ${stamp(repair.at)}`);
    return done('recovering', `${what}; the watchdog looks at it every 2 minutes`);
  }
  if (seenFresh && s.watchdog.opencode === 'failed') return done('down', 'the opencode server is not running and the watchdog could not start it');
  if (seenFresh && s.watchdog.paseo === 'failed') return done('down', 'the Paseo daemon is not running and the watchdog could not start it');

  const asks = s.needsYou.length
    ? `${s.needsYou.length === 1 ? '1 unread inbox entry asks' : `${s.needsYou.length} unread inbox entries ask`} for you: [${s.needsYou[0]!.kind}] ${s.needsYou[0]!.title}`
    : undefined;
  const hung = s.hung ?? [];
  const hungNote = hung.length ? `; ${hung[0]!.line}${hung.length > 1 ? ` (and ${plural(hung.length - 1, 'other')})` : ''}` : '';
  // The orchestrator's own turn, reported hung while Paseo still says `running`: that is not work. (A member reported hung does not make the team stuck while others work.)
  const orchestratorHung = hung.find(record => record.label === ORCHESTRATOR_LABEL);
  if (orchestratorHung && s.agent === 'running') return done('stuck', `${orchestratorHung.line}${asks ? `; ${asks}` : ''}`);
  // `active` leaves out the tasks of a member reported hung (its turn has run long with no change); the work of the others still counts.
  const ongoing = s.agent === 'running' || (s.agent !== 'unknown' && s.active > 0);
  if (ongoing) {
    const doing = s.agent === 'running' ? 'its agent is running a turn' : `${plural(s.active, 'task')} open and moving`;
    return done('working', `${asks ? `${doing}; ${asks}` : s.failed.length ? `${doing}; task ${s.failed[0]!.id} failed lately` : doing}${hungNote}`);
  }
  if (asks) return done('blocked', asks);
  if (hung.length) return done('stuck', `${hung[0]!.line}${hung.length > 1 ? ` (and ${plural(hung.length - 1, 'other')})` : ''}`);
  if (s.failed.length) {
    const first = s.failed[0]!;
    return done('stuck', `task ${first.id} (to ${first.to}) failed in the last ${FAILED_WINDOW_MS / 3_600_000} hours${s.failed.length > 1 ? `, and ${plural(s.failed.length - 1, 'other')}` : ''}`);
  }
  if (s.stalled.length) {
    const first = s.stalled[0]!;
    return done('stuck', `task ${first.id} (to ${first.to}) has not moved for ${first.hours} hours${s.stalled.length > 1 ? `, and ${plural(s.stalled.length - 1, 'other')} like it` : ''}`);
  }
  if (s.agent === 'unknown') return done('unknown', 'Paseo did not answer');
  if (s.waiting.length) return done('idle', `its agent is up and nothing is moving; ${plural(s.waiting.length, 'task')} wait${s.waiting.length === 1 ? 's' : ''} for its answer (${s.waiting[0]!.id}, to ${s.waiting[0]!.to})`);
  return done('idle', 'its agent is up and no task is open');
}

const escapeRe = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The newest line the watchdog wrote about the team, as a repair signal (lines are in time order; the last one decides). */
export function repairFromLog(log: string, teamId: string): RepairSignal | undefined {
  const match = new RegExp(`^(\\S+) always-on ${escapeRe(teamId)}: (.*)$`);
  let last: RegExpExecArray | null = null;
  for (const line of log.split('\n')) {
    const found = match.exec(line);
    // "could not be read; left alone" is no repair: nothing was done for the team.
    if (found && !/left alone$/.test(found[2]!)) last = found;
  }
  if (!last) return undefined;
  const body = last[2]!;
  const at = Date.parse(last[1]!);
  if (/back, team tools verified/.test(body)) return { kind: 'verified', at, detail: body };
  if (/did not verify|did not show up|failed|waiting/.test(body) && !/reopening/.test(body)) return { kind: 'failed', at, detail: body.slice(0, 160) };
  return { kind: 'repairing', at, detail: body };
}

/**
 * When the watchdog last ran (`at`: a start or a done line) and, from the last run that finished (`doneAt`), what it saw of Paseo and the
 * opencode server (its "run done" line: `paseo X, opencode Y, ...`). A newer run that has not ended yet does not lend its time to the
 * older run's result.
 */
export function lastRunFromLog(log: string): { at: number; doneAt?: number; paseo?: string; opencode?: string } | undefined {
  let at: string | undefined;
  let doneAt: string | undefined;
  let summary = '';
  for (const line of log.split('\n')) {
    const m = /^(\S+) run (start|done)\b(.*)$/.exec(line);
    if (!m) continue;
    at = m[1];
    if (m[2] === 'done') { doneAt = m[1]; summary = m[3]!; }
  }
  if (!at) return undefined;
  return {
    at: Date.parse(at),
    ...(doneAt ? { doneAt: Date.parse(doneAt), paseo: /paseo (\w+)/.exec(summary)?.[1], opencode: /opencode (\w+)/.exec(summary)?.[1] } : {}),
  };
}

interface SignalSources {
  team: Team;
  now: number;
  /** The status of each agent from `paseo ls`, or undefined when it could not be read. */
  agents: Map<string, string> | undefined;
  unread: InboxEntry[];
  /** The folder of a team's files (its tasks are in `tasks/` there). */
  teamFolder: (id: string) => string;
  /** The autostart log's text (empty when there is none). */
  autostartLog: string;
  dailyBudget: number;
  /** What the plugin reported as hung (`hung.json`); a record holds only for the roster's current agent, while it runs and no later turn began (hungFile.ts `holds`). */
  hung?: HungRecord[];
  /** When each agent last changed (Paseo's `updatedAt`, ms), by id: what tells a new turn from the reported one. */
  agentMoved?: Map<string, number>;
  /** Whether a member has a permission request open now; read only for a permission ask older than `PERMISSION_ASK_FRESH_MS`. Absent: not known, and the old ask counts. */
  pendingAsks?: boolean;
  /** What the plugin saw fail the orchestrator's last turn on the model provider (`provider-fault.json`); it holds for the roster's agent while it is recent. */
  fault?: FaultRecord;
}

const KNOWN_AGENT = new Set(['running', 'idle', 'closed', 'error', 'archived']);

export function readAooSignals(src: SignalSources): AooSignals {
  const { team, now } = src;
  const id = team.orchestrator?.agentId;
  const status = id === undefined ? 'none' : src.agents === undefined ? 'unknown' : src.agents.get(id) ?? 'absent';
  const agent = (KNOWN_AGENT.has(status) || status === 'none' || status === 'absent' ? status : 'unknown') as AgentSignal;

  const hungNow = (src.hung ?? []).filter(r => holds(r, { agentId: (team.members ?? []).find(m => m.label === r.label)?.agentId, running: src.agents?.get(r.agentId) === 'running', moved: src.agentMoved?.get(r.agentId) }));
  const hungLabels = new Set(hungNow.map(r => r.label));
  let tasks: Task[] = [];
  try { tasks = new TaskStore(src.teamFolder).list(team.id, { unordered: true }); } catch { /* unreadable tasks: none counted */ }
  const failed: AooSignals['failed'] = [];
  const stalled: AooSignals['stalled'] = [];
  const waiting: AooSignals['waiting'] = [];
  const needsYou: AooSignals['needsYou'] = src.unread.filter(entry => NEEDS_USER_KINDS.includes(entry.kind) && !(entry.kind === 'permission' && src.pendingAsks === false && now - Date.parse(entry.at) > PERMISSION_ASK_FRESH_MS)).map(entry => ({ kind: entry.kind, title: entry.title }));
  let active = 0;
  for (const task of tasks) {
    const state = task.status.state;
    const when = Date.parse(task.status.timestamp ?? '');
    const to = teamMeta(task).to;
    if (state === 'TASK_STATE_FAILED' || state === 'TASK_STATE_REJECTED') {
      if (when >= now - FAILED_WINDOW_MS) failed.push({ id: task.id, to });
    } else if (state === 'TASK_STATE_SUBMITTED' || state === 'TASK_STATE_WORKING' || state === 'TASK_STATE_INPUT_REQUIRED' || state === 'TASK_STATE_AUTH_REQUIRED') {
      if (Number.isFinite(when) && now - when > STALLED_AFTER_MS) stalled.push({ id: task.id, to, hours: Math.floor((now - when) / 3_600_000) });
      else if (state === 'TASK_STATE_INPUT_REQUIRED') waiting.push({ id: task.id, to });
      else if (state === 'TASK_STATE_AUTH_REQUIRED') needsYou.push({ kind: 'auth', title: `task ${task.id} (to ${to}) needs a login` });
      else if (!hungLabels.has(to)) active++;
    }
  }

  const run = lastRunFromLog(src.autostartLog);
  const repair = repairFromLog(src.autostartLog, team.id);
  const pause = team.alwaysOn?.pausedAt;
  return {
    name: team.name,
    now,
    ...(pause ? { paused: { by: team.alwaysOn?.pausedBy === 'budget' ? 'budget' as const : 'user' as const, at: pause, ...(team.alwaysOn?.pauseReason ? { reason: team.alwaysOn.pauseReason } : {}) } } : {}),
    dailyBudget: src.dailyBudget,
    agent,
    ...(faultHolds(src.fault, id, now) ? { fault: { kind: src.fault.kind, message: src.fault.message, at: src.fault.at } } : {}),
    watchdog: { ...(run ? { lastRunAt: run.at, ...(run.doneAt !== undefined ? { seenAt: run.doneAt, paseo: run.paseo, opencode: run.opencode } : {}) } : {}), ...(repair ? { repair } : {}) },
    needsYou,
    failed,
    stalled,
    active,
    waiting,
    hung: hungNow.map(r => ({ label: r.label, line: r.line })),
  };
}

/** The tail of the autostart log (empty when there is none). */
export const readAutostartLog = (file: string): string => {
  try { return readFileSync(file, 'utf8').slice(-128 * 1024); } catch { return ''; }
};
