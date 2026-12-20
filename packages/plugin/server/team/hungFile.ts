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
    try { writeFileAtomic(file, '[]\n'); } catch { /* the folder is gone: nothing to clear */ }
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

/** The records that still hold: the member's agent is running, and is the agent the record names. `running`: agent id to status. */
export function liveHung(records: HungRecord[], running: (agentId: string) => boolean): HungRecord[] {
  return records.filter(r => running(r.agentId));
}
