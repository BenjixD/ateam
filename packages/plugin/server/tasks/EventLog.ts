import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { writeFileAtomic } from '../shared';
import type { TaskState } from '../protocol';

/**
 * Append-only log of a team's task.updated events (events.jsonl), so a task_wait that comes back with its cursor loses
 * nothing. Each entry has a sequence number that only grows. The plugin process is the only writer, so the entries are
 * read from the file once and kept in memory.
 */

export interface LoggedEvent {
  seq: number;
  eventId: string;
  name: string;
  /** ISO 8601. */
  timestamp: string;
  projectId: string;
  data: Record<string, unknown>;
}

/** Data of the `task.updated` event written on every create and update. */
export interface TaskEventData {
  projectId: string;
  taskId: string;
  contextId: string;
  status: { state: TaskState; timestamp: string };
  from: string;
  to: string;
  /** Who made this change. */
  by: string;
  /** First line of the message this change added, cut to ~120 chars. */
  summary?: string;
  /** artifactIds and names added by this change. */
  artifacts?: Array<{ artifactId: string; name?: string }>;
}

const MAX_ENTRIES = 5_000;
const KEEP_ENTRIES = 4_000;

export function encodeCursor(position: number): string {
  return Buffer.from(JSON.stringify({ v: 2, s: position })).toString('base64url');
}

/** Undefined for a cursor this plugin didn't mint. */
export function decodeCursor(cursor: string): number | undefined {
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    return parsed?.v === 2 && Number.isInteger(parsed.s) && parsed.s >= 0 ? parsed.s : undefined;
  } catch {
    return undefined;
  }
}

function parseEntries(text: string): LoggedEvent[] {
  const out: LoggedEvent[] = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      const entry = JSON.parse(line);
      if (typeof entry?.seq === 'number') out.push(entry);
    } catch {
      // A torn write; skip it.
    }
  }
  return out;
}

export class EventLog {
  private all?: LoggedEvent[];

  constructor(
    private readonly file: string,
    private readonly projectId: string,
    private readonly limits: { max: number; keep: number } = { max: MAX_ENTRIES, keep: KEEP_ENTRIES },
  ) {}

  /** Every entry still in the log, oldest first. */
  entries(): LoggedEvent[] {
    if (!this.all) this.all = existsSync(this.file) ? parseEntries(readFileSync(this.file, 'utf8')) : [];
    return this.all;
  }

  /** The seq of the newest entry, or 0 if there is none. */
  lastSeq(): number {
    const all = this.entries();
    return all.length ? all[all.length - 1].seq : 0;
  }

  after(seq: number): LoggedEvent[] {
    return this.entries().filter(entry => entry.seq > seq);
  }

  append(name: string, data: Record<string, unknown>, now = new Date()): LoggedEvent {
    const all = this.entries();
    const seq = this.lastSeq() + 1;
    const entry: LoggedEvent = { seq, eventId: `${this.projectId}:${seq}`, name, timestamp: now.toISOString(), projectId: this.projectId, data };
    mkdirSync(dirname(this.file), { recursive: true });
    appendFileSync(this.file, JSON.stringify(entry) + '\n');
    all.push(entry);
    if (all.length > this.limits.max) {
      this.all = all.slice(-this.limits.keep);
      writeFileAtomic(this.file, this.all.map(e => JSON.stringify(e)).join('\n') + '\n');
    }
    return entry;
  }

  /**
   * Where a waiter that resumes from `position` starts reading, and whether events it hasn't seen are gone (trimmed, or
   * the log was reset).
   */
  resume(position: number): { start: number; truncated: boolean } {
    const all = this.entries();
    const last = this.lastSeq();
    let from = position;
    let truncated = false;
    if (from > last) {
      from = 0;
      truncated = true;
    }
    const first = all[0]?.seq;
    if (first !== undefined && from < first - 1) {
      from = first - 1;
      truncated = true;
    }
    return { start: from, truncated };
  }
}
