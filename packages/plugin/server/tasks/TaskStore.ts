import { appendFileSync, mkdirSync, readFileSync, readdirSync, statSync, type BigIntStats } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { writeFileAtomic } from '../shared';
import { EventLog, type TaskEventData } from './EventLog';
import {
  type Artifact, isTerminalState, type MemberRef, type Message, messageText, type Part, PART_FIELDS, type Role, type Task, type TaskState,
  TEAM_EXTENSION_URI, type TaskOrigin, type TeamArtifactMeta, type TeamMessageMeta, type TeamTaskMeta, teamMeta, toTaskStateName,
} from '../protocol';

/**
 * Tasks between the members of a team, stored as A2A Task objects, plus the event and log line each change writes. The
 * plugin process is the only writer and every write is synchronous, so two calls never interleave. Under the team's
 * folder (`<state>/teams/<id>/`):
 *
 * - tasks/<taskId>.json  one Task per file, replaced atomically
 * - a2a-log.md           the human-readable team log, one line per change
 * - events.jsonl         a `task.updated` event per change (EventLog.ts)
 *
 * The store doesn't decide who may do what (TaskService does); it only refuses changes to a finished task.
 */

/** Content for a new message: plain text, or A2A parts. */
export type MessageContent = string | Part[];

/** An artifact to attach. artifactId is generated if missing. */
export type ArtifactInput = Omit<Artifact, 'artifactId'> & { artifactId?: string };

interface CreateTaskInput {
  from: string;
  to: string;
  fromRef?: MemberRef;
  toRef?: MemberRef;
  /** The brief. Becomes history[0], role ROLE_USER. */
  message: MessageContent;
  /** Defaults to a new UUID. */
  contextId?: string;
  referenceTaskIds?: string[];
  /** The origin of the turn that sends it. */
  origin?: TaskOrigin;
}

export interface UpdateTaskInput {
  /** Who makes the change: a member label, or 'system'. */
  by: string;
  state?: TaskState;
  /**
   * Appended to history. Role is ROLE_AGENT if `by` is the assignee, else ROLE_USER. If `state` changes too, the same
   * message is also the new status.message.
   */
  message?: MessageContent;
  artifacts?: ArtifactInput[];
}

export interface TaskFilter {
  from?: string;
  to?: string;
  states?: TaskState[];
  contextId?: string;
  /** Only tasks whose status.timestamp is at or after this (A2A ListTasks statusTimestampAfter). */
  statusTimestampAfter?: string;
  /** The caller doesn't need the order: skip the stat of each file. */
  unordered?: boolean;
}

/** The first line of `text`, cut to `max` characters with an ellipsis. */
function summarize(text: string, max = 120): string {
  const line = text.trim().split(/\r?\n/, 1)[0].trim();
  return line.length > max ? `${line.slice(0, Math.max(0, max - 1)).trimEnd()}…` : line;
}

function toParts(content: MessageContent, what: string): Part[] {
  const parts: Part[] = typeof content === 'string' ? [{ text: content }] : content;
  if (!Array.isArray(parts) || parts.length === 0) throw new Error(`Invalid ${what}: at least one part is required`);
  for (const part of parts) {
    const set = PART_FIELDS.filter(f => part?.[f] !== undefined);
    if (set.length !== 1) throw new Error(`Invalid ${what}: a part needs exactly one of text, raw, url, data (got ${set.length})`);
  }
  return parts;
}

/** Ids end up in file names: no separators, no leading dot. */
function safeId(id: string): boolean {
  return typeof id === 'string' && /^[^/\\\0]+$/.test(id) && !id.startsWith('.');
}

const clockTime = (date: Date) => [date.getHours(), date.getMinutes(), date.getSeconds()].map(part => String(part).padStart(2, '0')).join(':');

