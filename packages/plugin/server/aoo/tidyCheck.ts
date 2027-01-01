// The weekly tidy check of every always-on orchestrator (`ateam project tidy`): it costs no model turn. Once a week per team the plugin measures PROJECT.md,
// project/memory.md and reports/ itself (a dry run of the tidy) and wakes the orchestrator only when one is over its limit and a tidy would take something out
// of it (`wakeReasons`), as a `[team tidy]` notice (it wakes an always-on orchestrator, and is not passed on to the user); a project that is small, or that a tidy cannot shrink, is never woken for it. The week is a stamp of its own in the team's folder.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { writeFileAtomic } from '../shared';
import { TIDY_NOTICE } from '../tasks/NoticeBox';
import { isPaused, listAlwaysOnTeams } from '../team/alwaysOn';
import type { TeamStore } from '../team/store';
import { MAX_CHANGES } from '../model';
import { tidyTeam, wakeReasons } from '../team/tidy';

export const TIDY_CHECK_FILE = 'tidy-check.json';
export const TIDY_CHECK_EVERY_MS = 7 * 24 * 3_600_000;

interface TidyCheckDeps {
  store: TeamStore;
  /** Wakes the team's orchestrator with this text (a model turn, so only for a team that needs it). */
  wake: (teamId: string, text: string) => Promise<void>;
  now?: () => number;
  log?: (message: string) => void;
}

export const tidyWakeText = (reasons: string[]): string =>
  `${TIDY_NOTICE} Weekly tidy check (made without a model turn): ${reasons.join('; ')}. Run \`ateam project tidy --dry-run\`, then \`ateam project tidy\`, and end your turn without a message to the user.`;

const checkedAtOf = (folder: string): number => {
  try {
    const at = Date.parse((JSON.parse(readFileSync(join(folder, TIDY_CHECK_FILE), 'utf8')) as { checkedAt?: string }).checkedAt ?? '');
    return Number.isFinite(at) ? at : Number.NEGATIVE_INFINITY;
  } catch {
    return Number.NEGATIVE_INFINITY;
  }
};

export class TidyCheck {
  constructor(private readonly deps: TidyCheckDeps) {}

  /** One pass over the always-on teams; returns how many it woke. A paused team is left for after its resume, a team checked in the last week is skipped. */
  async run(): Promise<number> {
    const now = (this.deps.now ?? Date.now)();
    let woke = 0;
    for (const team of listAlwaysOnTeams(this.deps.store)) {
      if (isPaused(team)) continue;
      const folder = this.deps.store.folder(team.id);
      if (now - checkedAtOf(folder) < TIDY_CHECK_EVERY_MS) continue;
      try {
        const report = tidyTeam(this.deps.store, team.id, { dryRun: true, now: new Date(now), keepChanges: MAX_CHANGES });
        const reasons = report ? wakeReasons(report.before, report.after, { archive: report.archive.length, record: report.record }) : [];
        if (reasons.length) {
          await this.deps.wake(team.id, tidyWakeText(reasons));
          woke++;
        }
        writeFileAtomic(join(folder, TIDY_CHECK_FILE), `${JSON.stringify({ checkedAt: new Date(now).toISOString(), woke: reasons.length > 0 })}\n`);
      } catch (error) {
        this.deps.log?.(`tidy check: ${team.name}: ${(error as Error).message}`);
      }
    }
    return woke;
  }
}
