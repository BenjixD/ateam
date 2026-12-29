// An always-on team that was off the air (the Mac slept, was shut, or the plugin was not running) says so when it is back (G7). The schedule
// catch-up stamps `aliveAt` in the team's folder at every pass (every 5 minutes), so a stamp that is much older than now at the next pass is
// time nothing ran, whether the process was restarted meanwhile or only slept. It runs just before that pass, which refreshes the stamp.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { CATCH_UP_FILE } from '../inbox/scheduleCatchUp';
import type { Teller } from '../inbox/tell';
import { isPaused, listAlwaysOnTeams } from '../team/alwaysOn';
import type { TeamStore } from '../team/store';

/** A gap shorter than this is a reload or a slow pass, not an outage. */
export const OFFLINE_NOTICE_AFTER_MS = 30 * 60_000;

export const spanText = (ms: number): string => {
  const minutes = Math.round(ms / 60_000);
  if (minutes < 120) return `${minutes} minutes`;
  const hours = Math.round(minutes / 60);
  return hours < 48 ? `${hours} hours` : `${Math.round(hours / 24)} days`;
};

interface OfflineDeps {
  store: TeamStore;
  teller: Pick<Teller, 'tell'>;
  now?: () => number;
  log?: (message: string) => void;
}

export class OfflineNotice {
  /** The stamp each team was told about, so one gap is one notice. */
  private readonly told = new Map<string, string>();

  constructor(private readonly deps: OfflineDeps) {}

  async run(): Promise<number> {
    const now = (this.deps.now ?? Date.now)();
    let count = 0;
    for (const team of listAlwaysOnTeams(this.deps.store)) {
      // A pause is not offline: the stamp is refreshed by the pass over a paused team too, so this only sees real gaps.
      if (isPaused(team)) continue;
      let aliveAt: string | undefined;
      try {
        aliveAt = (JSON.parse(readFileSync(join(this.deps.store.folder(team.id), CATCH_UP_FILE), 'utf8')) as { aliveAt?: string }).aliveAt;
      } catch { continue; }
      const since = aliveAt ? Date.parse(aliveAt) : NaN;
      if (!aliveAt || Number.isNaN(since) || now - since < OFFLINE_NOTICE_AFTER_MS || this.told.get(team.id) === aliveAt) continue;
      this.told.set(team.id, aliveAt);
      try {
        await this.deps.teller.tell({
          team: team.id, name: team.name, kind: 'offline',
          title: `${team.name} is back after ${spanText(now - since)}`,
          text: `Nothing of it ran since ${aliveAt.replace('T', ' ').replace(/:\d\d(\.\d+)?Z$/, 'Z')}: the Mac slept or was off, or Paseo or OpenCode was not running. Scheduled runs that fell in that time are caught up as one run, not one per slot, and the PR gate looks at what changed. To keep the Mac awake for it: \`sudo pmset -a sleep 0\`, or run \`caffeinate -s\` in a terminal.`,
        });
        count++;
      } catch (error) {
        this.deps.log?.(`offline notice: ${team.name}: ${(error as Error).message}`);
      }
    }
    return count;
  }
}
