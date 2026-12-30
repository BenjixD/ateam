// What the plugin saw fail the always-on orchestrator's last turn because its model provider refused or could not be reached, kept in the
// team's folder (`provider-fault.json`) so that every reader sees it: `ateam aoo list` and `status` in a terminal have no access to the
// plugin's memory. It is a report: a completed turn clears it, and a reader ignores one that is old or whose agent is not the roster's.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { writeFileAtomic } from '../shared/atomicWrite';
import type { ProviderFaultKind } from './providerFault';

export const FAULT_FILE = 'provider-fault.json';

export interface FaultRecord {
  agentId: string;
  kind: ProviderFaultKind;
  /** The error text as it may be shown: one line, secrets masked. */
  message: string;
  /** When the latest failed turn was seen (ms). */
  at: number;
}

const KINDS: readonly string[] = ['limit', 'auth', 'unavailable', 'network'];

export function readFault(folder: string): FaultRecord | undefined {
  try {
    const parsed = JSON.parse(readFileSync(join(folder, FAULT_FILE), 'utf8')) as Partial<FaultRecord>;
    return typeof parsed.agentId === 'string' && typeof parsed.message === 'string' && typeof parsed.at === 'number' && KINDS.includes(String(parsed.kind)) ? (parsed as FaultRecord) : undefined;
  } catch {
    return undefined;
  }
}

/** Never throws: a record that cannot be written only means the terminal does not show the fault. */
export function setFault(folder: string, record: FaultRecord): void {
  try { writeFileAtomic(join(folder, FAULT_FILE), JSON.stringify(record) + '\n'); } catch { /* see above */ }
}

export function clearFault(folder: string): void {
  if (!readFault(folder)) return;
  try { writeFileAtomic(join(folder, FAULT_FILE), '{}\n'); } catch { /* see above */ }
}

/** A record older than this is not shown: a model that fails every 15 minutes refreshes it, and one that nobody calls any more is not "failing now". */
export const FAULT_FRESH_MS = 6 * 3_600_000;

/** Whether the record describes the orchestrator now: it names the roster's agent and was seen lately. */
export const faultHolds = (record: FaultRecord | undefined, agentId: string | undefined, now: number): record is FaultRecord =>
  !!record && record.agentId === agentId && now - record.at < FAULT_FRESH_MS && now >= record.at - 60_000;