/** The artifacts of `inputs` as stored ones, with ids that are new in `task`. */
function newArtifacts(task: Task, inputs: ArtifactInput[], at: string): Artifact[] {
  const known = new Set((task.artifacts ?? []).map(artifact => artifact.artifactId));
  return inputs.map(input => {
    const artifactId = input.artifactId ?? randomUUID();
    if (known.has(artifactId)) throw new Error(`Invalid artifact: artifactId ${artifactId} already exists in task ${task.id}`);
    known.add(artifactId);
    const meta = { ...(input.metadata?.[TEAM_EXTENSION_URI] as object | undefined), at } satisfies TeamArtifactMeta;
    return { ...input, artifactId, parts: toParts(input.parts, 'artifact'), metadata: { ...input.metadata, [TEAM_EXTENSION_URI]: meta } };
  });
}

/** The short word the team log shows for a change. */
function changeLabel(input: UpdateTaskInput, hasMessage: boolean, fromSender: boolean): string {
  if (input.state !== undefined) return fromSender && hasMessage && input.state === 'TASK_STATE_WORKING' ? 'reply' : toTaskStateName(input.state);
  return hasMessage && fromSender ? 'reply' : 'update';
}

/** A directory whose last change is this recent might change again within its timestamp's resolution: it is not trusted as unchanged. */
const RACY_MS = 2000;

/** What `list` knows of one task file; kept while the file's inode, size and mtime stay the same. */
interface CachedTask {
  ino: bigint;
  size: bigint;
  mtimeNs: bigint;
  /** The file's mtime in ms, the order of `list`. */
  updated: number;
  task: Task;
  meta: TeamTaskMeta | undefined;
}

/** The tasks of one team as the last `list` read them, and the folder's mtime at that read. */
interface TeamCache {
  dirMtimeNs: bigint;
  /** Whether that mtime was old enough then to say "nothing changed" when it is seen again. */
  settled: boolean;
  entries: Map<string, CachedTask>;
}

const sameFile = (a: CachedTask, b: BigIntStats) => a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs;

export class TaskStore {
  private readonly logs = new Map<string, EventLog>();
  private readonly cache = new Map<string, TeamCache>();

  /** `folderOf` gives the folder a team keeps its tasks in. */
  constructor(private readonly folderOf: (teamId: string) => string) {}

  private projectDir(teamId: string): string {
    if (!safeId(teamId)) throw new Error(`Invalid team id: ${JSON.stringify(teamId)}`);
    return this.folderOf(teamId);
  }

  private tasksDir(teamId: string): string {
    return join(this.projectDir(teamId), 'tasks');
  }

  private taskFile(teamId: string, taskId: string): string {
    return join(this.tasksDir(teamId), `${taskId}.json`);
  }

  /** Path of the human-readable team log (for a `tail -f` pane). */
  logPath(teamId: string): string {
    return join(this.projectDir(teamId), 'a2a-log.md');
  }

  /** The team's event log. */
  events(teamId: string): EventLog {
    let log = this.logs.get(teamId);
    if (!log) {
      log = new EventLog(join(this.projectDir(teamId), 'events.jsonl'), teamId);
      this.logs.set(teamId, log);
    }
    return log;
  }

  private read(teamId: string, taskId: string): Task | undefined {
    if (!safeId(taskId)) return undefined;
    try {
      return JSON.parse(readFileSync(this.taskFile(teamId, taskId), 'utf8')) as Task;
    } catch (e: any) {
      if (e?.code === 'ENOENT') return undefined;
      throw e;
    }
  }

  private write(teamId: string, task: Task): void {
    writeFileAtomic(this.taskFile(teamId, task.id), JSON.stringify(task, null, 2) + '\n');
  }

  private nextId(teamId: string): string {
    let max = 0;
    try {
      for (const name of readdirSync(this.tasksDir(teamId))) {
        const m = /^T-(\d+)\.json$/.exec(name);
        if (m) max = Math.max(max, Number(m[1]));
      }
    } catch (e: any) {
      if (e?.code !== 'ENOENT') throw e;
    }
    return `T-${max + 1}`;
  }

