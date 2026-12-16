// What the plugin has to tell an orchestrator that is the user's own session, kept until it can be read. Nothing here starts a
// turn: the user may be typing in that session. The orchestrator reads the notices in its next task_wait or task tool result.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { writeFileAtomic } from '../shared';

export class NoticeBox {
  private readonly memory = new Map<string, string[]>();

  /** `folder`: a team's folder, to keep its notices across a restart of the daemon. Absent: in memory only. */
  constructor(private readonly folder?: (teamId: string) => string) {}

  private file(teamId: string): string | undefined {
    return this.folder ? join(this.folder(teamId), 'notices.json') : undefined;
  }

  private read(teamId: string): string[] {
    const cached = this.memory.get(teamId);
    if (cached) return cached;
    let list: string[] = [];
    const file = this.file(teamId);
    if (file) {
      try {
        const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
        if (Array.isArray(parsed)) list = parsed.filter((item): item is string => typeof item === 'string');
      } catch {
        // no file yet, or unreadable: nothing is pending
      }
    }
    this.memory.set(teamId, list);
    return list;
  }

  private write(teamId: string, list: string[]): void {
    this.memory.set(teamId, list);
    const file = this.file(teamId);
    if (file) writeFileAtomic(file, JSON.stringify(list, null, 2) + '\n');
  }

  /** Keeps a notice for the orchestrator; a notice already waiting with the same text is not repeated. */
  add(teamId: string, text: string): void {
    const list = this.read(teamId);
    if (!list.includes(text)) this.write(teamId, [...list, text]);
  }

  pending(teamId: string): string[] {
    return [...this.read(teamId)];
  }

  /** Takes every pending notice: the orchestrator has them now. */
  drain(teamId: string): string[] {
    const list = this.read(teamId);
    if (list.length === 0) return [];
    this.write(teamId, []);
    return list;
  }
}
