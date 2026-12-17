// Where each member's task_wait left off, kept by the plugin: a task_wait that comes without a cursor (after a compaction, a restart,
// or a watcher that started over) resumes from here, so news is neither missed nor handed on by hand.
//
// A cursor is the highest number ever written for its label, and the files only ever grow by atomic appends or are replaced by an
// atomic rename, so there is no lock to hold or to steal and no read-modify-write that could take a place back:
//   cursors.<n>.log    a segment of the journal: one JSON line per advance, each starting on a new line so a torn last line never
//                      swallows the next. Writers append to the segment of the highest epoch n.
//   cursors.<n>.snap   a snapshot: the highest number per label of everything that came before epoch n (JSON map, written whole to a
//                      temporary file and renamed into place).
//   cursors.json       the file an earlier version wrote (and cursors.log, its journal): read as a starting point, never written.
// What the files say is the highest number found in ALL of them that are present, so a file that is still there is never wrong, only
// redundant: that is what makes every step below safe to interrupt, repeat or run twice at once.
//
// Bound: once the active segment passes `maxSegmentBytes` (4 KB, about 200 advances) the writer that saw it compacts: it starts epoch
// n+1 (an empty segment, so new appends go there), publishes snapshot n+1 from everything it reads, and only then deletes what is two
// epochs old (segments and snapshots below n). The last two epochs stay, so an append that raced the compaction (made to segment n
// after the snapshot read it) is read again, and folded in, by the next one. A writer also checks after each append that its number can
// be read back, and appends again to the newest segment if not. So the directory holds a few files of a few KB, whatever the history,
// and a read is as long as them. A compaction that fails is skipped: the next advance tries again.
import { appendFileSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const valid = (value: unknown): value is number => Number.isInteger(value) && (value as number) >= 0;

const SEGMENT = /^cursors\.(\d+)\.log$/;
const SNAPSHOT = /^cursors\.(\d+)\.snap$/;
const TEMPORARY = /^cursors\.\d+\.snap\..+\.tmp$/;
const TEMPORARY_STALE_MS = 60_000;
export const SEGMENT_BYTES = 4096;
const WRITE_TRIES = 3;
const READ_TRIES = 3;

export interface CursorStoreOptions {
  /** The size of the active segment above which the writer compacts (default 4 KB). */
  maxSegmentBytes?: number;
  /** Test seams: called at the named points of a write or a compaction (a throw is a crash there). */
  hooks?: Partial<Record<'afterAppend' | 'afterRotate' | 'beforeSnapshot' | 'afterSnapshot', (folder: string) => void>>;
}

interface Loaded {
  cursors: Record<string, number>;
  /** The highest epoch of any segment or snapshot: where writers append. */
  epoch: number;
}

export class CursorStore {
  private readonly memory = new Map<string, Record<string, number>>();

  /** `folder`: a team's folder. Absent: in memory only. */
  constructor(private readonly folder?: (teamId: string) => string, private readonly options: CursorStoreOptions = {}) {}

  private load(dir: string): Loaded {
    for (let tries = 1; ; tries++) {
      const cursors: Record<string, number> = {};
      let epoch = 0;
      let vanished = false;
      const raise = (label: string, seq: unknown) => { if (valid(seq) && !(cursors[label] >= seq)) cursors[label] = seq; };
      const read = (file: string): string => {
        try {
          return readFileSync(join(dir, file), 'utf8');
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') vanished = true;
          return '';
        }
      };
      const fold = (text: string) => {
        try {
          const map: unknown = JSON.parse(text || '{}');
          if (map && typeof map === 'object') for (const [label, seq] of Object.entries(map)) raise(label, seq);
        } catch {
          // unreadable: nobody has waited
        }
      };
      const journal = (text: string) => {
        for (const line of text.split('\n')) {
          try {
            const entry = JSON.parse(line) as { l?: unknown; s?: unknown };
            if (typeof entry.l === 'string') raise(entry.l, entry.s);
          } catch {
            // an empty or torn line
          }
        }
      };
      let names: string[] = [];
      try { names = readdirSync(dir); } catch { /* no folder yet */ }
      for (const name of names) {
        const segment = SEGMENT.exec(name);
        const snapshot = SNAPSHOT.exec(name);
        if (segment) { epoch = Math.max(epoch, Number(segment[1])); journal(read(name)); }
        else if (snapshot) { epoch = Math.max(epoch, Number(snapshot[1])); fold(read(name)); }
      }
      if (names.includes('cursors.json')) fold(read('cursors.json'));
      if (names.includes('cursors.log')) journal(read('cursors.log'));
      // A file listed and gone by the time it was read was folded into a snapshot this listing may not have: look again.
      if (!vanished || tries >= READ_TRIES) return { cursors, epoch };
    }
  }

  get(teamId: string, label: string): number | undefined {
    return this.folder ? this.load(this.folder(teamId)).cursors[label] : this.memory.get(teamId)?.[label];
  }

  /** Moves the cursor forward to `seq`; a number that is not higher than the one kept writes nothing. */
  set(teamId: string, label: string, seq: number): void {
    if (!valid(seq)) return;
    if (!this.folder) {
      if ((this.memory.get(teamId)?.[label] ?? -1) < seq) this.memory.set(teamId, { ...this.memory.get(teamId), [label]: seq });
      return;
    }
    const dir = this.folder(teamId);
    let loaded = this.load(dir);
    if ((loaded.cursors[label] ?? -1) >= seq) return;
    mkdirSync(dir, { recursive: true });
    let segment = '';
    for (let tries = 0; tries < WRITE_TRIES; tries++) {
      segment = join(dir, `cursors.${loaded.epoch}.log`);
      appendFileSync(segment, '\n' + JSON.stringify({ l: label, s: seq }));
      this.options.hooks?.afterAppend?.(dir);
      loaded = this.load(dir);
      if ((loaded.cursors[label] ?? -1) >= seq) break;
    }
    let size = 0;
    try { size = statSync(join(dir, `cursors.${loaded.epoch}.log`)).size; } catch { /* gone: a compaction took it */ }
    if (size > (this.options.maxSegmentBytes ?? SEGMENT_BYTES)) {
      try {
        this.compact(dir);
      } catch {
        // skipped: nothing is lost by it, and the next advance tries again
      }
    }
  }

  /** Starts the next epoch, publishes its snapshot, then reclaims what is two epochs old. Safe to repeat, to interrupt and to race. */
  compact(dir: string): void {
    const hooks = this.options.hooks;
    const epoch = this.load(dir).epoch;
    const next = epoch + 1;
    appendFileSync(join(dir, `cursors.${next}.log`), '');
    hooks?.afterRotate?.(dir);
    const { cursors } = this.load(dir);
    hooks?.beforeSnapshot?.(dir);
    const temporary = join(dir, `cursors.${next}.snap.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`);
    writeFileSync(temporary, JSON.stringify(cursors) + '\n');
    renameSync(temporary, join(dir, `cursors.${next}.snap`));
    hooks?.afterSnapshot?.(dir);
    const now = Date.now();
    for (const name of readdirSync(dir)) {
      const number = Number((SEGMENT.exec(name) ?? SNAPSHOT.exec(name))?.[1]);
      const old = (Number.isInteger(number) && number < epoch) || name === 'cursors.log';
      let stale = false;
      if (TEMPORARY.test(name)) { try { stale = now - statSync(join(dir, name)).mtimeMs > TEMPORARY_STALE_MS; } catch { /* gone */ } }
      if (old || stale) rmSync(join(dir, name), { force: true });
    }
  }
}