  private message(task: Pick<Task, 'id' | 'contextId'>, role: Role, from: string, content: MessageContent, at: string, referenceTaskIds?: string[]): Message {
    const msg: Message = {
      messageId: randomUUID(),
      ...(task.contextId ? { contextId: task.contextId } : {}),
      taskId: task.id,
      role,
      parts: toParts(content, 'message'),
      metadata: { [TEAM_EXTENSION_URI]: { from, at } satisfies TeamMessageMeta },
      extensions: [TEAM_EXTENSION_URI],
    };
    if (referenceTaskIds?.length) msg.referenceTaskIds = [...referenceTaskIds];
    return msg;
  }

  /** The log line and the task.updated event. */
  private record(task: Task, by: string, label: string, arrowTo: string | undefined, text: string, now: Date, event: Partial<TaskEventData>): void {
    const meta = teamMeta(task);
    const who = arrowTo ? `${by} → ${arrowTo}` : by;
    const line = `${clockTime(now)}  ${who.padEnd(17)}  ${task.id} ${label.padEnd(14)}  ${text}`.trimEnd() + '\n';
    mkdirSync(this.projectDir(meta.teamId), { recursive: true });
    appendFileSync(this.logPath(meta.teamId), line);
    const data: TaskEventData = {
      teamId: meta.teamId,
      taskId: task.id,
      contextId: task.contextId ?? '',
      status: { state: task.status.state, timestamp: task.status.timestamp ?? now.toISOString() },
      from: meta.from,
      to: meta.to,
      by,
      ...event,
    };
    this.events(meta.teamId).append('task.updated', data as unknown as Record<string, unknown>, now);
  }

  /** Creates a task in TASK_STATE_SUBMITTED with the next free 'T-<n>' id. Writes the log line and a task.updated event. */
  create(teamId: string, input: CreateTaskInput): Task {
    mkdirSync(this.tasksDir(teamId), { recursive: true });
    const now = new Date();
    const stamp = now.toISOString();
    const id = this.nextId(teamId);
    const contextId = input.contextId ?? randomUUID();
    const brief = this.message({ id, contextId }, 'ROLE_USER', input.from, input.message, stamp, input.referenceTaskIds);
    const meta: TeamTaskMeta = {
      teamId,
      from: input.from,
      to: input.to,
      ...(input.fromRef ? { fromRef: input.fromRef } : {}),
      ...(input.toRef ? { toRef: input.toRef } : {}),
      createdAt: stamp,
      ...(input.origin ? { origin: input.origin } : {}),
    };
    const task: Task = {
      id,
      contextId,
      status: { state: 'TASK_STATE_SUBMITTED', timestamp: stamp },
      history: [brief],
      metadata: { [TEAM_EXTENSION_URI]: meta },
    };
    this.write(teamId, task);
    const text = summarize(messageText(brief));
    this.record(task, input.from, 'submitted', input.to, text, now, { summary: text || undefined });
    return task;
  }

  get(teamId: string, taskId: string): Task | undefined {
    return this.read(teamId, taskId);
  }

