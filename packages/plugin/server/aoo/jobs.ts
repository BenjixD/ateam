// What the plugin does on a timer for every always-on orchestrator, whichever definition made it. A definition says what installing it adds
// (`aoo.json`); these jobs are not steps of it: they run over every team marked always-on (`listAlwaysOnTeams`), so a new definition, or a
// team marked with `aoo enable`, gets all of them with nothing to add. Add a job for every always-on team here, not in one definition.
import type { RuntimeJob } from './runtime';

export const BUDGET_FIRST_CHECK_MS = 60_000;
export const BUDGET_CHECK_MS = 5 * 60_000;
export const GATE_FIRST_MS = 90_000;
export const GATE_EVERY_MS = 5 * 60_000;
/** Scheduled runs an always-on orchestrator missed while it or Paseo was offline (G7 C13): all of them are one run, none missed is none. */
export const CATCH_UP_FIRST_MS = 120_000;
export const CATCH_UP_EVERY_MS = 5 * 60_000;

/** The weekly tidy check (aoo/tidyCheck.ts): a look each hour at whether a team's week is over; the check itself costs no model turn. */
export const TIDY_FIRST_MS = 150_000;
export const TIDY_EVERY_MS = 60 * 60_000;

export const AOO_JOB_NAMES = ['budget guard', 'schedule catch-up', 'pr gate', 'project tidy check'] as const;

/** `offline` runs just before every catch-up pass, which refreshes the stamp it reads (aoo/offline.ts). */
export function aooJobs(parts: { budget: () => Promise<unknown>; offline: () => Promise<unknown>; catchUp: () => Promise<unknown>; gate: () => Promise<unknown>; tidy: () => Promise<unknown> }): RuntimeJob[] {
  return [
    { name: 'budget guard', firstMs: BUDGET_FIRST_CHECK_MS, everyMs: BUDGET_CHECK_MS, run: parts.budget },
    { name: 'schedule catch-up', firstMs: CATCH_UP_FIRST_MS, everyMs: CATCH_UP_EVERY_MS, run: async () => { await parts.offline().catch(() => undefined); return parts.catchUp(); } },
    { name: 'pr gate', firstMs: GATE_FIRST_MS, everyMs: GATE_EVERY_MS, run: parts.gate },
    { name: 'project tidy check', firstMs: TIDY_FIRST_MS, everyMs: TIDY_EVERY_MS, run: parts.tidy },
  ];
}
