// The claim on one always-on team's repair, shared by the autostart job (every 120 s, its own process) and the plugin's pass after a reload
// (in the daemon): a lock file in the team's folder (pid and time), so only one of them reopens the team at a time.
import { acquireLock } from '../adopt/lock';
import type { AlwaysOnTeam, WatchDeps } from '../autostart/watchdog';
import { sleep as realSleep } from '../shared';

/** reload 60 s + attach 150 s + the record 30 s, with room: a lock this old is dead whatever its pid says. */
export const REPAIR_LOCK = { file: 'repair.lock', maxAgeMs: 6 * 60_000 };

export interface ClaimOptions {
  /** Wait this long for another pass to finish (default: do not wait: the team is left to that pass). */
  waitMs?: number;
  pollMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export function repairClaim(options: ClaimOptions = {}): NonNullable<WatchDeps['claim']> {
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? realSleep;
  return async (team: AlwaysOnTeam) => {
    const deadline = now() + (options.waitMs ?? 0);
    for (;;) {
      let lock;
      try {
        lock = acquireLock(team.folder, now, REPAIR_LOCK);
      } catch {
        return undefined;
      }
      if (lock) return () => lock.release();
      if (now() >= deadline) return undefined;
      await sleep(Math.min(options.pollMs ?? 2_000, Math.max(0, deadline - now())));
    }
  };
}
