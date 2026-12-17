// Whether a terminal is attached to an always-on team: a marker file in the team's folder, written by whoever opens the session.
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { writeFileAtomic } from '../shared';

const ATTACHED_FILE = 'attached.json';

interface Attached { pid: number; at: string }

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
};

/** A terminal that attaches to a team's orchestrator (`aoo attach`) leaves this marker in the team's folder with its own pid, and removes it on quitting. */
export function markTerminalAttached(teamFolder: string, pid: number = process.pid, now: () => Date = () => new Date()): void {
  writeFileAtomic(join(teamFolder, ATTACHED_FILE), JSON.stringify({ pid, at: now().toISOString() } satisfies Attached) + '\n');
}

export function clearTerminalAttached(teamFolder: string): void {
  rmSync(join(teamFolder, ATTACHED_FILE), { force: true });
}

/** Whether a terminal is attached: the marker is there and its process is alive (a marker left by a crash does not count). */
export function isTerminalAttached(teamFolder: string, isAlive: (pid: number) => boolean = alive): boolean {
  try {
    const marker = JSON.parse(readFileSync(join(teamFolder, ATTACHED_FILE), 'utf8')) as Partial<Attached>;
    return typeof marker.pid === 'number' && isAlive(marker.pid);
  } catch {
    return false;
  }
}
