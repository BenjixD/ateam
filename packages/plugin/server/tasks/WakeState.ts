// What the plugin keeps so that a wake survives a restart of the daemon: which tasks the orchestrator (the user's own session) has
// not read yet, and when it was last woken. Only changes (a task updates item, a read, a wake) write it, so nothing is written, and
// nothing is waited for, while the team is quiet.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { writeFileAtomic } from '../shared';

interface Wake {
  /** Tasks with updates for the orchestrator that it has neither read nor been told about. */
  pending: string[];
  /** When the orchestrator was last sent a wake prompt (ms since the epoch). */
  lastWakeAt?: number;
}

export class WakeState {
  private readonly memory = new Map<string, Wake>();

  /** `folder`: a team's folder. Absent: in memory only. */
  constructor(private readonly folder?: (teamId: string) => string) {}

  private file(teamId: string): string | undefined {
    return this.folder ? join(this.folder(teamId), 'wake.json') : undefined;
  }

  private read(teamId: string): Wake {
    const cached = this.memory.get(teamId);
    if (cached) return cached;
    let wake: Wake = { pending: [] };
    const file = this.file(teamId);
    if (file) {
      try {
        const parsed = JSON.parse(readFileSync(file, 'utf8')) as Partial<Wake>;
        wake = {
          pending: Array.isArray(parsed.pending) ? parsed.pending.filter((id): id is string => typeof id === 'string') : [],
          ...(typeof parsed.lastWakeAt === 'number' ? { lastWakeAt: parsed.lastWakeAt } : {}),
        };
      } catch {
        // no file yet, or unreadable: nothing is pending
      }
    }
    this.memory.set(teamId, wake);
    return wake;
  }

  private write(teamId: string, wake: Wake): void {
    this.memory.set(teamId, wake);
    const file = this.file(teamId);
    if (file) writeFileAtomic(file, JSON.stringify(wake) + '\n');
  }

  pending(teamId: string): string[] {
    return [...this.read(teamId).pending];
  }

  lastWakeAt(teamId: string): number | undefined {
    return this.read(teamId).lastWakeAt;
  }

  /** Replaces the pending list; writes only when it changed. */
  setPending(teamId: string, ids: string[]): void {
    const wake = this.read(teamId);
    if (wake.pending.length === ids.length && wake.pending.every((id, i) => id === ids[i])) return;
    this.write(teamId, { ...wake, pending: [...ids] });
  }

  /** The orchestrator was woken at `at`: what it was told about is no longer pending. */
  woken(teamId: string, at: number): void {
    this.write(teamId, { pending: [], lastWakeAt: at });
  }
}
