import { appendFileSync, mkdirSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { writeFileAtomic } from '../shared';
import { EventLog, type TaskEventData } from './EventLog';
import {
  type Artifact, isTerminalState, type MemberRef, type Message, messageText, type Part, PART_FIELDS, type Role, type Task, type TaskState,
  TEAM_EXTENSION_URI, type TeamMessageMeta, type TeamTaskMeta, toTaskStateName,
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
export function summarize(text: string, max = 120): string {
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
function newArtifacts(task: Task, inputs: ArtifactInput[]): Artifact[] {
  const known = new Set((task.artifacts ?? []).map(artifact => artifact.artifactId));
  return inputs.map(input => {
    const artifactId = input.artifactId ?? randomUUID();
    if (known.has(artifactId)) throw new Error(`Invalid artifact: artifactId ${artifactId} already exists in task ${task.id}`);
    known.add(artifactId);
    return { ...input, artifactId, parts: toParts(input.parts, 'artifact') };
  });
}

/** The short word the team log shows for a change. */
function changeLabel(input: UpdateTaskInput, hasMessage: boolean, fromSender: boolean): string {
  if (input.state !== undefined) return fromSender && hasMessage && input.state === 'TASK_STATE_WORKING' ? 'reply' : toTaskStateName(input.state);
  return hasMessage && fromSender ? 'reply' : 'update';
}

export class TaskStore {
  private readonly logs = new Map<string, EventLog>();

  /** `folderOf` gives the folder a team keeps its tasks in. */
  constructor(private readonly folderOf: (teamId: string) => string) {}

  private projectDir(projectId: string): string {
    if (!safeId(projectId)) throw new Error(`Invalid team id: ${JSON.stringify(projectId)}`);
    return this.folderOf(projectId);
  }

  private tasksDir(projectId: string): string {
    return join(this.projectDir(projectId), 'tasks');
  }

  private taskFile(projectId: string, taskId: string): string {
    return join(this.tasksDir(projectId), `${taskId}.json`);
  }

  /** Path of the human-readable team log (for a `tail -f` pane). */
  logPath(projectId: string): string {
    return join(this.projectDir(projectId), 'a2a-log.md');
  }

  /** The team's event log. */
  events(projectId: string): EventLog {
    let log = this.logs.get(projectId);
    if (!log) {
      log = new EventLog(join(this.projectDir(projectId), 'events.jsonl'), projectId);
      this.logs.set(projectId, log);
    }
    return log;
  }

  private read(projectId: string, taskId: string): Task | undefined {
    if (!safeId(taskId)) return undefined;
    try {
      return JSON.parse(readFileSync(this.taskFile(projectId, taskId), 'utf8')) as Task;
    } catch (e: any) {
      if (e?.code === 'ENOENT') return undefined;
      throw e;
    }
  }

  private write(projectId: string, task: Task): void {
    writeFileAtomic(this.taskFile(projectId, task.id), JSON.stringify(task, null, 2) + '\n');
  }

  private nextId(projectId: string): string {
    let max = 0;
    try {
      for (const name of readdirSync(this.tasksDir(projectId))) {
        const m = /^T-(\d+)\.json$/.exec(name);
        if (m) max = Math.max(max, Number(m[1]));
      }
    } catch (e: any) {
      if (e?.code !== 'ENOENT') throw e;
    }
    return `T-${max + 1}`;
  }

  private message(task: Pick<Task, 'id' | 'contextId'>, role: Role, from: string, content: MessageContent, referenceTaskIds?: string[]): Message {
    const msg: Message = {
      messageId: randomUUID(),
      ...(task.contextId ? { contextId: task.contextId } : {}),
      taskId: task.id,
      role,
      parts: toParts(content, 'message'),
      metadata: { [TEAM_EXTENSION_URI]: { from } satisfies TeamMessageMeta },
      extensions: [TEAM_EXTENSION_URI],
    };
    if (referenceTaskIds?.length) msg.referenceTaskIds = [...referenceTaskIds];
    return msg;
  }

  /** The log line and the task.updated event. */
  private record(task: Task, by: string, label: string, arrowTo: string | undefined, text: string, now: Date, event: Partial<TaskEventData>): void {
    const meta = task.metadata![TEAM_EXTENSION_URI] as TeamTaskMeta;
    const who = arrowTo ? `${by} → ${arrowTo}` : by;
    const line = `${clockTime(now)}  ${who.padEnd(17)}  ${task.id} ${label.padEnd(14)}  ${text}`.trimEnd() + '\n';
    mkdirSync(this.projectDir(meta.projectId), { recursive: true });
    appendFileSync(this.logPath(meta.projectId), line);
    const data: TaskEventData = {
      projectId: meta.projectId,
      taskId: task.id,
      contextId: task.contextId ?? '',
      status: { state: task.status.state, timestamp: task.status.timestamp ?? now.toISOString() },
      from: meta.from,
      to: meta.to,
      by,
      ...event,
    };
    this.events(meta.projectId).append('task.updated', data as unknown as Record<string, unknown>, now);
  }

  /** Creates a task in TASK_STATE_SUBMITTED with the next free 'T-<n>' id. Writes the log line and a task.updated event. */
  create(projectId: string, input: CreateTaskInput): Task {
    mkdirSync(this.tasksDir(projectId), { recursive: true });
    const now = new Date();
    const stamp = now.toISOString();
    const id = this.nextId(projectId);
    const contextId = input.contextId ?? randomUUID();
    const brief = this.message({ id, contextId }, 'ROLE_USER', input.from, input.message, input.referenceTaskIds);
    const meta: TeamTaskMeta = {
      projectId,
      from: input.from,
      to: input.to,
      ...(input.fromRef ? { fromRef: input.fromRef } : {}),
      ...(input.toRef ? { toRef: input.toRef } : {}),
      createdAt: stamp,
    };
    const task: Task = {
      id,
      contextId,
      status: { state: 'TASK_STATE_SUBMITTED', timestamp: stamp },
      history: [brief],
      metadata: { [TEAM_EXTENSION_URI]: meta },
    };
    this.write(projectId, task);
    const text = summarize(messageText(brief));
    this.record(task, input.from, 'submitted', input.to, text, now, { summary: text || undefined });
    return task;
  }

  get(projectId: string, taskId: string): Task | undefined {
    return this.read(projectId, taskId);
  }

  /** Most recently updated first (A2A ListTasks order), unless the filter says `unordered`. */
  list(projectId: string, filter: TaskFilter = {}): Task[] {
    const dir = this.tasksDir(projectId);
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch (e: any) {
      if (e?.code === 'ENOENT') return [];
      throw e;
    }
    const after = filter.statusTimestampAfter === undefined ? undefined : Date.parse(filter.statusTimestampAfter);
    const found: Array<{ task: Task; updated: number; n: number }> = [];
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      let task: Task;
      const file = join(dir, name);
      try {
        task = JSON.parse(readFileSync(file, 'utf8'));
      } catch {
        continue;
      }
      const meta = task.metadata?.[TEAM_EXTENSION_URI] as TeamTaskMeta | undefined;
      if (filter.from !== undefined && meta?.from !== filter.from) continue;
      if (filter.to !== undefined && meta?.to !== filter.to) continue;
      if (filter.states && !filter.states.includes(task.status.state)) continue;
      if (filter.contextId !== undefined && task.contextId !== filter.contextId) continue;
      if (after !== undefined && !(Date.parse(task.status.timestamp ?? '') >= after)) continue;
      let updated = 0;
      if (!filter.unordered) {
        try {
          updated = statSync(file).mtimeMs;
        } catch {
          continue;
        }
      }
      found.push({ task, updated, n: Number(/^T-(\d+)$/.exec(task.id)?.[1] ?? 0) });
    }
    if (filter.unordered) return found.map(f => f.task);
    found.sort((a, b) => b.updated - a.updated || b.n - a.n || (a.task.id < b.task.id ? 1 : -1));
    return found.map(f => f.task);
  }

  /**
   * Applies the change and writes the log line and a task.updated event. Naming a state, even the current one, is a new
   * status: new timestamp, and the message becomes status.message. Throws if the task doesn't exist, or is terminal.
   */
  update(projectId: string, taskId: string, input: UpdateTaskInput): Task {
    const task = this.read(projectId, taskId);
    if (!task) throw new Error(`TaskNotFoundError: task ${taskId} not found in team ${projectId}`);
    const meta = task.metadata![TEAM_EXTENSION_URI] as TeamTaskMeta;
    if (isTerminalState(task.status.state)) {
      throw new Error(`UnsupportedOperationError: task ${taskId} is ${toTaskStateName(task.status.state)} and can't be changed`);
    }
    const now = new Date();
    const stamp = now.toISOString();
    const isAssignee = input.by === meta.to;

    const message = input.message === undefined
      ? undefined
      : this.message(task, isAssignee ? 'ROLE_AGENT' : 'ROLE_USER', input.by, input.message);
    const added = newArtifacts(task, input.artifacts ?? []);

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

    this.write(projectId, task);
    const summary = message ? summarize(messageText(message)) : '';
    this.record(task, input.by, label, directed ? counterpart : undefined, text, now, {
      ...(summary ? { summary } : {}),
      ...(added.length ? { artifacts: added.map(a => ({ artifactId: a.artifactId, ...(a.name ? { name: a.name } : {}) })) } : {}),
    });
    return task;
  }
}
