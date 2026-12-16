// Where each member's task_wait left off, kept by the plugin: a task_wait that comes without a cursor (after a compaction, a restart,
// or a watcher that started over) resumes from here, so news is neither missed nor handed on by hand. Only a cursor that moved writes.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { writeFileAtomic } from '../shared';

export class CursorStore {
  private readonly memory = new Map<string, Record<string, number>>();

  /** `folder`: a team's folder. Absent: in memory only. */
  constructor(private readonly folder?: (teamId: string) => string) {}

  private read(teamId: string): Record<string, number> {
    const cached = this.memory.get(teamId);
    if (cached) return cached;
    let cursors: Record<string, number> = {};
    if (this.folder) {
      try {
        const parsed: unknown = JSON.parse(readFileSync(join(this.folder(teamId), 'cursors.json'), 'utf8'));
        if (parsed && typeof parsed === 'object') {
          cursors = Object.fromEntries(Object.entries(parsed).filter((entry): entry is [string, number] => Number.isInteger(entry[1]) && (entry[1] as number) >= 0));
        }
      } catch {
        // no file yet, or unreadable: nobody has waited
      }
    }
    this.memory.set(teamId, cursors);
    return cursors;
  }

  get(teamId: string, label: string): number | undefined {
    return this.read(teamId)[label];
  }

  set(teamId: string, label: string, seq: number): void {
    const cursors = this.read(teamId);
    if (cursors[label] === seq) return;
    cursors[label] = seq;
    if (this.folder) writeFileAtomic(join(this.folder(teamId), 'cursors.json'), JSON.stringify(cursors) + '\n');
  }
}
