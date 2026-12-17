// Where each member's task_wait left off, kept by the plugin: a task_wait that comes without a cursor (after a compaction, a restart,
// or a watcher that started over) resumes from here, so task updates are neither missed nor handed on by hand.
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
// n+1 (an empty segment, so new appends go there), publishes snapshot n+1 from everything it reads, and then reclaims what is two
// epochs old (segments and snapshots below n). So the directory holds a few files of a few KB, whatever the history, and a read is as
// long as them. A compaction that fails is skipped: the next advance tries again.
//
// An append that was confirmed is never lost, however long its writer was paused:
//   * A writer appends to an existing segment only (open without create). A segment that was reclaimed is not brought back by a late
//     writer; it starts over on the newest epoch. Only the newest epoch's segment is ever created by a writer.
//   * After the append the writer reads its number back; it counts only if it can be read from the files that are in place.
//   * The compactor does not delete an old file: it renames it away (atomic; from then on the name is gone and the file is not read),
//     reads what is in it NOW, appends whatever the published snapshot and the live files do not have to the newest segment, and only
//     then deletes it. An append that landed before the rename is in what it reads. An append that lands after it (a writer that had the
//     file open) is in a file nobody reads, so that writer's read-back fails and it appends again. A compactor that died between the
//     rename and the delete leaves `*.dead`. Those are read like any other file by `get` (so no crash point hides a number from a reader),
//     but not by a writer's read-back (so a number written into one never counts), and a compaction takes one up once it is a minute old.
import { appendFileSync, closeSync, constants, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from 'node:fs';
import { join } from 'node:path';

const valid = (value: unknown): value is number => Number.isInteger(value) && (value as number) >= 0;

const SEGMENT = /^cursors\.(\d+)\.log$/;
const SNAPSHOT = /^cursors\.(\d+)\.snap$/;
const TEMPORARY = /^cursors\.\d+\.snap\..+\.tmp$/;
const DEAD = /^(cursors\.(?:\d+\.(?:log|snap)|log))\.[a-z0-9]+\.dead$/;
const STALE_MS = 60_000;
export const SEGMENT_BYTES = 4096;
const WRITE_TRIES = 6;
const READ_TRIES = 3;

export interface CursorStoreOptions {
  /** The size of the active segment above which the writer compacts (default 4 KB). */
  maxSegmentBytes?: number;
  /** The clock (default Date.now), for the age of files a compactor left behind. */
  now?: () => number;
  /** Test seams: called at the named points of a write or a compaction (a throw is a crash there). */
  hooks?: Partial<Record<'afterAppend' | 'afterRotate' | 'beforeSnapshot' | 'afterTemporary' | 'afterSnapshot' | 'afterRename' | 'beforeDelete', (folder: string) => void>> & {
    /** A writer that picked its epoch some time ago: given the epoch it found, returns the one it appends to (first try only). */
    epoch?: (found: number) => number;
  };
}

type Cursors = Record<string, number>;

function foldMap(text: string, raise: (label: string, seq: unknown) => void): void {
  try {
    const map: unknown = JSON.parse(text || '{}');
    if (map && typeof map === 'object') for (const [label, seq] of Object.entries(map)) raise(label, seq);
  } catch {
    // unreadable: nobody has waited
  }
}

function foldJournal(text: string, raise: (label: string, seq: unknown) => void): void {
  for (const line of text.split('\n')) {
    try {
      const entry = JSON.parse(line) as { l?: unknown; s?: unknown };
      if (typeof entry.l === 'string') raise(entry.l, entry.s);
    } catch {
      // an empty or torn line
    }
  }
}

const isJournal = (name: string) => name === 'cursors.log' || SEGMENT.test(name);

export class CursorStore {
  private readonly memory = new Map<string, Cursors>();

  /** `folder`: a team's folder. Absent: in memory only. */
  constructor(private readonly folder?: (teamId: string) => string, private readonly options: CursorStoreOptions = {}) {}

  /** `live`: leave out the files a compactor renamed away, which a writer must not count on. */
  private load(dir: string, live = false): { cursors: Cursors; epoch: number } {
    for (let tries = 1; ; tries++) {
      const cursors: Cursors = {};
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
      let names: string[] = [];
      try { names = readdirSync(dir); } catch { /* no folder yet */ }
      for (const name of names) {
        const segment = SEGMENT.exec(name);
        const snapshot = SNAPSHOT.exec(name);
        if (segment) { epoch = Math.max(epoch, Number(segment[1])); foldJournal(read(name), raise); }
        else if (snapshot) { epoch = Math.max(epoch, Number(snapshot[1])); foldMap(read(name), raise); }
      }
      if (!live) {
        for (const name of names) {
          const original = DEAD.exec(name)?.[1];
          if (original) (isJournal(original) ? foldJournal : foldMap)(read(name), raise);
        }
      }
      if (names.includes('cursors.json')) foldMap(read('cursors.json'), raise);
      if (names.includes('cursors.log')) foldJournal(read('cursors.log'), raise);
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
    const epoch = this.advance(dir, label, seq);
    let size = 0;
    try { size = statSync(join(dir, `cursors.${epoch}.log`)).size; } catch { /* gone: a compaction took it */ }
    if (size > (this.options.maxSegmentBytes ?? SEGMENT_BYTES)) {
      try {
        this.compact(dir);
      } catch {
        // skipped: nothing is lost by it, and the next advance tries again
      }
    }
  }

  /** Appends the advance and returns the epoch it was confirmed in (the newest one it knew when it gave up, if it never could be). */
  private advance(dir: string, label: string, seq: number): number {
    let loaded = this.load(dir, true);
    if ((loaded.cursors[label] ?? -1) >= seq) return loaded.epoch;
    mkdirSync(dir, { recursive: true });
    const record = '\n' + JSON.stringify({ l: label, s: seq });
    for (let tries = 0; tries < WRITE_TRIES; tries++) {
      const epoch = tries === 0 && this.options.hooks?.epoch ? this.options.hooks.epoch(loaded.epoch) : loaded.epoch;
      if (this.append(dir, epoch, record)) {
        this.options.hooks?.afterAppend?.(dir);
        const confirmed = this.load(dir, true);
        loaded = confirmed;
        if ((confirmed.cursors[label] ?? -1) >= seq) return epoch;
      } else {
        loaded = this.load(dir, true);
      }
    }
    return loaded.epoch;
  }

  /** False when the segment is gone and a newer epoch exists: only the newest epoch's segment is ever created here. */
  private append(dir: string, epoch: number, record: string): boolean {
    const file = join(dir, `cursors.${epoch}.log`);
    let fd: number;
    try {
      fd = openSync(file, constants.O_WRONLY | constants.O_APPEND);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      if (this.load(dir, true).epoch > epoch) return false;
      fd = openSync(file, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT);
    }
    try {
      writeSync(fd, record);
    } finally {
      closeSync(fd);
    }
    return true;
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
    hooks?.afterTemporary?.(dir);
    renameSync(temporary, join(dir, `cursors.${next}.snap`));
    hooks?.afterSnapshot?.(dir);
    const now = (this.options.now ?? Date.now)();
    for (const name of readdirSync(dir)) {
      const number = Number((SEGMENT.exec(name) ?? SNAPSHOT.exec(name))?.[1]);
      if ((Number.isInteger(number) && number < epoch) || name === 'cursors.log') this.reclaim(dir, name);
      else if (DEAD.test(name) && this.age(dir, name, now, 'ctimeMs') > STALE_MS) this.reclaim(dir, name);
      else if (TEMPORARY.test(name) && this.age(dir, name, now, 'mtimeMs') > STALE_MS) rmSync(join(dir, name), { force: true });
    }
  }

  /** How long ago the file was last written (`mtimeMs`) or renamed (`ctimeMs`, which a rename sets). */
  private age(dir: string, name: string, now: number, since: 'mtimeMs' | 'ctimeMs'): number {
    try { return now - statSync(join(dir, name))[since]; } catch { return 0; }
  }

  /** Takes a file out of use, brings forward what only it holds, and deletes it. A `*.dead` file (a compactor stopped) is claimed by renaming it again. */
  private reclaim(dir: string, name: string): void {
    const original = DEAD.exec(name)?.[1] ?? name;
    const away = `${original}.${Math.random().toString(36).slice(2)}.dead`;
    try { renameSync(join(dir, name), join(dir, away)); } catch { return; }
    this.options.hooks?.afterRename?.(dir);
    this.fold(dir, away, original);
  }

  private fold(dir: string, file: string, original: string): void {
    let text = '';
    try { text = readFileSync(join(dir, file), 'utf8'); } catch { return; }
    const found: Cursors = {};
    const raise = (label: string, seq: unknown) => { if (valid(seq) && !(found[label] >= seq)) found[label] = seq; };
    if (isJournal(original)) foldJournal(text, raise); else foldMap(text, raise);
    const kept = this.load(dir, true).cursors;
    for (const [label, seq] of Object.entries(found)) if (seq > (kept[label] ?? -1)) this.advance(dir, label, seq);
    this.options.hooks?.beforeDelete?.(dir);
    rmSync(join(dir, file), { force: true });
  }
}
