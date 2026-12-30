// The schedules of an always-on team as `aoo status` and `aoo list` show them (G19): each with its cron, next run and what it costs a day. Two
// kinds are shown apart: the ones a definition declared (install made them, the registry says which), and the ones that nothing declared but that
// wake this team's orchestrator all the same (made by hand, or by the orchestrator itself), because a model turn on a clock is what an idle team costs.
import type { Exec } from '../autostart/exec';
import type { Team } from '../model/types';
import type { TeamStore } from '../team/store';
import { readRegistry } from './registry';
import { describeEstimate, estimateSchedule } from './schedules';

/** One row of `paseo schedule ls --all --json`. */
interface LiveRow {
  id: string;
  name?: string | null;
  cadence?: string;
  target?: string;
  status?: string;
  nextRunAt?: string | null;
  lastRunAt?: string | null;
}

export interface ScheduleView {
  /** `declared` by a definition (`by`), or `undeclared`: it wakes the orchestrator and no definition says so. */
  kind: 'declared' | 'undeclared';
  by?: string;
  id?: string;
  name: string;
  cron: string;
  timezone?: string;
  /** Paseo's word (active, paused, completed), `missing` when Paseo does not have a declared schedule, or `unknown` when Paseo could not be asked. */
  status: string;
  nextRunAt?: string;
  runsPerDay?: number;
  usdPerDay?: number;
  /** Set when Paseo's cron differs from the one the install made: what it was declared as. */
  drift?: string;
  /** Said under the row in `status`: how much it costs, or why it is not known. */
  cost: string;
}

/** Paseo's schedules that target an agent, as `paseo schedule ls --all --json` lists them; undefined when Paseo could not be asked. */
export async function liveSchedules(exec: Exec): Promise<LiveRow[] | undefined> {
  try {
    const result = await exec('paseo', ['schedule', 'ls', '--all', '--json'], { timeoutMs: 8000 });
    if (result.code !== 0) return undefined;
    const rows = JSON.parse(result.stdout) as unknown;
    return Array.isArray(rows) ? (rows as LiveRow[]).filter(row => typeof row?.id === 'string' && typeof row.cadence === 'string') : undefined;
  } catch {
    return undefined;
  }
}

const CRON = /^cron:(.*?)(?: \((.+)\))?$/;

/** The schedules of `team`: declared ones from the registry, and the live ones aimed at its orchestrator that no definition declared. */
export function schedulesOf(team: Team, store: TeamStore, env: NodeJS.ProcessEnv, live: LiveRow[] | undefined, now: number): ScheduleView[] {
  const agentId = team.orchestrator?.agentId;
  const folder = store.folder(team.id);
  const out: ScheduleView[] = [];
  const known = new Set<string>();
  const estimate = (cron: string, timezone: string | undefined): Pick<ScheduleView, 'runsPerDay' | 'usdPerDay' | 'cost'> => {
    try {
      const e = estimateSchedule(cron, timezone, folder, now);
      return { runsPerDay: e.runsPerDay, usdPerDay: e.usdPerDay, cost: describeEstimate(e) };
    } catch {
      return { cost: 'cost not known (the cron could not be read)' };
    }
  };
  for (const entry of Object.values(readRegistry(env) ?? {})) {
    if (entry.team !== team.id) continue;
    for (const item of entry.added) {
      const declared = item.schedule;
      if (!declared) continue;
      // Found by id, or by name on this orchestrator: the catch-up makes it again under a new id when the orchestrator was replaced.
      const onThis = (r: LiveRow): boolean => agentId !== undefined && r.target !== undefined && r.target.length > 'agent:'.length && r.target.startsWith('agent:') && agentId.startsWith(r.target.slice('agent:'.length));
      const row = live?.find(r => r.name === declared.name && onThis(r) && r.status !== 'completed') ?? live?.find(r => r.id === declared.id && r.status !== 'completed');
      if (row) known.add(row.id);
      known.add(declared.id);
      // What Paseo holds is what runs: its cron and time zone are shown (the registry's only when Paseo has no such schedule or could not be asked), and a difference is said.
      const liveCron = row ? CRON.exec(row.cadence ?? '') : null;
      const cron = liveCron ? liveCron[1]! : declared.cron;
      const timezone = liveCron ? liveCron[2] : declared.timezone;
      const drift = liveCron && (cron !== declared.cron || (timezone ?? 'UTC') !== (declared.timezone ?? 'UTC'));
      out.push({
        kind: 'declared', by: entry.name, id: row?.id ?? declared.id, name: declared.name, cron, ...(timezone ? { timezone } : {}),
        status: live === undefined ? 'unknown' : row ? row.status ?? 'unknown' : 'missing',
        ...(row?.nextRunAt ? { nextRunAt: row.nextRunAt } : {}), ...(row?.status === 'paused' ? { cost: 'paused: costs nothing' } : estimate(cron, timezone)),
        ...(drift ? { drift: `declared as "${declared.cron}"${declared.timezone ? ` (${declared.timezone})` : ''}` } : {}),
      });
    }
  }
  for (const row of live ?? []) {
    if (known.has(row.id) || !agentId || !row.target?.startsWith('agent:') || !agentId.startsWith(row.target.slice('agent:'.length)) || row.target.length <= 'agent:'.length || row.status === 'completed') continue;
    const cron = CRON.exec(row.cadence ?? '');
    out.push({
      kind: 'undeclared', id: row.id, name: row.name ?? row.id, cron: cron ? cron[1]! : row.cadence ?? '?', ...(cron?.[2] ? { timezone: cron[2] } : {}),
      status: row.status ?? 'unknown', ...(row.nextRunAt ? { nextRunAt: row.nextRunAt } : {}),
      ...(cron && row.status !== 'paused' ? estimate(cron[1]!, cron[2]) : { cost: row.status === 'paused' ? 'paused: costs nothing' : 'cost not known (not a cron cadence)' }),
    });
  }
  return out;
}

export const scheduleUsdPerDay = (views: ScheduleView[]): number => views.filter(v => v.status === 'active').reduce((sum, v) => sum + (v.usdPerDay ?? 0), 0);

/** One schedule as one line: name, cron, state, next run, cost. */
export const describeSchedule = (v: ScheduleView): string =>
  `${v.name}  cron "${v.cron}"${v.timezone ? ` (${v.timezone})` : ' (UTC)'}  ${v.status}${v.status === 'active' ? `, next ${when(v.nextRunAt)}` : ''}  ${v.cost}${v.kind === 'undeclared' ? '  [declared by no definition]' : v.status === 'missing' ? '  [declared, but Paseo does not have it: run the install again]' : v.drift ? `  [edited in Paseo, ${v.drift}: run the install again]` : ''}`;

const when = (iso: string | undefined): string => (iso ? iso.replace('T', ' ').replace(/:\d\d(\.\d+)?Z$/, 'Z') : 'none');

/** The lines `aoo status` prints for them. */
export function describeSchedules(views: ScheduleView[], woken: string, asked = true): string[] {
  if (!views.length) return [asked ? `  schedules: none (${woken})` : '  schedules: unknown (Paseo could not be asked what wakes it)'];
  const total = scheduleUsdPerDay(views);
  return [
    `  schedules: ${views.length}, about $${total.toFixed(2)}/day with the model turns they wake`,
    ...views.map(v => `    ${describeSchedule(v)}`),
  ];
}