  /**
   * The team's tasks as files are now, read as little as possible: a file is parsed again only when its inode, size or mtime
   * differ from the last read, so a write by another process (the CLI, a second daemon) is seen on the next call. A folder
   * whose mtime is unchanged and older than RACY_MS is taken as unchanged with one stat (an atomic write renames a file in
   * it, which moves the folder's mtime); a newer one is checked file by file.
   */
  private snapshot(teamId: string): Map<string, CachedTask> {
    const dir = this.tasksDir(teamId);
    let dirStat: BigIntStats;
    try {
      dirStat = statSync(dir, { bigint: true });
    } catch (e: any) {
      if (e?.code === 'ENOENT') { this.cache.delete(teamId); return new Map(); }
      throw e;
    }
    const cached = this.cache.get(teamId);
    if (cached?.settled && cached.dirMtimeNs === dirStat.mtimeNs) return cached.entries;
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch (e: any) {
      if (e?.code === 'ENOENT') { this.cache.delete(teamId); return new Map(); }
      throw e;
    }
    const entries = new Map<string, CachedTask>();
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      const file = join(dir, name);
      try {
        const stat = statSync(file, { bigint: true });
        const known = cached?.entries.get(name);
        if (known && sameFile(known, stat)) { entries.set(name, known); continue; }
        const task = JSON.parse(readFileSync(file, 'utf8')) as Task;
        entries.set(name, { ino: stat.ino, size: stat.size, mtimeNs: stat.mtimeNs, updated: Number(stat.mtimeNs) / 1e6, task, meta: task.metadata ? teamMeta(task) : undefined });
      } catch {
        continue;
      }
    }
    const settled = Date.now() - Number(dirStat.mtimeNs / 1_000_000n) > RACY_MS;
    this.cache.set(teamId, { dirMtimeNs: dirStat.mtimeNs, settled, entries });
    return entries;
  }

  /** Most recently updated first (A2A ListTasks order), unless the filter says `unordered`. */
  list(teamId: string, filter: TaskFilter = {}): Task[] {
    const after = filter.statusTimestampAfter === undefined ? undefined : Date.parse(filter.statusTimestampAfter);
    const found: Array<{ entry: CachedTask; n: number }> = [];
    for (const entry of this.snapshot(teamId).values()) {
      const { task, meta } = entry;
      if (filter.from !== undefined && meta?.from !== filter.from) continue;
      if (filter.to !== undefined && meta?.to !== filter.to) continue;
      if (filter.states && !filter.states.includes(task.status.state)) continue;
      if (filter.contextId !== undefined && task.contextId !== filter.contextId) continue;
      if (after !== undefined && !(Date.parse(task.status.timestamp ?? '') >= after)) continue;
      found.push({ entry, n: Number(/^T-(\d+)$/.exec(task.id)?.[1] ?? 0) });
    }
    // Callers own what they get: a copy, so changing it never changes the cache.
    if (filter.unordered) return found.map(f => structuredClone(f.entry.task));
    found.sort((a, b) => b.entry.updated - a.entry.updated || b.n - a.n || (a.entry.task.id < b.entry.task.id ? 1 : -1));
    return found.map(f => structuredClone(f.entry.task));
  }

  /**
   * Applies the change and writes the log line and a task.updated event. Naming a state, even the current one, is a new
   * status: new timestamp, and the message becomes status.message. Throws if the task doesn't exist, or is terminal.
   */
  update(teamId: string, taskId: string, input: UpdateTaskInput): Task {
    const task = this.read(teamId, taskId);
    if (!task) throw new Error(`TaskNotFoundError: task ${taskId} not found in team ${teamId}`);
    const meta = teamMeta(task);
    if (isTerminalState(task.status.state)) {
      throw new Error(`UnsupportedOperationError: task ${taskId} is ${toTaskStateName(task.status.state)} and can't be changed`);
    }
    const now = new Date();
    const stamp = now.toISOString();
    const isAssignee = input.by === meta.to;

    const message = input.message === undefined
      ? undefined
      : this.message(task, isAssignee ? 'ROLE_AGENT' : 'ROLE_USER', input.by, input.message, stamp);
    const added = newArtifacts(task, input.artifacts ?? [], stamp);

    if (message) task.history = [...(task.history ?? []), message];
    if (added.length) task.artifacts = [...(task.artifacts ?? []), ...added];
    if (input.state !== undefined) {
      task.status = { state: input.state, ...(message ? { message } : {}), timestamp: stamp };
    }

    const fromSender = !isAssignee && input.by !== 'system';
    const label = changeLabel(input, Boolean(message), fromSender);
    const directed = ['input-required', 'auth-required', 'reply'].includes(label) || (label === 'canceled' && fromSender);
    const counterpart = isAssignee ? meta.from : meta.to;
    const names = added.map(a => a.name ?? a.artifactId);
    const text = [summarize(messageText(message)), names.length ? `[${names.join(', ')}]` : ''].filter(Boolean).join(' ');

    this.write(teamId, task);
    const summary = message ? summarize(messageText(message)) : '';
    this.record(task, input.by, label, directed ? counterpart : undefined, text, now, {
      ...(summary ? { summary } : {}),
      ...(added.length ? { artifacts: added.map(a => ({ artifactId: a.artifactId, ...(a.name ? { name: a.name } : {}) })) } : {}),
    });
    return task;
  }
}
