// The schedules an always-on definition declares (G19): a name, a cron (and a time zone) and the prompt that wakes the orchestrator. What
// they cost is an estimate: how many runs a day the cron has, times what a quiet turn of this team's orchestrator cost (its own metrics when
// it has a few, else a measured default).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseCronExpression } from '@getpaseo/protocol/schedule/cron-expression';
import { localFields } from '../inbox/scheduleCatchUp';

const MINUTE_MS = 60_000;
const QUARTER_MS = 15 * MINUTE_MS;
const DAY_MS = 24 * 60 * MINUTE_MS;
/** A quiet turn of an always-on orchestrator on Claude Sonnet 5.5 through OpenRouter (G7: 115K cached tokens read, 97 written), measured on the pilot. */
export const DEFAULT_TURN_USD = 0.2;
const QUIET_TURNS_NEEDED = 3;

/** The problem with a cron expression or time zone, or undefined when both are valid. */
export function cronProblem(expression: string, timezone?: string): string | undefined {
  try {
    parseCronExpression(expression);
  } catch (error) {
    return `"${expression}" is not a cron expression (${(error as Error).message})`;
  }
  if (timezone) {
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: timezone });
    } catch {
      return `"${timezone}" is not a time zone`;
    }
  }
  return undefined;
}

/** How many runs a day the cron has, averaged over the coming week from `from` (a cron that skips weekdays or days of the month counts as it will fall). */
export function runsPerDay(expression: string, timezone: string | undefined, from: number): number {
  const cron = parseCronExpression(expression);
  const fields = localFields(timezone ?? 'UTC');
  const wildcardDay = cron.dayOfMonth.isWildcard || cron.dayOfWeek.isWildcard;
  const first = Math.floor(from / QUARTER_MS) * QUARTER_MS;
  let count = 0;
  // A quarter of an hour at a time (every zone's offset is a multiple of one) for the day and hour; the minutes only inside a quarter that matches.
  for (let block = first; block < first + 7 * DAY_MS; block += QUARTER_MS) {
    const at = fields(block);
    const dayOfMonth = cron.dayOfMonth.matches(at.day);
    const dayOfWeek = cron.dayOfWeek.matches(at.weekday);
    if (!cron.month.matches(at.month) || !cron.hour.matches(at.hour) || !(wildcardDay ? dayOfMonth && dayOfWeek : dayOfMonth || dayOfWeek)) continue;
    for (let minute = block; minute < block + QUARTER_MS; minute += MINUTE_MS) if (cron.minute.matches(fields(minute).minute)) count++;
  }
  return count / 7;
}

/** The cost of a quiet turn of this team's orchestrator: the mean of its last quiet turns (no task, at most two tool calls), or the default when it has too few. */
export function quietTurnUsd(teamFolder: string): number {
  let text: string;
  try {
    text = readFileSync(join(teamFolder, 'metrics.jsonl'), 'utf8');
  } catch {
    return DEFAULT_TURN_USD;
  }
  const costs: number[] = [];
  for (const line of text.split('\n')) {
    if (!line.includes('"estCost"')) continue;
    try {
      const row = JSON.parse(line) as { k?: string; label?: string; trigger?: string; tasks?: unknown[]; toolCalls?: number; estCost?: number };
      if (row.k === 'turn' && row.label === 'orchestrator' && row.trigger !== 'compaction' && (row.tasks?.length ?? 0) === 0 && (row.toolCalls ?? 0) <= 2 && typeof row.estCost === 'number' && row.estCost > 0) costs.push(row.estCost);
    } catch {
      // a line that is not JSON is not a turn
    }
  }
  const last = costs.slice(-10);
  return last.length >= QUIET_TURNS_NEEDED ? last.reduce((a, b) => a + b, 0) / last.length : DEFAULT_TURN_USD;
}

export interface Estimate {
  runsPerDay: number;
  usdPerDay: number;
  turnUsd: number;
}

export function estimateSchedule(expression: string, timezone: string | undefined, teamFolder: string, from: number): Estimate {
  const perDay = runsPerDay(expression, timezone, from);
  const turnUsd = quietTurnUsd(teamFolder);
  return { runsPerDay: perDay, usdPerDay: perDay * turnUsd, turnUsd };
}

const runs = (n: number): string => (Number.isInteger(n) ? String(n) : n.toFixed(1));

/** `96 runs/day, about $19/day at $0.20 a quiet turn`. */
export const describeEstimate = (e: Estimate): string => `${runs(e.runsPerDay)} runs/day, about $${e.usdPerDay < 10 ? e.usdPerDay.toFixed(2) : e.usdPerDay.toFixed(0)}/day at $${e.turnUsd.toFixed(2)} a quiet turn`;
