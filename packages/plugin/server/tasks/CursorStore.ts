// Where each member's task_wait left off, kept by the plugin: a task_wait that comes without a cursor (after a compaction, a restart,
// or a watcher that started over) resumes from here, so news is neither missed nor handed on by hand. A cursor only moves forward
// (an older or overlapping wait never takes it back), and every write re-reads the file under a lock, so a second plugin process
// (or a stale one) keeps the other labels' places instead of writing its own copy over them.
import { mkdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { writeFileAtomic } from '../shared';

const LOCK_STALE_MS = 5_000;
const LOCK_WAIT_MS = 2_000;

const sleepSync = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

export class CursorStore {
  private readonly memory = new Map<string, Record<string, number>>();

  /** `folder`: a team's folder. Absent: in memory only. */
  constructor(private readonly folder?: (teamId: string) => string) {}

  private load(teamId: string): Record<string, number> {
    if (!this.folder) return this.memory.get(teamId) ?? {};
    try {
      const parsed: unknown = JSON.parse(readFileSync(join(this.folder(teamId), 'cursors.json'), 'utf8'));
      if (parsed && typeof parsed === 'object') {
        return Object.fromEntries(Object.entries(parsed).filter((entry): entry is [string, number] => Number.isInteger(entry[1]) && (entry[1] as number) >= 0));
      }
    } catch {
      // no file yet, or unreadable: nobody has waited
    }
    return {};
  }

  /** Runs `change` while holding the team's lock; a lock left by a process that died is taken over. */
  private locked<T>(teamId: string, change: () => T): T {
    const folder = this.folder!(teamId);
    mkdirSync(folder, { recursive: true });
    const lock = join(folder, 'cursors.lock');
    const until = Date.now() + LOCK_WAIT_MS;
    for (;;) {
      try {
        mkdirSync(lock);
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        const age = (() => { try { return Date.now() - statSync(lock).mtimeMs; } catch { return 0; } })();
        if (age > LOCK_STALE_MS || Date.now() > until) rmSync(lock, { recursive: true, force: true });
        else sleepSync(5);
      }
    }
    try {
      return change();
    } finally {
      rmSync(lock, { recursive: true, force: true });
    }
  }

  get(teamId: string, label: string): number | undefined {
    return this.load(teamId)[label];
  }

  /** Moves the cursor forward to `seq`; a smaller number than the one kept changes nothing. */
  set(teamId: string, label: string, seq: number): void {
    if (!this.folder) {
      const cursors = this.memory.get(teamId) ?? {};
      if (cursors[label] !== undefined && cursors[label] >= seq) return;
      this.memory.set(teamId, { ...cursors, [label]: seq });
      return;
    }
    if ((this.load(teamId)[label] ?? -1) >= seq) return;
    this.locked(teamId, () => {
      const cursors = this.load(teamId);
      if ((cursors[label] ?? -1) >= seq) return;
      cursors[label] = seq;
      writeFileAtomic(join(this.folder!(teamId), 'cursors.json'), JSON.stringify(cursors) + '\n');
    });
  }
}
