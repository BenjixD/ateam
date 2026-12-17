// What the inbox needs to know about a team: whether it is always-on, its daily budget, and whether a terminal is attached.
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { Team } from '../model/types';
import { writeFileAtomic } from '../shared';

export const DEFAULT_DAILY_BUDGET_USD = 5;

export interface AlwaysOnSettings { alwaysOn: boolean; dailyBudget: number }

/**
 * The charter's `alwaysOn` and `dailyBudget`. Read loosely, in this one place: the fields are added to `Charter` by the always-on
 * CLI work, and a team from before them is a normal team. A budget of 0 or less, or one that is not a number, means the default.
 */
export function alwaysOnOf(team: Pick<Team, 'charter'> | undefined): AlwaysOnSettings {
  const charter = (team?.charter ?? {}) as { alwaysOn?: unknown; dailyBudget?: unknown };
  const budget = typeof charter.dailyBudget === 'number' && Number.isFinite(charter.dailyBudget) && charter.dailyBudget > 0 ? charter.dailyBudget : DEFAULT_DAILY_BUDGET_USD;
  return { alwaysOn: charter.alwaysOn === true, dailyBudget: budget };
}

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
export function markAttached(teamFolder: string, pid: number = process.pid, now: () => Date = () => new Date()): void {
  writeFileAtomic(join(teamFolder, ATTACHED_FILE), JSON.stringify({ pid, at: now().toISOString() } satisfies Attached) + '\n');
}

export function clearAttached(teamFolder: string): void {
  rmSync(join(teamFolder, ATTACHED_FILE), { force: true });
}

/** Whether a terminal is attached: the marker is there and its process is alive (a marker left by a crash does not count). */
export function isAttached(teamFolder: string, isAlive: (pid: number) => boolean = alive): boolean {
  try {
    const marker = JSON.parse(readFileSync(join(teamFolder, ATTACHED_FILE), 'utf8')) as Partial<Attached>;
    return typeof marker.pid === 'number' && isAlive(marker.pid);
  } catch {
    return false;
  }
}
