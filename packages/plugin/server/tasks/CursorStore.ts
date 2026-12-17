// Where each member's task_wait left off, kept by the plugin: a task_wait that comes without a cursor (after a compaction, a restart,
// or a watcher that started over) resumes from here, so news is neither missed nor handed on by hand.
//
// The places are an append-only journal (`cursors.log`, one JSON line per advance, each starting on a new line so that a torn last line never swallows the next) and a cursor is the highest number written for its
// label. Nothing is read, changed and written back, so there is no lock to hold or to steal: appends of a short line are atomic, any
// number of processes can write at once, a stale or out-of-order writer cannot take a place back, and a torn last line is skipped.
// `cursors.json`, the file an earlier version wrote, is still read as a starting point and never written.
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const valid = (value: unknown): value is number => Number.isInteger(value) && (value as number) >= 0;

export class CursorStore {
  private readonly memory = new Map<string, Record<string, number>>();

  /** `folder`: a team's folder. Absent: in memory only. */
  constructor(private readonly folder?: (teamId: string) => string) {}

  private load(teamId: string): Record<string, number> {
    if (!this.folder) return this.memory.get(teamId) ?? {};
    const cursors: Record<string, number> = {};
    const raise = (label: string, seq: unknown) => { if (valid(seq) && !(cursors[label] >= seq)) cursors[label] = seq; };
    const read = (file: string): string => { try { return readFileSync(join(this.folder!(teamId), file), 'utf8'); } catch { return ''; } };
    try {
      const legacy: unknown = JSON.parse(read('cursors.json') || '{}');
      if (legacy && typeof legacy === 'object') for (const [label, seq] of Object.entries(legacy)) raise(label, seq);
    } catch {
      // unreadable: nobody has waited
    }
    for (const line of read('cursors.log').split('\n')) {
      try {
        const entry = JSON.parse(line) as { l?: unknown; s?: unknown };
        if (typeof entry.l === 'string') raise(entry.l, entry.s);
      } catch {
        // an empty or torn line
      }
    }
    return cursors;
  }

  get(teamId: string, label: string): number | undefined {
    return this.load(teamId)[label];
  }

  /** Moves the cursor forward to `seq`; a number that is not higher than the one kept writes nothing. */
  set(teamId: string, label: string, seq: number): void {
    if (!valid(seq) || (this.load(teamId)[label] ?? -1) >= seq) return;
    if (!this.folder) {
      this.memory.set(teamId, { ...this.memory.get(teamId), [label]: seq });
      return;
    }
    mkdirSync(this.folder(teamId), { recursive: true });
    appendFileSync(join(this.folder(teamId), 'cursors.log'), '\n' + JSON.stringify({ l: label, s: seq }));
  }
}
