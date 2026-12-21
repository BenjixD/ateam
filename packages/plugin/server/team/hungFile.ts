// What the plugin told about a hung member, kept in the team's folder (`hung.json`) so that every reader sees it: team_state in the
// plugin, and `agent-teams aoo status` and `aoo list` in a terminal, which have no access to the plugin's memory (G11, N1b).
// A record is only a report: a reader shows it while the member's agent is still `running` and is still the one named, and ignores it
// otherwise, so a record that was not cleared (a reload, a team that stopped being swept) never shows a member that moved on.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { writeFileAtomic } from '../shared/atomicWrite';

export const HUNG_FILE = 'hung.json';

export interface HungRecord {
  label: string;
  agentId: string;
  /** When the reported turn began (ms). */
  turnStartedAt: number;
  toldAt: number;
  /** The line that was told (it names no argument of any process). */
  line: string;
}

export function readHung(folder: string): HungRecord[] {
  try {
    const parsed = JSON.parse(readFileSync(join(folder, HUNG_FILE), 'utf8')) as unknown;
    return Array.isArray(parsed) ? parsed.filter((r): r is HungRecord => typeof r?.label === 'string' && typeof r?.agentId === 'string' && typeof r?.line === 'string' && typeof r?.turnStartedAt === 'number') : [];
  } catch {
    return [];
  }
}

const write = (folder: string, records: HungRecord[]) => {
  const file = join(folder, HUNG_FILE);
  if (!records.length) {
    try { writeFileAtomic(file, '[]\n'); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    return;
  }
  writeFileAtomic(file, JSON.stringify(records, null, 2) + '\n');
};

export function setHung(folder: string, record: HungRecord): void {
  write(folder, [...readHung(folder).filter(r => r.label !== record.label), record]);
}

export function clearHung(folder: string, label: string): void {
  const before = readHung(folder);
  if (before.some(r => r.label === label)) write(folder, before.filter(r => r.label !== label));
}

/** What a reader knows of the member now: the agent on its roster entry, whether that agent runs, and the latest sign that a turn began (ms). */
export interface MemberNow {
  agentId: string | undefined;
  running: boolean;
  /** The later of Paseo's `updatedAt` and, where the reader has it, the last turn the plugin saw. Absent: unknown, and then no record holds. */
  moved: number | undefined;
}

/**
 * Whether a record still describes the member: it is the same agent as the roster's (not a replacement), that agent runs, and no turn has begun
 * after the one that was reported. A record that was not cleared (a reload, a team no longer swept) must never flag a new turn or a new agent;
 * when the reader cannot tell which turn is running (no timestamp), that is not evidence that it is the reported one, so the record is not shown.
 */
export function holds(record: HungRecord, now: MemberNow): boolean {
  return now.agentId === record.agentId && now.running && (now.moved !== undefined && now.moved <= record.turnStartedAt);
}
