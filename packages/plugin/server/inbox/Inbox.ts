// The local inbox, ~/.agent-teams/inbox.jsonl: what an always-on team has to tell the user, one JSON line each, kept until it is read.
// Append-only apart from `markRead`, which rewrites the file under a lock. A reader skips a line it cannot parse.
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { acquireLock } from '../adopt/lock';
import { inboxFile } from '../aoo/inbox';
import { sleep, truncate, writeFileAtomic } from '../shared';
import { redactSecrets } from '../shared/redact';

/** One line of the file, exactly: `{at, team, kind, title, text?, url?, read?}`. `text` and `url` are left out when empty; `read` is there once true. */
export interface InboxEntry {
  /** When it was written (ISO 8601). */
  at: string;
  /** The team's id. */
  team: string;
  /** What it is about, one lowercase word: `pr`, `budget`, `permission`, `watch`, `notice`. */
  kind: string;
  title: string;
  text?: string;
  url?: string;
  read?: true;
}

export type InboxInput = Pick<InboxEntry, 'team' | 'kind' | 'title'> & Partial<Pick<InboxEntry, 'text' | 'url'>>;

export interface InboxQuery {
  /** Only entries written after this time. */
  since?: Date | string | number;
  team?: string;
  unread?: boolean;
  /** The newest `limit` of what matches. */
  limit?: number;
}

export interface MarkRead {
  team?: string;
  /** Only entries of this kind (`budget`, ...). */
  kind?: string;
  /** Everything written up to and including this time. */
  upTo?: Date | string | number;
}

const TITLE_MAX = 120;
const TEXT_MAX = 600;
const URL_MAX = 500;
const LOCK_WAIT_MS = 2_000;

const clean = (text: string, max: number) => truncate(redactSecrets(text).replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim(), max);

/** Only a web address is kept as the entry's link: a reader opens it. */
const cleanUrl = (url?: string): string | undefined => {
  const value = url?.trim();
  if (!value || value.length > URL_MAX || !/^https?:\/\/[^\s]+$/i.test(value)) return undefined;
  return redactSecrets(value);
};

const millis = (when: Date | string | number): number => (when instanceof Date ? when.getTime() : typeof when === 'number' ? when : Date.parse(when));

function parse(line: string): InboxEntry | undefined {
  try {
    const value = JSON.parse(line) as Partial<InboxEntry>;
    if (typeof value?.at !== 'string' || typeof value.team !== 'string' || typeof value.title !== 'string') return undefined;
    return { at: value.at, team: value.team, kind: value.kind ?? 'notice', title: value.title, ...(value.text ? { text: value.text } : {}), ...(value.url ? { url: value.url } : {}), ...(value.read === true ? { read: true } : {}) };
  } catch {
    return undefined;
  }
}

export class Inbox {
  constructor(private readonly deps: { file?: string; now?: () => number } = {}) {}

  get file(): string {
    return this.deps.file ?? inboxFile();
  }

  private readonly now = (): number => (this.deps.now ?? Date.now)();

  private async locked<T>(work: () => T): Promise<T> {
    const folder = join(this.file, '..');
    mkdirSync(folder, { recursive: true });
    const options = { file: 'inbox.lock', maxAgeMs: 10_000 };
    const until = this.now() + LOCK_WAIT_MS;
    let lock = acquireLock(folder, this.now, options);
    while (!lock && this.now() < until) {
      await sleep(25);
      lock = acquireLock(folder, this.now, options);
    }
    // A lock that does not come free is not worth losing an entry for: a dead holder's lock is taken over, a live one is short.
    try {
      return work();
    } finally {
      lock?.release();
    }
  }

  /** Writes one entry, unread (no `read`). The text is cleaned: secrets masked, control characters and newlines dropped, lengths capped. */
  async append(input: InboxInput): Promise<InboxEntry> {
    const url = cleanUrl(input.url);
    const text = clean(input.text ?? '', TEXT_MAX);
    const entry: InboxEntry = {
      at: new Date(this.now()).toISOString(),
      team: input.team,
      kind: input.kind.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').slice(0, 30) || 'notice',
      title: clean(input.title, TITLE_MAX),
      ...(text ? { text } : {}),
      ...(url ? { url } : {}),
    };
    return this.locked(() => {
      appendFileSync(this.file, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
      return entry;
    });
  }

  private readAll(): InboxEntry[] {
    let text: string;
    try {
      text = readFileSync(this.file, 'utf8');
    } catch {
      return [];
    }
    return text.split('\n').flatMap(line => (line.trim() ? [parse(line)].filter((e): e is InboxEntry => Boolean(e)) : []));
  }

  /** Entries, oldest first. */
  list(query: InboxQuery = {}): InboxEntry[] {
    const since = query.since === undefined ? undefined : millis(query.since);
    const found = this.readAll().filter(entry => (
      (since === undefined || Date.parse(entry.at) > since)
      && (query.team === undefined || entry.team === query.team)
      && (!query.unread || !entry.read)
    ));
    return query.limit !== undefined && query.limit >= 0 ? found.slice(Math.max(0, found.length - query.limit)) : found;
  }

  unreadCount(team?: string): number {
    return this.list({ unread: true, ...(team ? { team } : {}) }).length;
  }

  /** Marks entries read (the file is rewritten whole, atomically); nothing selected marks nothing. Returns how many changed. */
  async markRead(which: MarkRead): Promise<number> {
    if (which.team === undefined && which.upTo === undefined) return 0;
    const kind = which.kind?.toLowerCase();
    const upTo = which.upTo === undefined ? undefined : millis(which.upTo);
    return this.locked(() => {
      const all = this.readAll();
      let changed = 0;
      const next = all.map(entry => {
        const picked = !entry.read
          && (which.team === undefined || entry.team === which.team)
          && (kind === undefined || entry.kind === kind)
          && (upTo === undefined || Date.parse(entry.at) <= upTo);
        if (!picked) return entry;
        changed++;
        return { ...entry, read: true as const };
      });
      if (changed) writeFileAtomic(this.file, next.map(entry => JSON.stringify(entry)).join('\n') + '\n', { mode: 0o600 });
      return changed;
    });
  }
}
