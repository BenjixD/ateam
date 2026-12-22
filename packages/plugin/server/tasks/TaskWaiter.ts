import { isInterruptedState, isTerminalState, MAX_WAIT_SECONDS, type Task, teamMeta } from '../protocol';
import { type Args, ORCHESTRATOR_LABEL } from '../shared';
import type { CursorStore } from './CursorStore';
import { decodeCursor, encodeCursor, type LoggedEvent, type TaskEventData } from './EventLog';
import type { TaskStore } from './TaskStore';
import type { Caller } from './types';
import { compactTask } from './views';

/** task_wait: blocks until the tasks a caller watches change, are all finished, or time runs out. Reads the event log; never writes. */

const DEFAULT_WAIT_SECONDS = 50;

interface TaskWaiterDeps {
  store: TaskStore;
  /** The task `caller` may read, or an error. */
  readTask: (caller: Caller, taskId: string) => Task;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  /** How often the event log is looked at. */
  pollMs: number;
  /** Where each caller's last wait ended: a wait without a cursor resumes there. */
  cursors?: CursorStore;
}

interface Watch {
  caller: Caller;
  returnWhen: 'any' | 'all';
  /** Ids the caller named; absent: the tasks it sent or was assigned (the orchestrator: all). */
  named?: Set<string>;
}

const isOpen = (task: Task) => !isTerminalState(task.status.state);
/** Done, or waiting on someone else: nothing more happens without them. */
const settled = (task: Task) => isTerminalState(task.status.state) || isInterruptedState(task.status.state);
const exists = (task: Task | undefined): task is Task => Boolean(task);

export class TaskWaiter {
  /** Per team and caller: the log position at which each task was last handed to the caller, so news is told once. */
  private readonly handed = new Map<string, Map<string, number>>();

  constructor(private readonly deps: TaskWaiterDeps) {}

  private handedTo(caller: Caller): Map<string, number> {
    const key = `${caller.team.id}\u0000${caller.label}`;
    let marks = this.handed.get(key);
    if (!marks) this.handed.set(key, (marks = new Map()));
    return marks;
  }

  /** Whether the caller was handed this task and nothing has happened to it since. */
  private alreadyHanded(caller: Caller, taskId: string): boolean {
    const mark = this.handedTo(caller).get(taskId);
    if (mark === undefined) return false;
    const all = this.deps.store.events(caller.team.id).entries();
    for (let i = all.length - 1; i >= 0; i--) {
      if (all[i].name === 'task.updated' && all[i].data.taskId === taskId) return all[i].seq <= mark;
    }
    return true;
  }

  private markHanded(caller: Caller, tasks: Task[]): void {
    const marks = this.handedTo(caller);
    const at = this.deps.store.events(caller.team.id).lastSeq();
    for (const task of tasks) marks.set(task.id, at);
  }

  /** task_wait for `caller`. A cancelled `signal` ends the wait with an error. */
  async wait(caller: Caller, args: Args, signal?: AbortSignal) {
    const result = await this.waitFrom(caller, args, signal);
    const position = typeof result.cursor === 'string' ? decodeCursor(result.cursor) : undefined;
    // Only a wait on everything the caller watches moves its place: one on named tasks passes updates to the others.
    const named = Array.isArray(args.taskIds) && args.taskIds.length > 0;
    if (position !== undefined && !named) this.deps.cursors?.set(caller.team.id, caller.label, position);
    return result;
  }

  private async waitFrom(caller: Caller, args: Args, signal?: AbortSignal) {
    const { store, now, sleep, pollMs } = this.deps;
    const teamId = caller.team.id;
    const events = store.events(teamId);
    const watch = this.parseWatch(caller, args);
    const deadline = now() + waitSeconds(args) * 1000;

    const watchedAtStart = watch.returnWhen === 'all'
      ? this.watchedTasks(watch).filter(task => watch.named || isOpen(task))
      : undefined;
    if (watchedAtStart?.length === 0) {
      return { changed: [], message: 'No open tasks to wait for.', cursor: encodeCursor(events.lastSeq()) };
    }

    const given = hasCursor(args.cursor) ? positionOf(args.cursor) : undefined;
    // A kept place beyond the end of the log is from a log that was reset: it is no place, and a wait must not read the whole log for it.
    const kept = this.deps.cursors?.get(teamId, caller.label);
    const place = given ?? (kept !== undefined && kept <= events.lastSeq() ? kept : this.baseline(teamId, caller.label));
    const { start, truncated } = events.resume(place);
    let seen = start;
    const truncatedFlag = truncated ? { truncated: true } : {};

    // News is told once; a caller that names a cursor asks for what happened after it, and gets that again.
    const isNews = (taskId: string) => given !== undefined || !this.alreadyHanded(caller, taskId);

    // A named task that is already settled is an update on the first call without a cursor.
    const alreadySettled = given === undefined && watch.named
      ? [...watch.named].map(id => store.get(teamId, id)).filter(exists).filter(settled).filter(task => isNews(task.id))
      : [];
    const changedIds = alreadySettled.map(task => task.id);
    let current: Task[] | undefined;

    for (;;) {
      const fresh = events.after(seen);
      const cursor = encodeCursor(fresh.length ? fresh[fresh.length - 1].seq : seen);
      for (const id of this.changedIds(watch, fresh)) {
        const at = changedIds.indexOf(id);
        if (at >= 0) changedIds.splice(at, 1);
        changedIds.push(id);
      }

      // Another wait of the caller may have handed one of these over since it was noted.
      for (let at = changedIds.length - 1; at >= 0; at--) if (!isNews(changedIds[at])) changedIds.splice(at, 1);

      if (watchedAtStart) {
        if (!current || fresh.some(event => event.name === 'task.updated')) current = watchedAtStart.map(task => store.get(teamId, task.id) ?? task);
        if (current.every(settled)) {
          const news = current.filter(task => isNews(task.id));
          this.markHanded(caller, news);
          const none = news.length === 0 && current.length > 0 ? { message: 'Nothing new: every task you watch is settled and was already reported to you.' } : {};
          return { changed: news.map(compactTask), ...none, cursor, ...truncatedFlag };
        }
      }
      const hasNews = watch.returnWhen === 'any' && changedIds.length > 0;
      const timedOut = !hasNews && now() >= deadline;
      if (hasNews || timedOut) {
        const changed = changedIds.map(id => store.get(teamId, id)).filter(exists);
        this.markHanded(caller, changed);
        const pending = this.pending(watch, watchedAtStart, changed);
        return { changed: changed.map(compactTask), ...(timedOut ? { timedOut: true } : {}), ...pending, cursor, ...truncatedFlag };
      }
      if (fresh.length) seen = fresh[fresh.length - 1].seq;
      if (signal?.aborted) throw new Error('The wait was cancelled.');
      await sleep(Math.min(pollMs, Math.max(0, deadline - now())));
    }
  }

