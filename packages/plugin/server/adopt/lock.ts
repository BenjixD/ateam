// One helper per team: a lock file made with O_EXCL (pid and time), so a repeated `team adopt` does not start a second one.
import { closeSync, openSync, readFileSync, unlinkSync, writeSync } from 'node:fs';
import { join } from 'node:path';

const LOCK_FILE = 'helper.lock';
/** A lock this old is dead whatever its pid says (pids are reused). */
export const LOCK_MAX_AGE_MS = 30 * 60_000;

export interface Lock { release(): void }

interface LockInfo { pid: number; at: number }

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function read(path: string): LockInfo | undefined {
  try {
    const info = JSON.parse(readFileSync(path, 'utf8')) as Partial<LockInfo>;
    return typeof info.pid === 'number' && typeof info.at === 'number' ? { pid: info.pid, at: info.at } : undefined;
  } catch {
    return undefined;
  }
}

/** Whether a live helper holds the team's lock. */
export function lockHeld(folder: string, now: () => number = Date.now): boolean {
  const info = read(join(folder, LOCK_FILE));
  return Boolean(info) && now() - info!.at < LOCK_MAX_AGE_MS && alive(info!.pid);
}

/** The lock, or undefined when another live helper has it. A lock whose process is gone or that is too old is taken over. */
export function acquireLock(folder: string, now: () => number = Date.now): Lock | undefined {
  const path = join(folder, LOCK_FILE);
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(path, 'wx', 0o600);
      try {
        writeSync(fd, JSON.stringify({ pid: process.pid, at: now() }));
      } finally {
        closeSync(fd);
      }
      return { release: () => { if (read(path)?.pid === process.pid) try { unlinkSync(path); } catch { /* already gone */ } } };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      if (lockHeld(folder, now)) return undefined;
      try { unlinkSync(path); } catch { /* another helper took it over first */ }
    }
  }
  return undefined;
}