  private parseWatch(caller: Caller, args: Args): Watch {
    const returnWhen = args.returnWhen === undefined ? 'any' : args.returnWhen;
    if (returnWhen !== 'any' && returnWhen !== 'all') throw new Error('returnWhen must be "any" or "all"');
    waitSeconds(args);
    if (args.taskIds === undefined || args.taskIds === null) return { caller, returnWhen };
    if (!Array.isArray(args.taskIds)) throw new Error('taskIds must be an array of task ids');
    if (args.taskIds.length === 0) return { caller, returnWhen };
    const named = new Set(args.taskIds.map(String));
    for (const id of named) this.deps.readTask(caller, id);
    return { caller, returnWhen, named };
  }

  private watchesByDefault({ caller }: Watch, from: string, to: string): boolean {
    return caller.label === ORCHESTRATOR_LABEL || from === caller.label || to === caller.label;
  }

  /** The tasks to watch now: the named ones, or what the caller sent or was assigned. */
  private watchedTasks(watch: Watch): Task[] {
    const { store } = this.deps;
    const teamId = watch.caller.team.id;
    if (watch.named) return [...watch.named].map(id => store.get(teamId, id)).filter(exists);
    return store.list(teamId).filter(task => this.watchesByDefault(watch, teamMeta(task).from, teamMeta(task).to));
  }

  /** Ids of watched tasks with a change by someone else in `events`, oldest change first. */
  private changedIds(watch: Watch, events: LoggedEvent[]): string[] {
    const ids: string[] = [];
    for (const event of events) {
      if (event.name !== 'task.updated') continue;
      const update = event.data as unknown as TaskEventData;
      if (update.by === watch.caller.label) continue;
      const relevant = watch.named ? watch.named.has(update.taskId) : this.watchesByDefault(watch, update.from, update.to);
      if (!relevant) continue;
      // The orchestrator's default watch is outcomes: a worker moving to `working` (without a message) is not an update, and
      // does not end its wait. Tasks to it, and tasks it names, always are.
      if (!watch.named && watch.caller.label === ORCHESTRATOR_LABEL && update.to !== watch.caller.label && !update.summary
        && (update.status.state === 'TASK_STATE_WORKING' || update.status.state === 'TASK_STATE_SUBMITTED')) continue;
      const at = ids.indexOf(update.taskId);
      if (at >= 0) ids.splice(at, 1);
      ids.push(update.taskId);
    }
    return ids;
  }

  /** Open watched tasks that did not change, so the caller knows what is still running. */
  private pending(watch: Watch, watchedAtStart: Task[] | undefined, changed: Task[]) {
    if (!watch.named && watch.returnWhen !== 'all') return {};
    const teamId = watch.caller.team.id;
    const changedIds = new Set(changed.map(task => task.id));
    const watchedIds = watchedAtStart ? watchedAtStart.map(task => task.id) : [...watch.named!];
    const ids = watchedIds.filter(id => !changedIds.has(id) && isStillOpen(this.deps.store.get(teamId, id)));
    return ids.length ? { pending: ids } : {};
  }

  /** Without a cursor, a wait starts after the caller's own latest change (or from now), so updates that came in since is not missed. */
  private baseline(teamId: string, label: string): number {
    const all = this.deps.store.events(teamId).entries();
    for (let i = all.length - 1; i >= 0; i--) {
      if (all[i].name === 'task.updated' && all[i].data.by === label) return all[i].seq;
    }
    return all.length ? all[all.length - 1].seq : 0;
  }
}

function isStillOpen(task: Task | undefined): boolean {
  return task !== undefined && isOpen(task);
}

/** The wait time in seconds: the argument, capped at MAX_WAIT_SECONDS. */
function waitSeconds(args: Args): number {
  const seconds = args.timeoutSeconds === undefined || args.timeoutSeconds === null ? DEFAULT_WAIT_SECONDS : Number(args.timeoutSeconds);
  if (!Number.isFinite(seconds)) throw new Error('timeoutSeconds must be a number');
  return Math.min(MAX_WAIT_SECONDS, Math.max(0, seconds));
}

const hasCursor = (cursor: unknown) => cursor !== undefined && cursor !== null && cursor !== '';

function positionOf(cursor: unknown): number {
  const decoded = typeof cursor === 'string' ? decodeCursor(cursor) : undefined;
  if (decoded === undefined) throw new Error('Invalid cursor: pass the cursor a previous task_wait returned.');
  return decoded;
}
